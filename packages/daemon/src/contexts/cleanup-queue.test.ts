import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createServer } from "node:http";
import type { FilesystemContextRecord, WorkspaceCleanupResponse } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createWorkspaceCleanupManager } from "./cleanup-queue";
import { insertWorkspaceCleanup } from "./cleanup-store";

const context = (id: string, repository = "repo-a"): FilesystemContextRecord => ({
  id,
  hostId: "host-1",
  path: `/tmp/${id}`,
  type: "repo_worktree",
  label: id,
  repo: { remote: repository, root: `/tmp/${repository}` },
  managedBy: "agent-canvas",
  ownerSessionId: "session-1",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastUsedAt: "2026-01-01T00:00:00.000Z",
});

const cleaned = (contextId: string): WorkspaceCleanupResponse => ({
  contextId,
  path: `/tmp/${contextId}`,
  removed: true,
  hooks: [],
});

function database() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  return db;
}

function clock() {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();
}

async function waitFor(check: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error("Timed out waiting for workspace cleanup state.");
}

test("cleanup enqueue is idempotent and converges duplicate context submissions", async () => {
  const db = database();
  let release!: (response: WorkspaceCleanupResponse) => void;
  const manager = createWorkspaceCleanupManager({
    db,
    now: clock(),
    resolveContext: async (id) => context(id),
    cleanupContext: (_id) =>
      new Promise((resolve) => {
        release = resolve;
      }),
    emitDelta: () => undefined,
  });

  const first = await manager.enqueue("cleanup-key", "context-1");
  expect((await manager.enqueue("cleanup-key", "context-1")).id).toBe(first.id);
  expect((await manager.enqueue("another-click", "context-1")).id).toBe(first.id);
  await expect(manager.enqueue("cleanup-key", "context-2")).rejects.toThrow(
    "reused for another context",
  );
  await waitFor(() => manager.get(first.id).phase === "inspecting");
  release(cleaned("context-1"));
  await waitFor(() => manager.get(first.id).phase === "cleaned");
  manager.dispose();
  db.close();
});

test("cleanup serializes one repository while allowing another repository", async () => {
  const db = database();
  const started: string[] = [];
  const releases = new Map<string, (response: WorkspaceCleanupResponse) => void>();
  const contexts = new Map([
    ["one", context("one", "repo-a")],
    ["two", context("two", "repo-a")],
    ["other", context("other", "repo-b")],
  ]);
  const manager = createWorkspaceCleanupManager({
    db,
    now: clock(),
    resolveContext: async (id) => contexts.get(id),
    repositoryKeyForContext: (item) => `${item.hostId}:${item.repo?.remote}`,
    cleanupContext: (id) =>
      new Promise((resolve) => {
        started.push(id);
        releases.set(id, resolve);
      }),
    emitDelta: () => undefined,
  });

  const first = await manager.enqueue("one-key", "one");
  const second = await manager.enqueue("two-key", "two");
  const other = await manager.enqueue("other-key", "other");
  await waitFor(() => started.length === 2);
  expect(started).toContain("one");
  expect(started).toContain("other");
  expect(started).not.toContain("two");

  releases.get("one")!(cleaned("one"));
  await waitFor(() => started.includes("two"));
  releases.get("two")!(cleaned("two"));
  releases.get("other")!(cleaned("other"));
  await waitFor(() =>
    [first, second, other].every((item) => manager.get(item.id).phase === "cleaned"),
  );
  manager.dispose();
  db.close();
});

test("active cleanup cancellation is durable and retryable", async () => {
  const db = database();
  const manager = createWorkspaceCleanupManager({
    db,
    now: clock(),
    resolveContext: async (id) => context(id),
    cleanupContext: (_id, options) =>
      new Promise((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => {
          const error = new Error("cleanup aborted");
          error.name = "AbortError";
          reject(error);
        });
      }),
    emitDelta: () => undefined,
  });

  const operation = await manager.enqueue("cancel-key", "context-1");
  await waitFor(() => manager.get(operation.id).phase === "inspecting");
  expect(manager.cancel(operation.id).phase).toBe("canceling");
  await waitFor(() => manager.get(operation.id).phase === "canceled");
  expect(manager.retry(operation.id).phase).toBe("queued");
  manager.cancel(operation.id);
  await waitFor(() => manager.get(operation.id).phase === "canceled");
  await Bun.sleep(10);
  manager.dispose();
  db.close();
});

test("daemon restart retries interrupted cleanup operations", async () => {
  const db = database();
  const timestamp = "2026-01-01T00:00:00.000Z";
  insertWorkspaceCleanup(db, {
    id: "cleanup-recovered",
    idempotencyKey: "restart-key",
    contextId: "context-1",
    hostId: "host-1",
    repositoryKey: "host-1:repo-a",
    path: "/tmp/context-1",
    phase: "removing",
    message: "Removing the worktree with wt…",
    attempt: 1,
    cancelRequested: false,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  const manager = createWorkspaceCleanupManager({
    db,
    now: clock(),
    resolveContext: async (id) => context(id),
    cleanupContext: async (id) => cleaned(id),
    emitDelta: () => undefined,
  });

  await waitFor(() => manager.get("cleanup-recovered").phase === "cleaned");
  expect(manager.get("cleanup-recovered").attempt).toBe(2);
  manager.dispose();
  db.close();
});

test("daemon restart reconciles cleaned operations into workspace-copy tombstones", async () => {
  const db = database();
  const timestamp = "2026-01-01T00:00:00.000Z";
  insertWorkspaceCleanup(db, {
    id: "cleanup-completed",
    idempotencyKey: "completed-key",
    contextId: "context-1",
    hostId: "host-1",
    repositoryKey: "host-1:repo-a",
    path: "/tmp/context-1",
    phase: "cleaned",
    message: "Workspace removed.",
    ownerSessionId: "session-1",
    discardChanges: false,
    attempt: 1,
    cancelRequested: false,
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: timestamp,
  });
  const marked: string[] = [];
  const manager = createWorkspaceCleanupManager({
    db,
    now: clock(),
    resolveContext: async (id) => context(id),
    cleanupContext: async (id) => cleaned(id),
    emitDelta: () => undefined,
    markWorkspaceCopyRemoved: (sessionId, contextId, removedAt) => {
      marked.push(`${sessionId}:${contextId}:${removedAt}`);
    },
  });
  await waitFor(() => marked.length === 1);
  expect(marked).toEqual([`session-1:context-1:${timestamp}`]);
  manager.dispose();
  db.close();
});

test("authoritative workspace-copy projection retries after a transient owner outage", async () => {
  const db = database();
  let projectionAttempts = 0;
  const manager = createWorkspaceCleanupManager({
    db,
    now: () => new Date().toISOString(),
    resolveContext: async (id) => context(id),
    cleanupContext: async (id) => cleaned(id),
    emitDelta: () => undefined,
    offlineRetryDelayMs: 20,
    markWorkspaceCopyRemoved: async () => {
      projectionAttempts += 1;
      if (projectionAttempts === 1) throw new Error("current placement owner offline");
    },
  });
  const operation = await manager.enqueue("projection-retry", "context-1", {
    ownerSessionId: "session-1",
    cleanupIntent: "done",
    cleanupIntentId: "done-revision-1",
  });
  await waitFor(() => manager.get(operation.id).phase === "cleaned");
  await waitFor(() => Boolean(manager.get(operation.id).lineageProjectedAt));
  expect(projectionAttempts).toBe(2);
  manager.dispose();
  db.close();
});

test("delete cleanup projects its tombstone before the owning session is deleted", async () => {
  const db = database();
  const marked: string[] = [];
  const manager = createWorkspaceCleanupManager({
    db,
    now: clock(),
    resolveContext: async (id) => context(id),
    cleanupContext: async (id) => cleaned(id),
    emitDelta: () => undefined,
    markWorkspaceCopyRemoved: (sessionId, contextId) => {
      marked.push(`${sessionId}:${contextId}`);
    },
  });
  const operation = await manager.enqueue("delete-projects", "context-1", {
    ownerSessionId: "session-1",
    cleanupIntent: "delete",
    cleanupIntentId: "delete-revision-1",
    discardChanges: true,
  });

  await waitFor(() => manager.get(operation.id).phase === "cleaned");
  await waitFor(() => Boolean(manager.get(operation.id).lineageProjectedAt));
  expect(marked).toEqual(["session-1:context-1"]);
  manager.dispose();
  db.close();
});

test("disposing cleanup manager cancels retry callbacks before database close", async () => {
  const db = database();
  let attempts = 0;
  const manager = createWorkspaceCleanupManager({
    db,
    now: () => new Date().toISOString(),
    resolveContext: async (id) => context(id),
    cleanupContext: async () => {
      attempts += 1;
      throw new Error("connect ECONNREFUSED");
    },
    emitDelta: () => undefined,
    offlineRetryDelayMs: 15,
  });
  const operation = await manager.enqueue("dispose-retry", "context-1");
  await waitFor(() => manager.get(operation.id).phase === "queued" && attempts === 1);

  manager.dispose();
  db.close();
  await Bun.sleep(40);
  expect(attempts).toBe(1);
});

test("offline lineage hints create durable cleanup operations with discard intent", async () => {
  const db = database();
  let received:
    | {
        contextId: string;
        hostId?: string;
        ownerSessionId?: string;
        cleanupIntent?: string;
        discardChanges?: boolean;
      }
    | undefined;
  const removedCopies: string[] = [];
  const manager = createWorkspaceCleanupManager({
    db,
    now: clock(),
    resolveContext: async () => undefined,
    cleanupContext: async (contextId, options) => {
      received = {
        contextId,
        hostId: options.targetHostId,
        ownerSessionId: options.ownerSessionId,
        cleanupIntent: options.cleanupIntent,
        discardChanges: options.discardChanges,
      };
      return cleaned(contextId);
    },
    emitDelta: () => undefined,
    markWorkspaceCopyRemoved: (sessionId, contextId) => {
      removedCopies.push(`${sessionId}:${contextId}`);
    },
  });

  const operation = await manager.enqueue("offline-copy", "remote-context", {
    contextHint: {
      contextId: "remote-context",
      hostId: "offline-host",
      path: "/managed/remote-context",
      type: "repo_worktree",
      managedBy: "agent-canvas",
      ownerSessionId: "session-1",
    },
    ownerSessionId: "session-1",
    cleanupIntent: "discarded",
    discardChanges: true,
  });
  expect(operation).toMatchObject({
    hostId: "offline-host",
    ownerSessionId: "session-1",
    cleanupIntent: "discarded",
    discardChanges: true,
  });
  await waitFor(() => manager.get(operation.id).phase === "cleaned");
  expect(received).toEqual({
    contextId: "remote-context",
    hostId: "offline-host",
    ownerSessionId: "session-1",
    cleanupIntent: "discarded",
    discardChanges: true,
  });
  expect(removedCopies).toEqual(["session-1:remote-context"]);
  manager.dispose();
  db.close();
});

test("delete cleanup requires online actual-owner validation before durable enqueue", async () => {
  const db = database();
  const manager = createWorkspaceCleanupManager({
    db,
    now: clock(),
    resolveContext: async () => undefined,
    cleanupContext: async (id) => cleaned(id),
    emitDelta: () => undefined,
  });
  await expect(
    manager.enqueue("offline-delete", "context-1", {
      contextHint: {
        contextId: "context-1",
        hostId: "offline-host",
        path: "/managed/context-1",
        type: "repo_worktree",
        managedBy: "agent-canvas",
        ownerSessionId: "session-1",
      },
      ownerSessionId: "session-1",
      cleanupIntent: "delete",
      discardChanges: true,
    }),
  ).rejects.toThrow("must be online to validate ownership");
  expect(manager.list()).toEqual([]);
  manager.dispose();
  db.close();
});

test("actual managed context owner must match the cleanup request owner", async () => {
  const db = database();
  const manager = createWorkspaceCleanupManager({
    db,
    now: clock(),
    resolveContext: async (id) => ({ ...context(id), ownerSessionId: "other-session" }),
    cleanupContext: async (id) => cleaned(id),
    emitDelta: () => undefined,
  });
  await expect(
    manager.enqueue("wrong-owner", "context-1", {
      ownerSessionId: "session-1",
      cleanupIntent: "delete",
      discardChanges: true,
    }),
  ).rejects.toThrow("owner does not match");
  expect(manager.list()).toEqual([]);
  manager.dispose();
  db.close();
});

test("queued stale intent can only be replaced by explicit matching supersede", async () => {
  const db = database();
  const manager = createWorkspaceCleanupManager({
    db,
    now: () => new Date().toISOString(),
    resolveContext: async (id) => context(id),
    cleanupContext: async (id, options) => {
      if (options.cleanupIntent === "done") throw new Error("connect ECONNREFUSED");
      return cleaned(id);
    },
    emitDelta: () => undefined,
    offlineRetryDelayMs: 60_000,
  });
  const stale = await manager.enqueue("done-intent", "context-1", {
    ownerSessionId: "session-1",
    cleanupIntent: "done",
    cleanupIntentId: "disposition-done-1",
  });
  await waitFor(
    () => manager.get(stale.id).phase === "queued" && manager.get(stale.id).attempt > 0,
  );

  await expect(
    manager.enqueue("discard-without-supersede", "context-1", {
      ownerSessionId: "session-1",
      cleanupIntent: "discarded",
      cleanupIntentId: "disposition-discarded-2",
      discardChanges: true,
    }),
  ).rejects.toThrow("different confirmation");
  await expect(
    manager.enqueue("discard-wrong-supersede", "context-1", {
      ownerSessionId: "session-1",
      cleanupIntent: "discarded",
      cleanupIntentId: "disposition-discarded-2",
      discardChanges: true,
      supersedeOperationId: "wrong-operation",
    }),
  ).rejects.toThrow("does not match");

  const replacement = await manager.enqueue("discard-supersede", "context-1", {
    ownerSessionId: "session-1",
    cleanupIntent: "discarded",
    cleanupIntentId: "disposition-discarded-2",
    discardChanges: true,
    supersedeOperationId: stale.id,
  });
  expect(manager.get(stale.id)).toMatchObject({
    phase: "canceled",
    supersededByOperationId: replacement.id,
  });
  expect(replacement.supersedesOperationId).toBe(stale.id);
  expect(replacement.cleanupIntentId).toBe("disposition-discarded-2");
  await waitFor(() => manager.get(replacement.id).phase === "cleaned");
  manager.dispose();
  db.close();
});

test("running stale intent requires explicit cancellation before replacement", async () => {
  const db = database();
  const manager = createWorkspaceCleanupManager({
    db,
    now: clock(),
    resolveContext: async (id) => context(id),
    cleanupContext: async (_id) => new Promise(() => undefined),
    emitDelta: () => undefined,
  });
  const running = await manager.enqueue("running-done", "context-1", {
    ownerSessionId: "session-1",
    cleanupIntent: "done",
  });
  await waitFor(() => manager.get(running.id).phase === "inspecting");
  await expect(
    manager.enqueue("running-discard", "context-1", {
      ownerSessionId: "session-1",
      cleanupIntent: "discarded",
      discardChanges: true,
      supersedeOperationId: running.id,
    }),
  ).rejects.toThrow("Cancel the running workspace cleanup");
  manager.cancel(running.id);
  manager.dispose();
  db.close();
});

test("offline hints cannot claim an unmanaged workspace", async () => {
  const db = database();
  const manager = createWorkspaceCleanupManager({
    db,
    now: clock(),
    resolveContext: async () => undefined,
    cleanupContext: async (id) => cleaned(id),
    emitDelta: () => undefined,
  });
  await expect(
    manager.enqueue("unmanaged-hint", "user-context", {
      contextHint: {
        contextId: "user-context",
        hostId: "offline-host",
        path: "/user/context",
        type: "arbitrary_directory",
        managedBy: "user",
      },
    }),
  ).rejects.toThrow("Only Agent Canvas managed contexts");
  manager.dispose();
  db.close();
});

test("offline host cleanup stays queued and retries automatically after reconnect", async () => {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP listener address.");
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve())),
  );

  const db = database();
  const manager = createWorkspaceCleanupManager({
    db,
    now: () => new Date().toISOString(),
    resolveContext: async (id) => context(id),
    cleanupContext: async (_contextId) => {
      const result = await fetch(`http://127.0.0.1:${port}/cleanup`, { method: "POST" });
      return (await result.json()) as WorkspaceCleanupResponse;
    },
    emitDelta: () => undefined,
    offlineRetryDelayMs: 25,
  });
  const operation = await manager.enqueue("actual-offline-host", "context-1");
  await waitFor(() => {
    const current = manager.get(operation.id);
    return current.phase === "queued" && current.attempt >= 1 && Boolean(current.nextAttemptAt);
  });
  expect(manager.get(operation.id).message).toContain("offline");

  const server = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(cleaned("context-1")));
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  try {
    await waitFor(() => manager.get(operation.id).phase === "cleaned");
    expect(manager.get(operation.id).attempt).toBeGreaterThan(1);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    manager.dispose();
    db.close();
  }
});
