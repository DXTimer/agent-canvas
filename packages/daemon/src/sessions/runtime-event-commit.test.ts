import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { RuntimeEvent, SessionRecord } from "@agent-canvas/shared";
import { deriveSessionBucket, summarizeSessionForBucket } from "@agent-canvas/shared";
import { mapClaudeTranscriptEntry } from "./provider-runtime/runtime-event-mappers";
import { runtimeObservationWaits } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { migrateRuntimeEventAuthority } from "../db/runtime-event-authority-migration";
import { createLoopbackDbClient, createWorkerDbClient } from "../db/worker/db-client";
import { latestMigrationId } from "../db/migrations";
import { stableId } from "../system/ids";
import { createPersistentRuntimeEventBuffer } from "./runtime-event-persistence";
import { conversationHistory, pendingConversationQuestions } from "./conversation-store";
import {
  insertSession,
  getSession,
  listEvents,
  insertProviderInstance,
  upsertProviderSessionBinding,
} from "./store";
import { listApprovals } from "./approval-lifecycle-store";
import { listAttention } from "../attention/store";
import {
  createClaudeTranscriptIngestor,
  claudeTranscriptStateKey,
} from "../terminal/claude-transcript-ingestion";
import { createMemoryJsonlCursorStore } from "../terminal/jsonl-cursor-store";

const at = "2026-10-01T00:00:00.000Z";
const base = {
  sessionId: "s",
  providerInstanceId: "codex",
  providerKind: "codex-cli" as const,
  runtimeGenerationId: "g1",
  threadId: "thread",
  turnId: "turn",
  timestamp: at,
};
const event = (id: string, fields: Record<string, unknown> = {}): RuntimeEvent =>
  ({
    ...base,
    type: "message_chunk",
    role: "assistant",
    contentMode: "delta",
    itemId: "item",
    streamId: "text",
    text: id,
    eventId: id,
    ...fields,
  }) as RuntimeEvent;
const session: SessionRecord = {
  id: "s",
  hostId: "h",
  contextId: "ctx",
  runtimeAdapter: "codex-cli",
  status: "running",
  title: "Test",
  prompt: "",
  createdAt: at,
  updatedAt: at,
};
const databases: Database[] = [];
const roots: string[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(cap = 2000, path = ":memory:") {
  const db = new Database(path);
  databases.push(db);
  initializeDaemonDatabase(db);
  insertSession(db, session);
  const buffer = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db), cap);
  return { db, buffer };
}
function batch(parts: [string, string][]): RuntimeEvent {
  return event(parts[0]![0], {
    text: parts.map(([, text]) => text).join(""),
    textBatch: parts.map(([eventId, text]) => ({
      eventId,
      timestamp: at,
      bytes: Buffer.byteLength(text),
    })),
  });
}

test("native final authority survives admission limits and repeated snapshots cannot clear a later real request", async () => {
  const { db, buffer } = fixture();
  await buffer.commit(
    event("old-wait", {
      type: "runtime_observation",
      source: "claude-hooks",
      attention: { id: "old", kind: "approval", state: "waiting" },
    }),
  );
  const final = (timestamp: string) => ({
    ...mapClaudeTranscriptEntry(
      {
        type: "assistant",
        message: { id: "native-final", model: "claude", stop_reason: "end_turn", content: [] },
      },
      { ...base, timestamp, rootWaitsMayResolve: true },
    ).find((event) => event.type === "runtime_observation" && event.rootWaitsResolved)!,
    threadId: base.threadId,
  });
  await buffer.commit(final("2026-10-01T00:00:01.000Z"));
  expect(runtimeObservationWaits(getSession(db, "s")?.runtimeState)).toHaveLength(0);
  await buffer.commit(
    event("new-wait", {
      type: "runtime_observation",
      source: "claude-hooks",
      timestamp: "2026-10-01T00:00:01.500Z",
      attention: { id: "new", kind: "input", state: "waiting" },
    }),
  );
  expect((await buffer.commit(final("2026-10-01T00:00:02.000Z"))).inserted).toBe(false);
  expect(runtimeObservationWaits(getSession(db, "s")?.runtimeState).map((wait) => wait.id)).toEqual(
    ["new"],
  );
});

test("recovered final ancestry repairs a previously admitted idle snapshot without clearing newer input", async () => {
  const { db, buffer } = fixture();
  const native = {
    type: "assistant",
    message: { id: "recovered-final", model: "claude", stop_reason: "end_turn", content: [] },
  };
  const timestamp = "2026-10-01T00:00:01.000Z";
  const mapped = (mayResolve: boolean) =>
    mapClaudeTranscriptEntry(native, { ...base, timestamp, rootWaitsMayResolve: mayResolve }).map(
      (event) => ({ ...event, threadId: base.threadId }),
    );
  await buffer.commit(
    event("old-observation", {
      type: "runtime_observation",
      source: "claude-agents",
      attention: { id: "provider-wait", kind: "approval", state: "waiting" },
    }),
  );
  await buffer.commit(
    event("real-pending-question", {
      type: "user_input_request",
      requestId: "real-rpc",
      prompt: "Choose",
    }),
  );
  for (const event of mapped(false)) await buffer.commit(event);
  await buffer.commit(
    event("new-observation", {
      type: "runtime_observation",
      source: "claude-hooks",
      timestamp: "2026-10-01T00:00:02.000Z",
      attention: { id: "current", kind: "input", state: "waiting" },
    }),
  );
  const commits = [];
  for (const event of mapped(true)) commits.push(await buffer.commit(event));
  expect(commits.filter((event) => event.inserted)).toHaveLength(1);
  expect(runtimeObservationWaits(getSession(db, "s")?.runtimeState).map((wait) => wait.id)).toEqual(
    ["current"],
  );
  expect(pendingConversationQuestions(db, "s")).toMatchObject([{ requestId: "real-rpc" }]);
});

test("typed independent-work counts survive root completion, pruning and late starts without adding inventories to deltas", async () => {
  const { db, buffer } = fixture(2);
  const task = (
    id: string,
    kind: "subagent" | "background",
    status: "in_progress" | "completed",
    timestamp: string,
  ) =>
    event(`${id}-${status}-${timestamp}`, {
      type: "child_work_status",
      workId: id,
      workKind: kind,
      status,
      timestamp,
    });
  await buffer.commit(event("root-start", { type: "turn_started", turnId: "turn" }));
  await buffer.commit(task("agent", "subagent", "in_progress", "2026-10-01T00:00:01.000Z"));
  await buffer.commit(task("command", "background", "in_progress", "2026-10-01T00:00:02.000Z"));
  await buffer.commit(
    event("root-finished", {
      type: "turn_finished",
      stopReason: "end_turn",
      timestamp: "2026-10-01T00:00:03.000Z",
    }),
  );
  let current = getSession(db, "s")!;
  expect(current.runtimeSummary).toMatchObject({
    activeAgentCount: 1,
    activeBackgroundCommandCount: 1,
  });
  expect(summarizeSessionForBucket(current).activity).toMatchObject({
    main: false,
    agents: 1,
    commands: 1,
  });
  await buffer.commit(task("command", "background", "completed", "2026-10-01T00:00:04.000Z"));
  await buffer.commit(task("command", "background", "in_progress", "2026-10-01T00:00:02.500Z"));
  current = getSession(db, "s")!;
  expect(current.runtimeSummary).toMatchObject({
    activeAgentCount: 1,
    activeBackgroundCommandCount: 0,
  });
  expect(Object.keys(current.runtimeSummary!.activeChildren)).toHaveLength(1);
  await buffer.commit(task("agent", "subagent", "completed", "2026-10-01T00:00:05.000Z"));
  db.prepare("UPDATE sessions SET disposition = 'done', disposition_at = ? WHERE id = 's'").run(
    "2026-10-01T00:00:06.000Z",
  );
  expect(
    (await buffer.commit(task("agent", "subagent", "in_progress", "2026-10-01T00:00:01.500Z")))
      .inserted,
  ).toBe(false);
  expect(getSession(db, "s")?.disposition).toBe("done");
  expect(getSession(db, "s")?.runtimeSummary).toMatchObject({
    activeAgentCount: 0,
    activeBackgroundCommandCount: 0,
    activeChildren: {},
  });
});

test("continued Claude task scopes deduplicate starts and repair an admitted completion's legacy alias", async () => {
  const { db, buffer } = fixture(2);
  db.prepare(
    "UPDATE sessions SET runtime_adapter = 'claude-code', adapter_session_id = 'original' WHERE id = 's'",
  ).run();
  insertProviderInstance(db, {
    id: "claude",
    kind: "claude-code",
    transport: "claude-pty",
    hostId: "h",
    label: "Claude",
    enabled: true,
    config: {},
    createdAt: at,
    updatedAt: at,
  });
  upsertProviderSessionBinding(db, {
    sessionId: "s",
    providerInstanceId: "claude",
    adapterSessionId: "continued",
    status: "running",
  });
  const task = (
    id: string,
    workId: string,
    workKind: "subagent" | "background",
    status: "in_progress" | "completed",
    timestamp: string,
    threadId = "original",
  ) =>
    event(id, {
      type: "child_work_status",
      providerKind: "claude-code",
      providerInstanceId: "claude",
      threadId,
      workId,
      workKind,
      status,
      timestamp,
    });
  for (const kind of ["subagent", "background"] as const) {
    const start = task(`${kind}-hook`, kind, kind, "in_progress", "2026-10-01T00:00:01.000Z");
    const nativeStart = task(
      `${kind}-native`,
      kind,
      kind,
      "in_progress",
      "2026-10-01T00:00:01.010Z",
      "continued",
    );
    await buffer.commit(start);
    await buffer.commit(nativeStart);
    expect(getSession(db, "s")?.runtimeSummary).toMatchObject({
      activeAgentCount: kind === "subagent" ? 1 : 0,
      activeBackgroundCommandCount: kind === "background" ? 1 : 0,
    });
    const completion = task(`${kind}-finish`, kind, kind, "completed", "2026-10-01T00:00:02.000Z");
    await buffer.commit(completion);
    // The former projection could retain the transcript alias even though its
    // hook completion had already committed. Reproduce that durable checkpoint.
    const alias = stableId(JSON.stringify(["continued", kind]));
    for (const indexKind of ["child", kind === "background" ? "background" : "agent"])
      db.prepare("INSERT INTO runtime_active_work VALUES (?, ?, ?, ?)").run(
        "s",
        indexKind,
        alias,
        "2026-10-01T00:00:01.010Z",
      );
    const checkpoint = getSession(db, "s")!.runtimeSummary!;
    db.prepare("UPDATE sessions SET runtime_summary_json = ? WHERE id = 's'").run(
      JSON.stringify({
        ...checkpoint,
        activeChildren: { [alias]: "2026-10-01T00:00:01.010Z" },
        activeAgentCount: kind === "subagent" ? 1 : 0,
        activeBackgroundCommandCount: kind === "background" ? 1 : 0,
      }),
    );
    expect((await buffer.commit(completion)).inserted).toBe(true);
    expect(getSession(db, "s")?.runtimeSummary).toMatchObject({
      activeAgentCount: 0,
      activeBackgroundCommandCount: 0,
      activeChildren: {},
    });
    expect((await buffer.commit(completion)).inserted).toBe(false);
    expect(
      (
        await buffer.commit(
          task(
            `${kind}-delayed`,
            kind,
            kind,
            "in_progress",
            "2026-10-01T00:00:01.500Z",
            "continued",
          ),
        )
      ).inserted,
    ).toBe(false);
  }
  await buffer.commit(
    task("root-scoped", "same-id", "subagent", "in_progress", "2026-10-01T00:00:03.000Z"),
  );
  await buffer.commit({
    ...task(
      "nested-scoped",
      "nested-command",
      "background",
      "in_progress",
      "2026-10-01T00:00:03.000Z",
      "nested-child",
    ),
    parentThreadId: "original",
  });
  expect(getSession(db, "s")?.runtimeSummary).toMatchObject({
    activeAgentCount: 1,
    activeBackgroundCommandCount: 1,
  });
  await buffer.commit(
    task("root-scoped-finish", "same-id", "subagent", "completed", "2026-10-01T00:00:04.000Z"),
  );
  expect(getSession(db, "s")?.runtimeSummary).toMatchObject({
    activeAgentCount: 0,
    activeBackgroundCommandCount: 1,
  });
  await buffer.commit({
    ...task(
      "nested-scoped-finish",
      "nested-command",
      "background",
      "completed",
      "2026-10-01T00:00:05.000Z",
      "nested-child",
    ),
    parentThreadId: "original",
  });
  expect(getSession(db, "s")?.runtimeSummary).toMatchObject({
    activeAgentCount: 0,
    activeBackgroundCommandCount: 0,
  });
});

test("Claude task identity is shared across reporting threads while nested provenance remains intact", async () => {
  const { db, buffer } = fixture();
  db.prepare(
    "UPDATE sessions SET runtime_adapter = 'claude-code', adapter_session_id = 'native' WHERE id = 's'",
  ).run();
  const task = (
    id: string,
    workId: string,
    kind: "subagent" | "background",
    status: "in_progress" | "completed",
    child = false,
    second = 0,
  ): Extract<RuntimeEvent, { type: "child_work_status" }> =>
    event(id, {
      type: "child_work_status",
      providerKind: "claude-code",
      workId,
      workKind: kind,
      status,
      threadId: child ? "nested-agent" : "native",
      ...(child ? { parentThreadId: "native" } : {}),
      timestamp: `2026-10-01T00:00:0${second}.000Z`,
    }) as Extract<RuntimeEvent, { type: "child_work_status" }>;
  await buffer.commit(task("hook-agent", "agent-one", "subagent", "in_progress"));
  await buffer.commit({
    ...task("child-agent-handoff", "agent-one", "subagent", "in_progress", true, 1),
    startOrigin: "handoff",
  });
  await buffer.commit(task("nested-shell", "shell-one", "background", "in_progress", true, 1));
  expect(getSession(db, "s")!.runtimeSummary).toMatchObject({
    activeAgentCount: 1,
    activeBackgroundCommandCount: 1,
  });
  const nestedFact = db
    .prepare(
      "SELECT event_json FROM conversation_items WHERE session_id = 's' AND json_extract(event_json, '$.workId') = 'shell-one'",
    )
    .get() as { event_json: string };
  expect(JSON.parse(nestedFact.event_json)).toMatchObject({
    threadId: "nested-agent",
    parentThreadId: "native",
  });
  await buffer.commit(
    task("global-shell-completion", "shell-one", "background", "completed", false, 2),
  );
  expect(getSession(db, "s")!.runtimeSummary).toMatchObject({
    activeAgentCount: 1,
    activeBackgroundCommandCount: 0,
  });
  expect(
    (
      await buffer.commit({
        ...task("late-nested-handoff", "shell-one", "background", "in_progress", true, 3),
        startOrigin: "handoff",
      })
    ).inserted,
  ).toBe(false);
  // Upgrade a legacy child-scoped duplicate without replaying its already-admitted completion.
  const alias = stableId(JSON.stringify(["nested-agent", "agent-one"]));
  for (const kind of ["child", "agent"])
    db.prepare("INSERT INTO runtime_active_work VALUES (?, ?, ?, ?)").run("s", kind, alias, at);
  await buffer.commit(
    event("recover-nested-alias", {
      type: "runtime_observation",
      source: "claude-registry",
      activity: "unavailable",
      timestamp: "2026-10-01T00:00:04.000Z",
    }),
  );
  expect(getSession(db, "s")!.runtimeSummary).toMatchObject({
    activeAgentCount: 1,
    activeBackgroundCommandCount: 0,
  });
  await buffer.commit(
    task("global-agent-completion", "agent-one", "subagent", "completed", false, 5),
  );
  expect(getSession(db, "s")!.runtimeSummary).toMatchObject({
    activeAgentCount: 0,
    activeBackgroundCommandCount: 0,
  });
});

test("live native shell evidence restores independent work after a restart without a main-agent spinner", async () => {
  const { db, buffer } = fixture();
  for (const workId of ["one", "two"])
    await buffer.commit(
      event(`start-${workId}`, {
        type: "child_work_status",
        workId,
        workKind: "background",
        status: "in_progress",
      }),
    );
  await buffer.commit(
    event("root-done", {
      type: "turn_finished",
      timestamp: "2026-10-01T00:00:01.000Z",
      stopReason: "end_turn",
    }),
  );
  await buffer.commit(
    event("restart", {
      type: "runtime_observation",
      source: "claude-registry",
      activity: "unavailable",
      timestamp: "2026-10-01T00:00:02.000Z",
    }),
  );
  expect(summarizeSessionForBucket(getSession(db, "s")!).activity.commands).toBe(0);
  await buffer.commit(
    event("verified-native-shell", {
      type: "runtime_observation",
      source: "claude-registry",
      activity: "running",
      workKind: "background",
      timestamp: "2026-10-01T00:00:03.000Z",
    }),
  );
  expect(summarizeSessionForBucket(getSession(db, "s")!).activity).toEqual({
    main: false,
    agents: 0,
    commands: 2,
    bounded: false,
  });
  expect(deriveSessionBucket(getSession(db, "s")!)).toBe("progress");
  await buffer.commit(
    event("real-wait-during-shells", {
      type: "runtime_observation",
      source: "claude-hooks",
      timestamp: "2026-10-01T00:00:04.000Z",
      attention: { id: "current", kind: "approval", state: "waiting" },
    }),
  );
  expect(deriveSessionBucket(getSession(db, "s")!)).toBe("input");
  expect(summarizeSessionForBucket(getSession(db, "s")!).activity.commands).toBe(2);
});

test("restart repairs legacy duplicate task scopes using durable completions outside the event tail", async () => {
  const { db, buffer } = fixture(2);
  db.prepare(
    "UPDATE sessions SET runtime_adapter = 'claude-code', adapter_session_id = 'original' WHERE id = 's'",
  ).run();
  insertProviderInstance(db, {
    id: "claude",
    kind: "claude-code",
    transport: "claude-pty",
    hostId: "h",
    label: "Claude",
    enabled: true,
    config: {},
    createdAt: at,
    updatedAt: at,
  });
  upsertProviderSessionBinding(db, {
    sessionId: "s",
    providerInstanceId: "claude",
    adapterSessionId: "continued",
    status: "running",
  });
  for (const id of ["still-running", "already-done"]) {
    await buffer.commit(
      event(`legacy-${id}`, {
        type: "child_work_status",
        providerKind: "claude-code",
        providerInstanceId: "claude",
        threadId: "original",
        workId: id,
        workKind: "background",
        status: "in_progress",
      }),
    );
    const alias = stableId(JSON.stringify(["continued", id]));
    for (const kind of ["child", "background"])
      db.prepare("INSERT INTO runtime_active_work VALUES (?, ?, ?, ?)").run("s", kind, alias, at);
  }
  // The old mapper committed this native completion under its continued scope,
  // leaving the original hook's active key. Runtime-event retention cannot recover it.
  const completed = event("legacy-native-completion", {
    type: "child_work_status",
    providerKind: "claude-code",
    threadId: "continued",
    workId: "already-done",
    workKind: "background",
    status: "completed",
    timestamp: "2026-10-01T00:00:01.000Z",
  });
  db.prepare("INSERT INTO conversation_items VALUES (?, ?, ?, ?, ?)").run(
    "s",
    "old-native-completion",
    100,
    100,
    JSON.stringify(completed),
  );
  await buffer.commit(event("unrelated-a"));
  await buffer.commit(event("unrelated-b"));
  await buffer.commit(
    event("startup-recovery", {
      type: "runtime_observation",
      source: "claude-registry",
      activity: "unavailable",
      timestamp: "2026-10-01T00:00:02.000Z",
    }),
  );
  expect(getSession(db, "s")!.runtimeSummary).toMatchObject({
    activeAgentCount: 0,
    activeBackgroundCommandCount: 1,
  });
  expect(Object.keys(getSession(db, "s")!.runtimeSummary!.activeChildren)).toHaveLength(1);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM runtime_active_work WHERE session_id = 's' AND kind = 'background'",
      )
      .get(),
  ).toEqual({ n: 1 });
  await buffer.commit(
    event("recovered-idle", {
      type: "runtime_observation",
      source: "claude-registry",
      activity: "idle",
      timestamp: "2026-10-01T00:00:03.000Z",
    }),
  );
  expect(summarizeSessionForBucket(getSession(db, "s")!).activity).toMatchObject({
    main: false,
    agents: 0,
    commands: 1,
  });
  expect((await buffer.replay("s")).events).toHaveLength(2);
});

test("tool completion uses native identity across root turns and child tools never become root-spinner evidence", async () => {
  const { db, buffer } = fixture();
  await buffer.commit(
    event("tool-start", {
      type: "tool_call",
      toolCallId: "native-tool",
      name: "Bash",
      status: "in_progress",
      turnId: "old-turn",
    }),
  );
  await buffer.commit(
    event("tool-done", {
      type: "tool_call",
      toolCallId: "native-tool",
      name: "Bash",
      status: "completed",
      turnId: "new-turn",
    }),
  );
  expect(getSession(db, "s")?.runtimeSummary?.activeTools).toEqual({});
  await buffer.commit(
    event("child-tool", {
      type: "tool_call",
      toolCallId: "child-tool",
      name: "Bash",
      status: "in_progress",
      threadId: "child",
      parentThreadId: "thread",
    }),
  );
  expect(getSession(db, "s")?.runtimeSummary?.activeTools).toEqual({});
});

test("disk and worker restart retain independent tasks and apply completions from the disconnected interval", async () => {
  const root = mkdtempSync(join(tmpdir(), "work-reconnect-"));
  roots.push(root);
  const path = join(root, "db.sqlite");
  let db = new Database(path);
  initializeDaemonDatabase(db);
  insertSession(db, { ...session, runtimeAdapter: "claude-code" });
  let buffer = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db), 2);
  const work = (id: string, kind: string, status: string, timestamp = at) =>
    event(`${id}-${status}`, {
      type: "child_work_status",
      workId: id,
      workKind: kind,
      status,
      timestamp,
    });
  for (const kind of ["subagent", "background"])
    for (const id of ["one", "two"])
      await buffer.commit(work(`${kind}-${id}`, kind, "in_progress"));
  await buffer.commit(
    event("provider-before", {
      type: "runtime_observation",
      source: "claude-registry",
      activity: "running",
    }),
  );
  // Reproduce the already-deployed scalar damage; the durable ledger still has all four tasks.
  db.prepare(
    "UPDATE sessions SET runtime_summary_json = json_set(runtime_summary_json, '$.activeAgentCount', 0, '$.activeBackgroundCommandCount', 1) WHERE id = 's'",
  ).run();
  db.close();
  db = new Database(path);
  const worker = createWorkerDbClient({
    databasePath: path,
    expectedMigrationId: latestMigrationId(),
  });
  await worker.ready;
  try {
    buffer = createPersistentRuntimeEventBuffer(db, worker.client, 2);
    await buffer.commit(
      event("restart-work", {
        type: "runtime_observation",
        source: "claude-registry",
        activity: "unavailable",
        timestamp: "2026-10-01T00:00:02.000Z",
      }),
    );
    expect(getSession(db, "s")!.runtimeSummary).toMatchObject({
      activeAgentCount: 2,
      activeBackgroundCommandCount: 2,
    });
    expect(summarizeSessionForBucket(getSession(db, "s")!).activity).toMatchObject({
      agents: 0,
      commands: 0,
    });
    // This native completion happened while the daemon was down, before its invalidation.
    const completed = work("subagent-one", "subagent", "completed", "2026-10-01T00:00:01.000Z");
    await buffer.commit(completed);
    await buffer.commit(
      event("provider-reconnected", {
        type: "runtime_observation",
        source: "claude-registry",
        activity: "running",
        timestamp: "2026-10-01T00:00:03.000Z",
      }),
    );
    expect(summarizeSessionForBucket(getSession(db, "s")!).activity).toMatchObject({
      agents: 1,
      commands: 2,
    });
    await buffer.commit(work("background-one", "background", "failed", "2026-10-01T00:00:04.000Z"));
    expect(summarizeSessionForBucket(getSession(db, "s")!).activity).toMatchObject({
      agents: 1,
      commands: 1,
    });
    expect((await buffer.commit(completed)).inserted).toBe(false);
    await buffer.commit(
      event("root-idle", {
        type: "runtime_observation",
        source: "claude-registry",
        activity: "idle",
        timestamp: "2026-10-01T00:00:05.000Z",
      }),
    );
    expect(deriveSessionBucket(getSession(db, "s")!)).toBe("progress");
    expect(summarizeSessionForBucket(getSession(db, "s")!).activity).toMatchObject({
      main: false,
      agents: 1,
      commands: 1,
    });
    await buffer.commit(work("subagent-two", "subagent", "completed", "2026-10-01T00:00:06.000Z"));
    await buffer.commit(
      work("background-two", "background", "cancelled", "2026-10-01T00:00:07.000Z"),
    );
    expect(summarizeSessionForBucket(getSession(db, "s")!).activity).toMatchObject({
      main: false,
      agents: 0,
      commands: 0,
    });
    expect((await buffer.replay("s")).events).toHaveLength(2);
  } finally {
    await worker.client.close();
    db.close();
  }
});

test("independent work fences compare instants across valid timestamp representations", async () => {
  const { db, buffer } = fixture();
  const task = (id: string, status: "in_progress" | "completed", timestamp: string) =>
    event(id, {
      type: "child_work_status",
      workId: "native",
      workKind: "background",
      status,
      timestamp,
    });
  await buffer.commit(task("start", "in_progress", "2026-10-01T00:00:01Z"));
  await buffer.commit(task("done", "completed", "2026-10-01T00:00:01.500+00:00"));
  await buffer.commit(task("late-start", "in_progress", "2026-10-01T00:00:01.200Z"));
  expect(getSession(db, "s")?.runtimeSummary).toMatchObject({
    activeChildren: {},
    activeBackgroundCommandCount: 0,
  });
});

test("a fast native shell completion can precede its async handoff timestamp and still closes exactly once", async () => {
  const { db, buffer } = fixture();
  db.prepare("UPDATE sessions SET runtime_adapter = 'claude-code' WHERE id = 's'").run();
  const task = (id: string, status: string, timestamp: string, workKind = "background") =>
    event(id, {
      type: "child_work_status",
      providerKind: "claude-code",
      workId: "fast-task",
      workKind,
      status,
      timestamp,
      ...(workKind === "background" && status === "in_progress" ? { startOrigin: "handoff" } : {}),
    });
  await buffer.commit(task("async-handoff", "in_progress", "2026-10-01T00:00:01.287Z"));
  const result = await buffer.commit(
    task("earlier-native-completion", "completed", "2026-10-01T00:00:01.209Z"),
  );
  expect(result.inserted).toBe(true);
  expect(result.event.timestamp).toBe("2026-10-01T00:00:01.209Z");
  expect(getSession(db, "s")!.runtimeSummary?.activeBackgroundCommandCount).toBe(0);
  expect(
    (await buffer.commit(task("late-handoff", "in_progress", "2026-10-01T00:00:01.300Z"))).inserted,
  ).toBe(false);
  expect(getSession(db, "s")!.runtimeSummary?.activeBackgroundCommandCount).toBe(0);
  // Agent resumes can use the same native agent ID for a later execution.
  await buffer.commit(task("agent-start", "in_progress", "2026-10-01T00:00:02Z", "subagent"));
  await buffer.commit(task("agent-stop", "completed", "2026-10-01T00:00:03Z", "subagent"));
  expect(
    (await buffer.commit(task("agent-resume", "in_progress", "2026-10-01T00:00:04Z", "subagent")))
      .inserted,
  ).toBe(true);
  expect(getSession(db, "s")!.runtimeSummary?.activeAgentCount).toBe(1);
});

test("late async agent announcements cannot extend or resurrect an ended execution while explicit resumes still work", async () => {
  const { db, buffer } = fixture();
  db.prepare("UPDATE sessions SET runtime_adapter = 'claude-code' WHERE id = 's'").run();
  const task = (id: string, status: string, timestamp: string, snapshot = false) =>
    event(id, {
      type: "child_work_status",
      providerKind: "claude-code",
      workId: "agent",
      workKind: "subagent",
      status,
      timestamp,
      ...(snapshot ? { startOrigin: "handoff" } : {}),
    });
  await buffer.commit(task("native-agent-start", "in_progress", "2026-10-01T00:00:01.000Z"));
  await buffer.commit(task("late-async-result", "in_progress", "2026-10-01T00:00:01.300Z", true));
  expect(
    (await buffer.commit(task("native-agent-done", "completed", "2026-10-01T00:00:01.200Z")))
      .inserted,
  ).toBe(true);
  expect(getSession(db, "s")!.runtimeSummary?.activeAgentCount).toBe(0);
  expect(
    (
      await buffer.commit(
        task("repeated-async-result", "in_progress", "2026-10-01T00:00:01.400Z", true),
      )
    ).inserted,
  ).toBe(false);
  expect(
    (await buffer.commit(task("real-agent-resume", "in_progress", "2026-10-01T00:00:02Z")))
      .inserted,
  ).toBe(true);
  expect(
    (
      await buffer.commit(
        task("resumed-async-result", "in_progress", "2026-10-01T00:00:02.100Z", true),
      )
    ).inserted,
  ).toBe(true);
  expect(getSession(db, "s")!.runtimeSummary?.activeAgentCount).toBe(1);
});

test("constituent receipts reject duplicate and overlapping Unicode batches before sequence allocation", async () => {
  const { db, buffer } = fixture();
  expect(
    (
      await buffer.commit(
        batch([
          ["a", "é"],
          ["b", "🦋"],
        ]),
      )
    ).sequence,
  ).toBe(1);
  expect(
    (
      await buffer.commit(
        batch([
          ["b", "🦋"],
          ["c", "好"],
          ["c", "好"],
        ]),
      )
    ).sequence,
  ).toBe(2);
  expect(
    (
      await buffer.commit(
        batch([
          ["a", "é"],
          ["b", "🦋"],
        ]),
      )
    ).inserted,
  ).toBe(false);
  expect(conversationHistory(db, "s").events[0]?.event).toMatchObject({
    text: "é🦋好",
    itemId: "item",
    threadId: "thread",
    contentMode: "snapshot",
  });
  expect((await buffer.replay("s")).lastSequence).toBe(2);
  expect(listEvents(db, "s")).toEqual([]);
  // Text equality is not an occurrence identity.
  await buffer.commit(event("d", { text: "好" }));
  expect(conversationHistory(db, "s").events[0]?.event).toMatchObject({ text: "é🦋好好" });
});

test("malformed byte boundaries roll back the entire event and projections", async () => {
  const { db, buffer } = fixture();
  await expect(
    buffer.commit(
      event("a", {
        text: "é",
        textBatch: [
          { eventId: "a", timestamp: at, bytes: 1 },
          { eventId: "b", timestamp: at, bytes: 1 },
        ],
      }),
    ),
  ).rejects.toThrow("UTF-8");
  expect((await buffer.replay("s")).lastSequence).toBe(0);
  expect(getSession(db, "s")?.runtimeSummary).toBeUndefined();
});

test("snapshots replace batches and durable views survive pruning and a real worker restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "canonical-restart-"));
  roots.push(root);
  const path = join(root, "db.sqlite");
  const { db, buffer } = fixture(2, path);
  await buffer.commit(event("a"));
  await buffer.commit(event("final", { text: "final answer", contentMode: "snapshot" }));
  await buffer.commit(
    event("approval", {
      type: "approval_request",
      requestId: "r",
      approvalId: "a",
      bindingId: "binding",
      tool: "shell",
    }),
  );
  await buffer.commit(
    event("usage", {
      type: "usage",
      usage: {
        id: "usage-row",
        sessionId: "s",
        timestamp: at,
        source: "codex-cli-json",
        scope: "turn",
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 0,
        reasoningOutputTokens: 0,
        inputTokens: 12,
        outputTokens: 4,
        totalTokens: 16,
      },
    }),
  );
  const worker = createWorkerDbClient({
    databasePath: path,
    expectedMigrationId: latestMigrationId(),
  });
  await worker.ready;
  try {
    const restarted = createPersistentRuntimeEventBuffer(db, worker.client, 2);
    expect((await restarted.replay("s")).events).toHaveLength(2);
    expect(
      conversationHistory(db, "s").events.find(({ event }) => event.type === "message_chunk")
        ?.event,
    ).toMatchObject({ text: "final answer" });
    expect(listApprovals(db, "s")[0]?.state).toBe("pending");
    expect(getSession(db, "s")?.runtimeSummary?.sequence).toBe(4);
    expect(
      db.prepare("SELECT input_tokens FROM session_usage WHERE id = ?").get("usage-row"),
    ).toEqual({ input_tokens: 12 });
    expect((await restarted.commit(event("a"))).inserted).toBe(false);
    migrateRuntimeEventAuthority(db);
    migrateRuntimeEventAuthority(db);
    expect((await restarted.commit(event("a"))).inserted).toBe(false);
  } finally {
    await worker.client.close();
  }
});

test("turn completion, child boundaries and terminal outcomes preserve exact pending interactions", async () => {
  const { db, buffer } = fixture();
  await buffer.commit(
    event("question", { type: "user_input_request", requestId: "q", prompt: "Choose" }),
  );
  await buffer.commit(
    event("child", {
      type: "session_status",
      status: "finished",
      parentThreadId: "thread",
      threadId: "child",
    }),
  );
  expect(getSession(db, "s")?.status).toBe("needs_attention");
  await buffer.commit(event("turn", { type: "turn_finished", stopReason: "completed" }));
  expect(pendingConversationQuestions(db, "s")).toHaveLength(1);
  expect(getSession(db, "s")?.status).toBe("needs_attention");
  await buffer.commit(event("answer", { type: "user_input_resolved", requestId: "q" }));
  expect(getSession(db, "s")?.status).toBe("running");
  await buffer.commit(
    event("exit", {
      type: "session_status",
      status: "finished",
      termination: { reason: "exit", exitCode: 0 },
    }),
  );
  expect(
    (await buffer.commit(event("another-exit", { type: "session_status", status: "failed" })))
      .inserted,
  ).toBe(false);
  await buffer.commit(event("late", { text: "late" }));
  expect(getSession(db, "s")?.status).toBe("finished");
  expect(getSession(db, "s")?.runtimeSummary?.terminalStatus).toBe("finished");
});

test("nonfatal errors remain diagnostic, fatal errors yield one terminal outcome", async () => {
  const { db, buffer } = fixture();
  await buffer.commit(event("diagnostic", { type: "error", message: "retrying", fatal: false }));
  expect(getSession(db, "s")?.status).toBe("running");
  await buffer.commit(event("fatal", { type: "error", message: "failed", fatal: true }));
  expect(getSession(db, "s")?.status).toBe("failed");
  expect(listAttention(db, "s").filter((item) => item.type === "failed")).toHaveLength(1);
  expect(
    (await buffer.commit(event("failed-status", { type: "session_status", status: "failed" })))
      .inserted,
  ).toBe(false);
});

test("a new generation owns current state; old starts and output cannot reactivate it", async () => {
  const { db, buffer } = fixture();
  await buffer.commit(event("start", { type: "session_status", status: "starting" }));
  await buffer.commit(
    event("start", { type: "session_status", status: "starting", runtimeGenerationId: "g2" }),
  );
  expect(
    (await buffer.commit(event("late-start", { type: "session_status", status: "starting" })))
      .inserted,
  ).toBe(false);
  expect((await buffer.commit(event("old-output"))).inserted).toBe(false);
  await buffer.commit(event("same-native-id", { runtimeGenerationId: "g2", text: "new" }));
  expect(getSession(db, "s")?.runtimeSummary?.runtimeGenerationId).toBe("g2");
});

test("a child answer with a reused request id cannot resolve the parent or its exact attention", async () => {
  const { db, buffer } = fixture();
  await buffer.commit(
    event("root-question", { type: "user_input_request", requestId: "same", prompt: "Parent" }),
  );
  await buffer.commit(
    event("child-question", {
      type: "user_input_request",
      requestId: "same",
      prompt: "Child",
      threadId: "child",
      parentThreadId: "thread",
    }),
  );
  await buffer.commit(
    event("child-answer", {
      type: "user_input_resolved",
      requestId: "same",
      threadId: "child",
      parentThreadId: "thread",
    }),
  );
  expect(pendingConversationQuestions(db, "s")).toHaveLength(1);
  expect(getSession(db, "s")?.status).toBe("needs_attention");
  expect(listAttention(db, "s").find((item) => item.type === "question")?.state).toBe("open");
  await buffer.commit(event("root-answer", { type: "user_input_resolved", requestId: "same" }));
  expect(pendingConversationQuestions(db, "s")).toHaveLength(0);
  expect(listAttention(db, "s").find((item) => item.type === "question")?.state).toBe("resolved");
});

test("late lifecycle and fatal diagnostics cannot reopen work or repeat a terminal action", async () => {
  const { db, buffer } = fixture();
  await buffer.commit(
    event("exit", {
      type: "session_status",
      status: "finished",
      termination: { reason: "exit", exitCode: 0 },
    }),
  );
  await buffer.commit(event("late-start", { type: "turn_started", turnId: "late" }));
  expect(
    db.prepare("SELECT active_turn_id FROM conversation_state WHERE session_id = 's'").get(),
  ).toEqual({ active_turn_id: null });
  const late = await buffer.commit(
    event("late-error", { type: "error", message: "late diagnostic", fatal: true }),
  );
  expect(late.event).toMatchObject({ type: "error", fatal: true });
  expect(late.actionable).toBe(false);
  expect(late.stateChanged).toBe(false);
  expect(
    (
      await buffer.commit(
        event("restart-same-generation", { type: "session_status", status: "starting" }),
      )
    ).inserted,
  ).toBe(false);
  expect(getSession(db, "s")?.status).toBe("finished");
});

test("compact activity remains bounded while durable active work survives checkpoint truncation", async () => {
  const { db, buffer } = fixture();
  for (let index = 0; index < 40; index++)
    await buffer.commit(
      event(`tool-${index}`, {
        type: "tool_call",
        toolCallId: `call-${index}`,
        name: "shell",
        status: "in_progress",
      }),
    );
  expect(Object.keys(getSession(db, "s")!.runtimeSummary!.activeTools)).toHaveLength(32);
  for (let index = 8; index < 40; index++)
    await buffer.commit(
      event(`done-${index}`, {
        type: "tool_call",
        toolCallId: `call-${index}`,
        name: "shell",
        status: "completed",
      }),
    );
  expect(Object.keys(getSession(db, "s")!.runtimeSummary!.activeTools)).toHaveLength(8);
});

test("cumulative usage replaces the retained row while provider timestamps remain intact", async () => {
  const { db, buffer } = fixture();
  const usage = {
    id: "u",
    sessionId: "s",
    timestamp: at,
    source: "codex-cli-json",
    scope: "turn",
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    reasoningOutputTokens: 0,
    inputTokens: 12,
    outputTokens: 4,
    totalTokens: 16,
  };
  await buffer.commit(event("u1", { type: "usage", usage }));
  await buffer.commit(
    event("u2", {
      type: "usage",
      usage: { ...usage, outputTokens: 8, totalTokens: 20 },
      replaceExisting: true,
    }),
  );
  expect(
    db
      .prepare(
        "SELECT COUNT(*) AS n, MAX(total_tokens) AS total FROM session_usage WHERE session_id = 's'",
      )
      .get(),
  ).toEqual({ n: 1, total: 20 });
  expect((await buffer.list("s")).every((item) => item.timestamp === at)).toBe(true);
});

test("failure before commit keeps source cursors; failure after commit cannot repeat consumption", async () => {
  const root = mkdtempSync(join(tmpdir(), "canonical-cursor-"));
  roots.push(root);
  const path = join(root, "transcript.jsonl");
  writeFileSync(
    path,
    JSON.stringify({
      type: "assistant",
      uuid: "native",
      message: { content: [{ type: "text", text: "hello" }] },
    }) + "\n",
  );
  const { db, buffer } = fixture();
  const cursors = createMemoryJsonlCursorStore();
  let consumed = 0;
  const ingest = createClaudeTranscriptIngestor({
    transcriptSeen: new Map(),
    transcriptOffsets: cursors,
    recordEvent: () => {},
    recordUsageBatch: async () => [],
    eventAlreadyRecorded: () => false,
    onTranscriptEntry: async (_id, _entry, occurrenceId) => {
      const result = await buffer.commit(event(occurrenceId, { text: "hello" }));
      if (result.inserted) consumed++;
    },
  });
  db.exec(
    "CREATE TRIGGER fail_summary BEFORE UPDATE OF runtime_summary_json ON sessions BEGIN SELECT RAISE(ABORT, 'injected before commit'); END",
  );
  await ingest.ingestClaudeTranscript("s", path);
  expect(cursors.get(claudeTranscriptStateKey("s", path))).toBeUndefined();
  expect(consumed).toBe(0);
  expect(await buffer.list("s")).toHaveLength(0);
  db.exec("DROP TRIGGER fail_summary");
  await ingest.ingestClaudeTranscript("s", path);
  expect(consumed).toBe(1);
  // Re-read after a crash between event commit and source acknowledgement.
  const restored = createClaudeTranscriptIngestor({
    transcriptSeen: new Map(),
    recordEvent: () => {},
    recordUsageBatch: async () => [],
    eventAlreadyRecorded: () => false,
    onTranscriptEntry: async (_id, _entry, occurrenceId) => {
      const result = await buffer.commit(event(occurrenceId, { text: "hello" }));
      if (result.inserted) consumed++;
    },
  });
  await restored.ingestClaudeTranscript("s", path);
  expect(consumed).toBe(1);
  expect((await buffer.replay("s")).lastSequence).toBe(1);
});

test("late output repairs its conversation without replacing a newer turn checkpoint", async () => {
  const { db, buffer } = fixture();
  await buffer.commit(event("start-old", { type: "turn_started", turnId: "old" }));
  await buffer.commit(event("old", { turnId: "old", itemId: "old-item" }));
  await buffer.commit(
    event("finish-old", { type: "turn_finished", turnId: "old", stopReason: "completed" }),
  );
  await buffer.commit(event("start-new", { type: "turn_started", turnId: "new" }));
  await buffer.commit(event("new", { turnId: "new", itemId: "new-item" }));
  await buffer.commit(event("late-old", { turnId: "old", itemId: "old-item", text: " late" }));
  expect(getSession(db, "s")?.runtimeSummary).toMatchObject({
    lastRootTurnId: "new",
    lastRootMessage: "new",
  });
  expect(
    conversationHistory(db, "s")
      .events.map(({ event }) => event)
      .filter((event) => event.type === "message_chunk" && event.turnId === "old"),
  ).toMatchObject([{ text: "old late" }]);
});

test("idempotent receipt migration retains explicit batch constituents without inventing identities", async () => {
  const { db, buffer } = fixture();
  await buffer.commit(
    batch([
      ["a", "é"],
      ["b", "🦋"],
    ]),
  );
  db.exec("DELETE FROM runtime_event_receipts");
  migrateRuntimeEventAuthority(db);
  migrateRuntimeEventAuthority(db);
  expect((await buffer.commit(event("b", { text: "🦋" }))).inserted).toBe(false);
  expect((await buffer.replay("s")).lastSequence).toBe(1);
});

test("buffered provider activity cannot replace stopping before acknowledged cleanup", async () => {
  const { db, buffer } = fixture();
  db.prepare("UPDATE sessions SET status = 'stopping' WHERE id = 's'").run();
  await buffer.commit(event("late-start", { type: "turn_started" }));
  await buffer.commit(event("late-running", { type: "session_status", status: "running" }));
  await buffer.commit(
    event("late-question", {
      type: "user_input_request",
      requestId: "exact-question",
      prompt: "choose",
    }),
  );
  expect(getSession(db, "s")?.status).toBe("stopping");
  expect(pendingConversationQuestions(db, "s")).toHaveLength(1);
  await buffer.commit(
    event("confirmed-stop", {
      type: "session_status",
      status: "stopped",
      termination: { reason: "stop" },
    }),
  );
  expect(getSession(db, "s")?.status).toBe("stopped");
  expect(pendingConversationQuestions(db, "s")).toHaveLength(1);
});
