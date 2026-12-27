import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  sessionPlacement,
  type SessionRecord,
  type SessionRelocationPhase,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import type { SessionCheckpointRelocator, SessionWorkspaceRelocator } from "./relocation-adapters";
import { createSessionRelocationController } from "./relocation-controller";
import {
  assertSessionRelocationTransition,
  canTransitionSessionRelocation,
} from "./relocation-state-machine";
import { getSession, insertSession, listSessions } from "./store";

function database() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  return db;
}

function clock() {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 7, 1, 0, 0, tick++)).toISOString();
}

function seedSession(db: Database, epoch = 4) {
  const session: SessionRecord = {
    id: "session-1",
    hostId: "source-host",
    placement: { ownerHostId: "source-host", epoch },
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "running",
    title: "Relocate me",
    prompt: "Continue on another host",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
  insertSession(db, session);
  return session;
}

function adapters(options: {
  calls: string[];
  failImport?: () => boolean;
  failActivation?: () => boolean;
  validate?: () => void;
}) {
  const checkpoint: SessionCheckpointRelocator = {
    preflight: async () => void options.calls.push("checkpoint:preflight"),
    quiesce: async () => {
      options.calls.push("checkpoint:quiesce");
      return { quiesceRef: "quiesce-1" };
    },
    snapshot: async () => {
      options.calls.push("checkpoint:snapshot");
      return {
        checkpointRef: "checkpoint-1",
        continuityMode: "exact" as const,
        providerMetadata: { sourceThreadId: "codex-source" },
      };
    },
    importCheckpoint: async () => {
      options.calls.push("checkpoint:import");
      if (options.failImport?.()) throw new Error("target import failed");
      return {
        importRef: "import-1",
        continuityMode: "exact" as const,
        providerMetadata: { targetThreadId: "codex-source" },
      };
    },
    validate: async () => {
      options.calls.push("checkpoint:validate");
      options.validate?.();
      return {
        validationRef: "validation-1",
        continuityMode: "exact" as const,
        providerMetadata: { validationNonceSha256: "nonce-digest" },
      };
    },
    activateTarget: async () => {
      options.calls.push("checkpoint:activate-target");
      if (options.failActivation?.()) throw new Error("target activation failed");
    },
    rollbackTarget: async () => void options.calls.push("checkpoint:rollback-target"),
    resumeSource: async () => void options.calls.push("checkpoint:resume-source"),
    cleanupSource: async () => void options.calls.push("checkpoint:cleanup-source"),
  };
  const workspace: SessionWorkspaceRelocator = {
    preflight: async () => void options.calls.push("workspace:preflight"),
    transfer: async () => {
      options.calls.push("workspace:transfer");
      return { workspaceTransferRef: "workspace-1" };
    },
    activateTarget: async () => void options.calls.push("workspace:activate-target"),
    rollbackTarget: async () => void options.calls.push("workspace:rollback-target"),
  };
  return { checkpoint, workspace };
}

function controller(
  db: Database,
  adapterOptions: Parameters<typeof adapters>[0] = { calls: [] },
  emitted: unknown[] = [],
) {
  const relocators = adapters(adapterOptions);
  return createSessionRelocationController({
    db,
    localHostId: "source-host",
    now: clock(),
    getSession: (id) => getSession(db, id),
    targetHostExists: (id) => id === "target-host",
    emitDelta: (delta) => emitted.push(delta),
    ...relocators,
    autoRun: false,
  });
}

test("relocation state machine accepts only the durable forward and rollback paths", () => {
  const forward: SessionRelocationPhase[] = [
    "preflight",
    "quiescing",
    "snapshotting",
    "transferring",
    "importing",
    "validating",
    "committing",
    "completed",
  ];
  for (let index = 1; index < forward.length; index += 1) {
    expect(canTransitionSessionRelocation(forward[index - 1]!, forward[index]!)).toBe(true);
  }
  expect(canTransitionSessionRelocation("importing", "rolling_back")).toBe(true);
  expect(canTransitionSessionRelocation("rolling_back", "failed")).toBe(true);
  expect(canTransitionSessionRelocation("failed", "preflight")).toBe(true);
  expect(() => assertSessionRelocationTransition("snapshotting", "completed")).toThrow(
    "Invalid session relocation transition",
  );
});

test("start is idempotent, fences stale callers, and rejects conflicting duplicates", () => {
  const db = database();
  seedSession(db);
  const manager = controller(db);
  const request = {
    idempotencyKey: "relocate-once",
    sessionId: "session-1",
    targetHostId: "target-host",
    targetWorkspacePath: "/srv/relocated/session-1",
    expectedPlacementEpoch: 4,
  };
  const first = manager.start(request);
  expect(first.targetWorkspacePath).toBe("/srv/relocated/session-1");
  expect(manager.start(request).id).toBe(first.id);
  expect(manager.list()).toHaveLength(1);
  expect(() => manager.start({ ...request, targetHostId: "other-host" })).toThrow(
    "reused with a different request",
  );
  expect(() =>
    manager.start({ ...request, targetWorkspacePath: "/srv/relocated/different" }),
  ).toThrow("reused with a different request");
  expect(() => manager.start({ ...request, targetWorkspacePath: "relative/path" })).toThrow(
    "bounded absolute path",
  );
  expect(() =>
    manager.start({
      ...request,
      idempotencyKey: "stale-request",
      expectedPlacementEpoch: 3,
    }),
  ).toThrow("placement epoch is stale");
  expect(() => manager.start({ ...request, idempotencyKey: "concurrent-request" })).toThrow(
    "already has an active relocation",
  );
  expect(() =>
    manager.start({
      ...request,
      idempotencyKey: "invalid-target-path",
      targetWorkspacePath: "relative/path",
    }),
  ).toThrow("bounded absolute path");
  db.close();
});

test("ownership changes exactly once at commit after target validation", async () => {
  const db = database();
  seedSession(db, 7);
  const calls: string[] = [];
  const manager = controller(db, {
    calls,
    validate: () => {
      expect(sessionPlacement(getSession(db, "session-1")!).ownerHostId).toBe("source-host");
      expect(sessionPlacement(getSession(db, "session-1")!).epoch).toBe(7);
    },
  });
  const operation = manager.start({
    idempotencyKey: "complete-relocation",
    sessionId: "session-1",
    targetHostId: "target-host",
    expectedPlacementEpoch: 7,
  });

  const completed = await manager.run(operation.id);
  expect(completed).toMatchObject({
    phase: "completed",
    basePlacementEpoch: 7,
    targetPlacementEpoch: 8,
    quiesceRef: "quiesce-1",
    checkpointRef: "checkpoint-1",
    continuityMode: "exact",
    workspaceTransferRef: "workspace-1",
    importRef: "import-1",
    validationRef: "validation-1",
    providerMetadata: {
      sourceThreadId: "codex-source",
      targetThreadId: "codex-source",
      validationNonceSha256: "nonce-digest",
    },
  });
  expect(completed.committedAt).toBeDefined();
  const placed = getSession(db, "session-1")!;
  expect(placed.hostId).toBe("target-host");
  expect(sessionPlacement(placed)).toEqual({
    ownerHostId: "target-host",
    epoch: 8,
    conflictingOwnerHostIds: undefined,
  });
  expect(getSession(db, "session-1", "source-host")).toBeUndefined();
  expect(listSessions(db, "source-host")).toEqual([]);
  expect(calls).toEqual([
    "workspace:preflight",
    "checkpoint:preflight",
    "checkpoint:quiesce",
    "checkpoint:snapshot",
    "workspace:transfer",
    "checkpoint:import",
    "checkpoint:validate",
    "workspace:activate-target",
    "checkpoint:activate-target",
    "checkpoint:cleanup-source",
  ]);
  db.close();
});

test("streams each durable relocation phase and the committed authoritative session", async () => {
  const db = database();
  seedSession(db);
  const emitted: Array<{ kind: string; operation?: { phase: string }; session?: SessionRecord }> =
    [];
  const manager = controller(db, { calls: [] }, emitted);
  const operation = manager.start({
    idempotencyKey: "stream-relocation",
    sessionId: "session-1",
    targetHostId: "target-host",
  });
  await manager.run(operation.id);

  expect(
    emitted
      .filter((delta) => delta.kind === "session_relocation")
      .map((delta) => delta.operation?.phase),
  ).toEqual([
    "preflight",
    "quiescing",
    "snapshotting",
    "transferring",
    "importing",
    "validating",
    "committing",
    "completed",
  ]);
  expect(
    emitted.filter((delta) => delta.kind === "session_status").at(-1)?.session?.placement,
  ).toMatchObject({
    ownerHostId: "target-host",
    epoch: 5,
  });
  db.close();
});

test("a stale commit epoch rolls back staged work and leaves the source authoritative", async () => {
  const db = database();
  seedSession(db, 2);
  const calls: string[] = [];
  const manager = controller(db, {
    calls,
    validate: () => {
      db.prepare("UPDATE sessions SET placement_epoch = 3 WHERE id = ?").run("session-1");
    },
  });
  const operation = manager.start({
    idempotencyKey: "stale-at-commit",
    sessionId: "session-1",
    targetHostId: "target-host",
  });

  const failed = await manager.run(operation.id);
  expect(failed).toMatchObject({
    phase: "failed",
    failurePhase: "validating",
    error: "Session placement changed after relocation preflight.",
  });
  expect(failed.rolledBackAt).toBeDefined();
  expect(sessionPlacement(getSession(db, "session-1")!)).toMatchObject({
    ownerHostId: "source-host",
    epoch: 3,
  });
  expect(calls.slice(-4)).toEqual([
    "checkpoint:rollback-target",
    "workspace:rollback-target",
    "checkpoint:resume-source",
    "checkpoint:cleanup-source",
  ]);
  db.close();
});

test("failed import rolls back and can be retried idempotently", async () => {
  const db = database();
  seedSession(db, 10);
  const calls: string[] = [];
  let fail = true;
  const manager = controller(db, {
    calls,
    failImport: () => {
      const current = fail;
      fail = false;
      return current;
    },
  });
  const operation = manager.start({
    idempotencyKey: "retry-relocation",
    sessionId: "session-1",
    targetHostId: "target-host",
  });

  const failed = await manager.run(operation.id);
  expect(failed).toMatchObject({ phase: "failed", failurePhase: "importing" });
  expect(sessionPlacement(getSession(db, "session-1")!)).toMatchObject({
    ownerHostId: "source-host",
    epoch: 10,
  });
  expect(manager.retry(operation.id)).toMatchObject({ phase: "preflight", attempt: 1 });
  const completed = await manager.run(operation.id);
  expect(completed).toMatchObject({ phase: "completed", attempt: 2 });
  expect(sessionPlacement(getSession(db, "session-1")!)).toMatchObject({
    ownerHostId: "target-host",
    epoch: 11,
  });
  db.close();
});

test("post-commit activation failure remains committing and never rolls ownership back", async () => {
  const db = database();
  seedSession(db, 12);
  const calls: string[] = [];
  let fail = true;
  const manager = controller(db, {
    calls,
    failActivation: () => {
      const current = fail;
      fail = false;
      return current;
    },
  });
  const operation = manager.start({
    idempotencyKey: "activation-retry",
    sessionId: "session-1",
    targetHostId: "target-host",
  });

  const committing = await manager.run(operation.id);
  expect(committing).toMatchObject({
    phase: "committing",
    error: "target activation failed",
  });
  expect(sessionPlacement(getSession(db, "session-1")!)).toMatchObject({
    ownerHostId: "target-host",
    epoch: 13,
  });
  expect(calls).not.toContain("checkpoint:resume-source");

  expect(manager.retry(operation.id).phase).toBe("committing");
  expect(await manager.run(operation.id)).toMatchObject({
    phase: "completed",
    error: undefined,
  });
  expect(calls.filter((call) => call === "checkpoint:activate-target")).toHaveLength(2);
  expect(calls.filter((call) => call === "workspace:activate-target")).toHaveLength(2);
  db.close();
});
