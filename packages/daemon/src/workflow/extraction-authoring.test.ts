import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  type SessionRecord,
  type StartSessionResponse,
  type WorkflowActor,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { migrateWorkflowExtraction } from "../db/schema-migrations";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { createAgentSessionOrchestrationCapabilities } from "../sessions/agent-session-orchestration-capabilities";
import { createSessionLaunchManager } from "../sessions/launch-queue";
import { getSessionLaunch } from "../sessions/launch-store";
import { createWorkflowExtractionActions } from "./extraction-actions";
import {
  bindWorkflowExtractionBeforeProviderStart,
  createWorkflowExtractionAuthoring,
  extractionCapabilityOperationsForLaunch,
} from "./extraction-authoring";
import { createWorkflowExtractionStore } from "./extraction-store";

const AT = "2026-09-09T10:00:00.000Z";
const HUMAN: WorkflowActor = { kind: "human", id: "human-1" };

function harness() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  migrateWorkflowExtraction(db);
  db.prepare(
    `INSERT INTO filesystem_contexts
     (id, host_id, path, type, label, created_at, last_used_at)
     VALUES ('context-1', 'host-1', '/workspace', 'repo_main', 'Workspace', ?, ?)`,
  ).run(AT, AT);
  const store = createWorkflowExtractionStore({
    db,
    now: () => AT,
    newId: () => "workflow-extraction-1",
  });
  const actions = createWorkflowExtractionActions({
    store,
    assertLocalWritable: () => undefined,
    assertSourceAccess: () => undefined,
    resolveSources: () => {
      throw new Error("not used");
    },
  });
  const extraction = actions.reserve(
    {
      idempotencyKey: "reserve-1",
      targetWorkflowId: "extracted-workflow",
      authoringContextId: "context-1",
      sourcePlan: {
        included: [{ kind: "session", sessionId: "source-session" }],
        excluded: [{ kind: "session", sessionId: "excluded-session" }],
      },
      directives: { retain: ["repeatable path"], omit: ["debug chatter"] },
    },
    HUMAN,
  ).extraction;
  const capabilities = createAgentSessionOrchestrationCapabilities({
    db,
    client: createLoopbackDbClient(db as never),
    hostId: "host-1",
    now: () => AT,
  });
  return { db, store, actions, extraction, capabilities };
}

function readSession(db: Database, sessionId: string): SessionRecord | undefined {
  const row = db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return undefined;
  return {
    id: String(row.id),
    hostId: String(row.host_id),
    contextId: String(row.context_id),
    runtimeAdapter: "codex-cli",
    status: String(row.status) as SessionRecord["status"],
    title: String(row.title),
    prompt: String(row.prompt),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function insertSession(db: Database, session: SessionRecord) {
  db.prepare(
    `INSERT INTO sessions
     (id, host_id, context_id, runtime_adapter, status, title, prompt, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    session.id,
    session.hostId,
    session.contextId,
    session.runtimeAdapter,
    session.status,
    session.title,
    session.prompt,
    session.createdAt,
    session.updatedAt,
  );
}

async function waitFor(check: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error("Timed out waiting for workflow extraction launch.");
}

test("authoring retry reuses one durable launch and binds its restricted capability", async () => {
  const { db, actions, extraction, capabilities } = harness();
  let shouldFail = true;
  const reservedSessionIds: string[] = [];
  const manager = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: () => AT,
    createSession: async (request, options): Promise<StartSessionResponse> => {
      reservedSessionIds.push(options.reservedSessionId);
      if (shouldFail) throw new Error("injected provider start failure");
      const session: SessionRecord = {
        id: options.reservedSessionId,
        hostId: "host-1",
        contextId: "context-1",
        runtimeAdapter: "codex-cli",
        status: "running",
        title: request.title ?? "Extract workflow",
        prompt: request.prompt,
        createdAt: AT,
        updatedAt: AT,
      };
      insertSession(db, session);
      const operations = extractionCapabilityOperationsForLaunch(db, session, {
        ...request,
        reservedSessionId: options.reservedSessionId,
      });
      expect(operations).toEqual(["workflow.extraction.context", "workflow.extraction.submit"]);
      capabilities.issue(session, { operations });
      return { session, node: { id: `node-${session.id}` } as never };
    },
    resolveAllocation: async ({ reservedSessionId }) => {
      const session = readSession(db, reservedSessionId);
      return session ? { verdict: "occupied", session } : { verdict: "available" };
    },
    emitDelta: () => undefined,
  });
  const authoring = createWorkflowExtractionAuthoring({
    db,
    actions,
    sessionLaunches: manager,
    now: () => AT,
  });
  const request = { expectedGeneration: 0, runtimeAdapter: "codex-cli" as const };

  const first = authoring.start(extraction.id, request);
  expect(first.authoringState).toBe("launching");
  await waitFor(() => manager.get(first.launch.id).phase === "failed");
  shouldFail = false;
  const retry = authoring.start(extraction.id, request);
  expect(retry.launch.id).toBe(first.launch.id);
  await waitFor(() => manager.get(first.launch.id).phase === "ready");
  const ready = authoring.start(extraction.id, request);

  expect(ready).toMatchObject({
    authoringState: "ready",
    extraction: {
      id: extraction.id,
      generation: 1,
      launchOperationId: first.launch.id,
      authoringSessionId: first.launch.reservedSessionId,
    },
  });
  expect(new Set(reservedSessionIds)).toEqual(new Set([first.launch.reservedSessionId]));
  expect(db.prepare("SELECT COUNT(*) AS count FROM session_launch_operations").get()).toEqual({
    count: 1,
  });
  expect(manager.get(first.launch.id).attempt).toBe(2);
  expect(() =>
    authoring.start(extraction.id, { ...request, providerInstanceId: "different-provider" }),
  ).toThrow("reused with a different request");
  db.prepare("UPDATE sessions SET status = 'stopped' WHERE id = ?").run(
    first.launch.reservedSessionId,
  );
  expect(() => authoring.start(extraction.id, request)).toThrow("lifecycle state");
  db.close();
});

test("daemon recovery reuses the reserved session instead of launching another agent", async () => {
  const { db, actions, extraction, capabilities } = harness();
  const dormantManager = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: () => AT,
    createSession: async () => {
      throw new Error("dormant manager must not launch");
    },
    resolveAllocation: async () => ({ verdict: "available" }),
    emitDelta: () => undefined,
    maxActivePerHost: 0,
  });
  const dormantAuthoring = createWorkflowExtractionAuthoring({
    db,
    actions,
    sessionLaunches: dormantManager,
    now: () => AT,
  });
  const request = { expectedGeneration: 0, runtimeAdapter: "codex-cli" as const };
  const queued = dormantAuthoring.start(extraction.id, request).launch;
  db.prepare("UPDATE session_launch_operations SET phase = 'starting_runtime' WHERE id = ?").run(
    queued.id,
  );
  const stored = getSessionLaunch(db, queued.id)!;
  const session: SessionRecord = {
    id: queued.reservedSessionId,
    hostId: "host-1",
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "running",
    title: "Recovered extraction",
    prompt: stored.request.prompt,
    createdAt: AT,
    updatedAt: AT,
  };
  insertSession(db, session);
  capabilities.issue(session, {
    operations: extractionCapabilityOperationsForLaunch(db, session, {
      ...stored.request,
      reservedSessionId: session.id,
    }),
  });

  let launches = 0;
  const recoveredManager = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: () => AT,
    createSession: async () => {
      launches += 1;
      throw new Error("recovery must reuse the existing session");
    },
    resolveAllocation: async ({ reservedSessionId }) => {
      const session = readSession(db, reservedSessionId);
      return session ? { verdict: "occupied", session } : { verdict: "available" };
    },
    emitDelta: () => undefined,
  });
  await waitFor(() => recoveredManager.get(queued.id).phase === "ready");
  const recoveredAuthoring = createWorkflowExtractionAuthoring({
    db,
    actions,
    sessionLaunches: recoveredManager,
    now: () => AT,
  });
  const ready = recoveredAuthoring.start(extraction.id, request);

  expect(ready.authoringState).toBe("ready");
  expect(ready.extraction.authoringSessionId).toBe(queued.reservedSessionId);
  expect(ready.launch.id).toBe(queued.id);
  expect(launches).toBe(0);
  expect(recoveredManager.get(queued.id).attempt).toBe(1);
  db.close();
});

test("binds the exact extraction capability before provider start", async () => {
  const { db, actions, extraction, capabilities } = harness();
  const manager = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: () => AT,
    createSession: async () => {
      throw new Error("the dormant manager must not launch");
    },
    resolveAllocation: async () => ({ verdict: "available" }),
    emitDelta: () => undefined,
    maxActivePerHost: 0,
  });
  const authoring = createWorkflowExtractionAuthoring({
    db,
    actions,
    sessionLaunches: manager,
    now: () => AT,
  });
  const queued = authoring.start(extraction.id, {
    expectedGeneration: 0,
    runtimeAdapter: "codex-cli",
  }).launch;
  db.prepare("UPDATE session_launch_operations SET phase = 'starting_runtime' WHERE id = ?").run(
    queued.id,
  );
  const stored = getSessionLaunch(db, queued.id)!;
  const session: SessionRecord = {
    id: queued.reservedSessionId,
    hostId: "host-1",
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "created",
    title: "Pre-bound extraction",
    prompt: stored.request.prompt,
    createdAt: AT,
    updatedAt: AT,
  };
  insertSession(db, session);
  const issued = capabilities.issue(session, {
    operations: extractionCapabilityOperationsForLaunch(db, session, {
      ...stored.request,
      reservedSessionId: session.id,
    }),
  });

  bindWorkflowExtractionBeforeProviderStart({
    db,
    actions,
    session,
    request: { ...stored.request, reservedSessionId: session.id },
    orchestrationCapabilityId: issued.capability.id,
  });

  expect(actions.get(extraction.id).extraction).toMatchObject({
    generation: 1,
    authoringSessionId: session.id,
    launchOperationId: queued.id,
    orchestrationCapabilityId: issued.capability.id,
  });
  await Bun.sleep(0);
  db.close();
});
