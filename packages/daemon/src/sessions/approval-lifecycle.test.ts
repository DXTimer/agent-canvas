import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ApprovalAdapterResult,
  RespondToApprovalRequest,
  RuntimeEvent,
  SessionRecord,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createLoopbackDbClient, type DbClient } from "../db/worker/db-client";
import { createPersistentRuntimeEventBuffer } from "./runtime-event-persistence";
import { createApprovalLifecycleService } from "./approval-lifecycle-service";
import { getApproval, listApprovals } from "./approval-lifecycle-store";
import { insertSession } from "./store";
import { listAttention, persistAttention, resolveSessionAttentionItems } from "../attention/store";
import { applyRuntimeEventSessionState } from "./provider-runtime/runtime-event-session-state";

const at = "2026-09-12T00:00:00.000Z";

for (const type of ["turn_started", "turn_finished", "session_status"] as const) {
  test(`production ${type} state operation resolves generic attention but preserves exact approvals`, async () => {
    const f = fixture();
    try {
      await f.buffer.append(requestEvent("a"));
      await f.buffer.append(requestEvent("b"));
      persistAttention(f.db, {
        id: "ordinary",
        hostId: session.hostId,
        sessionId: session.id,
        type: "approval_needed",
        title: "Legacy attention",
        severity: "normal",
        state: "open",
        createdAt: at,
      });
      const event: RuntimeEvent =
        type === "turn_started"
          ? { ...requestEvent("unused"), type, turnId: "turn" }
          : type === "turn_finished"
            ? { ...requestEvent("unused"), type, stopReason: "end_turn" }
            : { ...requestEvent("unused"), type, status: "stopped" };
      const resolved: string[] = [];
      await applyRuntimeEventSessionState(event, {
        applySessionState: async (input) => {
          const result = await f.client.call("update_session_state", { ...input, updatedAt: at });
          resolved.push(...result.resolvedAttention.map((item) => item.id));
        },
      });
      expect(resolved).toEqual(["ordinary"]);
      expect(listApprovals(f.db, session.id).map((approval) => approval.state)).toEqual([
        "pending",
        "pending",
      ]);
      const attention = listAttention(f.db, session.id);
      expect(
        attention.filter((item) => item.id.startsWith("approval:")).map((item) => item.state),
      ).toEqual(["open", "open"]);
      expect(attention.find((item) => item.id === "ordinary")?.state).toBe("resolved");
    } finally {
      f.db.close();
    }
  });
}
const session: SessionRecord = {
  id: "s1",
  hostId: "local",
  contextId: "ctx",
  runtimeAdapter: "codex-cli",
  title: "Approval test",
  prompt: "",
  status: "needs_attention",
  createdAt: at,
  updatedAt: at,
};
const requestEvent = (id: string, sessionId = session.id): RuntimeEvent => ({
  type: "approval_request",
  sessionId,
  providerInstanceId: "codex",
  providerKind: "codex-cli",
  timestamp: at,
  requestId: `native-${id}`,
  approvalId: id,
  bindingId: "binding-one",
  tool: `tool-${id}`,
});
const action = (id: string, actionId = `action-${id}`): RespondToApprovalRequest => ({
  approvalId: id,
  bindingId: "binding-one",
  requestId: `native-${id}`,
  actionId,
  decision: "allow",
});
function fixture(
  respond: () => ApprovalAdapterResult | Promise<ApprovalAdapterResult> = () => ({
    status: "accepted",
  }),
) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  insertSession(db, session);
  const client = createLoopbackDbClient(db);
  const buffer = createPersistentRuntimeEventBuffer(db, client, 3);
  const calls: RespondToApprovalRequest[] = [];
  const emitted: { event: RuntimeEvent; sequence: number }[] = [];
  const attention: string[] = [];
  const build = (storage: DbClient = client) =>
    createApprovalLifecycleService({
      client: storage,
      now: () => at,
      respond: (_session, request) => {
        calls.push(request);
        return respond();
      },
      publish: (event, sequence) => {
        emitted.push({ event, sequence });
        buffer.adopt(event, sequence);
      },
      applyAttention: (approval) => {
        attention.push(approval.approvalId);
      },
    });
  return { db, client, buffer, calls, emitted, attention, build };
}

test("approval projection survives token pruning, restart, migration rerun and exact action replay", async () => {
  const f = fixture();
  try {
    await f.buffer.append(requestEvent("a"));
    await f.buffer.append(requestEvent("b"));
    for (let i = 0; i < 8; i++)
      await f.buffer.append({
        type: "message_chunk",
        sessionId: session.id,
        providerInstanceId: "codex",
        providerKind: "codex-cli",
        timestamp: at,
        role: "assistant",
        text: `${i}`,
      });
    const replay = await createPersistentRuntimeEventBuffer(f.db, f.client, 3).replay(session.id);
    expect(replay.events.every((entry) => entry.event.type === "message_chunk")).toBe(true);
    expect(replay.approvals?.map((record) => record.approvalId)).toEqual(["a", "b"]);
    expect(replay.approvals?.every((record) => record.sequence <= replay.lastSequence)).toBe(true);
    const result = await f.build()(session, action("a"));
    expect(result.state).toBe("resolved");
    expect(getApproval(f.db, "b")?.state).toBe("pending");
    expect(f.attention).toEqual(["a", "a"]);
    expect(f.emitted.map((entry) => entry.event.type)).toEqual([
      "approval_updated",
      "approval_resolved",
    ]);
    initializeDaemonDatabase(f.db);
    const again = await f.build()(session, action("a"));
    expect(again).toEqual(result);
    expect(f.calls).toHaveLength(1);
    await expect(f.build()(session, { ...action("a"), decision: "deny" })).rejects.toThrow(
      "conflict",
    );
    await expect(f.build()(session, action("a", "different-action"))).rejects.toThrow("conflict");
    expect(f.calls).toHaveLength(1);
    const restarted = await createPersistentRuntimeEventBuffer(f.db, f.client, 3).replay(
      session.id,
    );
    expect(restarted.approvals?.find((record) => record.approvalId === "a")).toEqual(result);
    expect(restarted.approvals?.find((record) => record.approvalId === "b")?.state).toBe("pending");
  } finally {
    f.db.close();
  }
});

test("file-backed restart retains receipts and exact attention atomically without the post-commit callback", async () => {
  const directory = mkdtempSync(join(tmpdir(), "approval-restart-"));
  const path = join(directory, "state.sqlite");
  let db = new Database(path);
  try {
    initializeDaemonDatabase(db);
    insertSession(db, session);
    let client = createLoopbackDbClient(db);
    const buffer = createPersistentRuntimeEventBuffer(db, client, 3);
    await buffer.append(requestEvent("a"));
    await buffer.append(requestEvent("b"));
    const begun = await client.call("begin_approval_action", {
      sessionId: session.id,
      request: action("a"),
      at,
    });
    expect(begun.status).toBe("dispatch");
    await client.call("finish_approval_action", {
      approvalId: "a",
      actionId: "action-a",
      status: "accepted",
      at,
    });
    // No service callback: model a process death immediately after commit.
    db.close();
    db = new Database(path);
    initializeDaemonDatabase(db);
    client = createLoopbackDbClient(db);
    const replay = await createPersistentRuntimeEventBuffer(db, client, 3).replay(session.id);
    expect(replay.approvals?.map((record) => record.state)).toEqual(["resolved", "pending"]);
    const attention = listAttention(db, session.id);
    expect(attention.find((item) => item.id === "approval:a")?.state).toBe("resolved");
    expect(attention.find((item) => item.id === "approval:b")?.state).toBe("open");
    expect(resolveSessionAttentionItems(db, session.id, at)).toEqual([]);
    let dispatches = 0;
    const service = createApprovalLifecycleService({
      client,
      now: () => at,
      respond: () => {
        dispatches++;
        return { status: "accepted" };
      },
      publish: () => {},
      applyAttention: () => {},
    });
    expect((await service(session, action("a"))).state).toBe("resolved");
    expect(dispatches).toBe(0);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("wrong session, binding, request and missing identity never dispatch or clear siblings", async () => {
  const f = fixture();
  try {
    await f.buffer.append(requestEvent("a"));
    await f.buffer.append(requestEvent("b"));
    for (const request of [
      { ...action("a"), bindingId: "old-binding" },
      { ...action("a"), requestId: "stale" },
      { ...action("a"), approvalId: "unknown" },
      { requestId: "native-a", decision: "allow" as const },
    ])
      await expect(f.build()(session, request)).rejects.toThrow("refused");
    await expect(f.build()({ ...session, id: "s2" }, action("a"))).rejects.toThrow("not_found");
    expect(f.calls).toHaveLength(0);
    expect(listApprovals(f.db, session.id).map((record) => record.state)).toEqual([
      "pending",
      "pending",
    ]);
  } finally {
    f.db.close();
  }
});

test("concurrent duplicate dispatch is fenced and adapter not-found only marks that occurrence unavailable", async () => {
  let release!: (result: ApprovalAdapterResult) => void;
  const f = fixture(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  try {
    await f.buffer.append(requestEvent("a"));
    await f.buffer.append(requestEvent("b"));
    const first = f.build()(session, action("a"));
    await Promise.resolve();
    await expect(f.build()(session, action("a"))).rejects.toThrow("delivery_unknown");
    expect(f.calls).toHaveLength(1);
    release({ status: "not_found" });
    await expect(first).rejects.toThrow("not_found");
    expect(getApproval(f.db, "a")?.state).toBe("unavailable");
    expect(getApproval(f.db, "b")?.state).toBe("pending");
    expect(f.emitted.some((entry) => entry.event.type === "approval_resolved")).toBe(false);
  } finally {
    f.db.close();
  }
});

test("failure before intent does not dispatch; ambiguous write and completion persistence failure remain unknown across restart", async () => {
  for (const failure of ["begin", "adapter", "finish"] as const) {
    const f = fixture(() => {
      if (failure === "adapter") throw new Error("Transport disconnected after write");
      return { status: "accepted" };
    });
    try {
      await f.buffer.append(requestEvent("a"));
      const failingClient: DbClient = {
        ...f.client,
        call: (op, payload, actor) => {
          if (op === `${failure}_approval_action`)
            return Promise.reject(new Error("Injected database failure"));
          return f.client.call(op, payload, actor);
        },
      };
      await expect(f.build(failingClient)(session, action("a"))).rejects.toThrow();
      const restarted = await createPersistentRuntimeEventBuffer(f.db, f.client, 3).replay(
        session.id,
      );
      expect(restarted.approvals?.[0].state).toBe(
        failure === "begin" ? "pending" : "delivery_unknown",
      );
      expect(f.calls).toHaveLength(failure === "begin" ? 0 : 1);
      if (failure !== "begin") {
        await expect(f.build()(session, action("a"))).rejects.toThrow("delivery_unknown");
        expect(f.calls).toHaveLength(1);
      }
      expect(f.emitted.some((entry) => entry.event.type === "approval_resolved")).toBe(false);
    } finally {
      f.db.close();
    }
  }
});

test("native approval choices are bound to the advertised decision and durable action receipt", async () => {
  const f = fixture();
  try {
    const original = requestEvent("scoped") as Extract<RuntimeEvent, { type: "approval_request" }>;
    await f.buffer.append({
      ...original,
      choices: [
        { id: "session", label: "Allow for session", decision: "allow", scope: "session" },
        { id: "cancel", label: "Cancel", decision: "deny", scope: "once" },
      ],
    });
    await expect(f.build()(session, { ...action("scoped"), choiceId: "always" })).rejects.toThrow(
      "conflict",
    );
    await expect(f.build()(session, { ...action("scoped"), choiceId: "cancel" })).rejects.toThrow(
      "conflict",
    );
    expect(f.calls).toHaveLength(0);
    const request = { ...action("scoped"), choiceId: "session" };
    const receipt = await f.build()(session, request);
    expect(receipt.choiceId).toBe("session");
    await f.build()(session, request);
    expect(f.calls).toHaveLength(1);
    await expect(f.build()(session, { ...request, choiceId: undefined })).rejects.toThrow(
      "conflict",
    );
  } finally {
    f.db.close();
  }
});
