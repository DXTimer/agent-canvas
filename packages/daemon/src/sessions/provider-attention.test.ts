import { expect, test } from "bun:test";
import {
  CAPABILITIES_BY_TRANSPORT,
  type ProviderRuntime,
  type RuntimeEvent,
  type SessionRecord,
  type ProviderTransport,
} from "@agent-canvas/shared";
import { createProviderService } from "./provider-runtime/provider-service";
import { createSessionApprovalActions } from "./approval-actions";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createApprovalLifecycleService } from "./approval-lifecycle-service";
import { projectApprovalRequest } from "./approval-lifecycle-store";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { insertSession, getSession, insertRuntimeEvent, listRuntimeEvents } from "./store";
import { projectConversationEvent } from "./conversation-store";
import { limitRuntimeEvent } from "../system/payload-limits";

function setup(db?: Database, transport: ProviderTransport = "codex-app-server") {
  const session: SessionRecord = {
    id: "worker",
    hostId: "host",
    contextId: "context",
    runtimeAdapter: "codex-cli",
    status: "needs_attention",
    title: "Worker",
    prompt: "",
    createdAt: "2026-09-14",
    updatedAt: "2026-09-14",
  };
  let emit: (event: RuntimeEvent) => void = () => {};
  const delivered: unknown[] = [];
  let nativePending = true;
  const provider: ProviderRuntime = {
    instance: {
      id: "codex-cli",
      kind: "codex-cli",
      hostId: "host",
      label: "Codex",
      transport,
      config: {},
      enabled: true,
      createdAt: "2026-09-14",
      updatedAt: "2026-09-14",
    },
    capabilities: () => CAPABILITIES_BY_TRANSPORT[transport],
    startSession: () => ({
      sessionId: session.id,
      providerInstanceId: "codex-cli",
      status: "running",
    }),
    resumeSession: () => ({
      sessionId: session.id,
      providerInstanceId: "codex-cli",
      status: "running",
    }),
    sendTurn: () => {},
    interruptTurn: () => {},
    stopSession: () => {},
    respondToApproval: (binding, requestId, decision) => {
      if (!nativePending) return { status: "not_found" };
      delivered.push({ sessionId: binding.sessionId, requestId, decision });
      return { status: "accepted" };
    },
    respondToUserInput: (binding, requestId, text) => {
      delivered.push({ sessionId: binding.sessionId, requestId, text });
    },
    onEvent: (cb) => {
      emit = cb;
      return () => {};
    },
    hasPendingRequest: () => nativePending,
  };
  const service = createProviderService({ defaultProvider: provider });
  const ledger = db ?? new Database(":memory:");
  initializeDaemonDatabase(ledger);
  if (!getSession(ledger, session.id)) insertSession(ledger, session);
  service.onEvent((event) => {
    const bounded = limitRuntimeEvent(event);
    const sequence = insertRuntimeEvent(ledger, bounded);
    projectConversationEvent(ledger, bounded, sequence);
    projectApprovalRequest(ledger, bounded, sequence);
  });
  const approvalLifecycle = createApprovalLifecycleService({
    client: createLoopbackDbClient(ledger),
    now: () => "2026-09-18T00:00:00Z",
    respond: (record, request, occurrence) =>
      service.respondToApproval(
        record,
        request.requestId,
        request.decision,
        request.note,
        occurrence,
      ),
    publish: () => {},
    applyAttention: () => {},
  });
  const actions = createSessionApprovalActions({
    getSession: (id) => (id === session.id ? session : undefined),
    remoteHostForSession: async () => null,
    fetchSignedJson: async () => {
      throw new Error("No remote host");
    },
    assertLocalWritable: () => {},
    assertHostWritable: () => {},

    approvalLifecycle,
    respondToUserInputRuntime: (...args) => service.respondToUserInput(...args),
    listProviderRequestsRuntime: (s) => service.listPendingHumanRequests(s),
    listProviderResponsesRuntime: (s) =>
      db
        ? listRuntimeEvents(db, s.id).flatMap((event) =>
            event.type === "notice" && event.providerResponse ? [event.providerResponse] : [],
          )
        : [],
  });
  const request: RuntimeEvent = {
    sessionId: "worker",
    providerInstanceId: "codex-cli",
    providerKind: "codex-cli",
    timestamp: "2026-09-14",
    type: "approval_request",
    approvalId: "approval-1",
    bindingId: "binding-1",
    requestId: "rpc-1",
    tool: "agent-canvas/list_contexts",
    detail: { arguments: {} },
  };
  return {
    provider,
    actions,
    service,
    session,
    delivered,
    request,
    expire: () => {
      nativePending = false;
    },
    emit: (event: RuntimeEvent) => emit(event),
  };
}

test("a failed native input write retains the pending request and cannot record a submitted response", async () => {
  const { provider, actions, emit, request } = setup();
  emit({ ...request, type: "user_input_request", prompt: "Which channel?" });
  const target = (await actions.listProviderRequests("worker")).requests[0]!.target;
  provider.respondToUserInput = async () => {
    throw new Error("Native input pipe disconnected");
  };
  await expect(
    actions.respondToUserInput("worker", {
      requestId: "rpc-1",
      text: "Stable",
      expectedTarget: target,
    }),
  ).rejects.toThrow("Native input pipe disconnected");
  expect((await actions.listProviderRequests("worker")).requests).toHaveLength(1);
  expect((await actions.listProviderRequests("worker")).responses).toEqual([]);
});

test("an input acknowledgment arriving during delivery is retained in the saved receipt", async () => {
  const db = new Database(":memory:");
  const { provider, actions, emit, request } = setup(db);
  emit({ ...request, type: "user_input_request", prompt: "Which channel?" });
  const target = (await actions.listProviderRequests("worker")).requests[0]!.target;
  const gate = Promise.withResolvers<void>();
  provider.respondToUserInput = () => gate.promise;
  const submitted = actions.respondToUserInput("worker", {
    requestId: "rpc-1",
    text: "Stable",
    expectedTarget: target,
  });
  emit({ ...request, type: "notice", text: "Resolved", resolvedProviderRequestId: "rpc-1" });
  gate.resolve();
  await submitted;
  expect((await actions.listProviderRequests("worker")).responses).toMatchObject([
    { target, answer: "Stable", delivery: "acknowledged" },
  ]);
  db.close();
});

test("an input version arriving during delivery remains pending after the older response succeeds", async () => {
  const { provider, actions, emit, request } = setup();
  emit({ ...request, type: "user_input_request", prompt: "Original question" });
  const target = (await actions.listProviderRequests("worker")).requests[0]!.target;
  const gate = Promise.withResolvers<void>();
  provider.respondToUserInput = () => gate.promise;
  const submitted = actions.respondToUserInput("worker", {
    requestId: "rpc-1",
    text: "Original answer",
    expectedTarget: target,
  });
  emit({ ...request, type: "user_input_request", prompt: "Updated question" });
  const updated = (await actions.listProviderRequests("worker")).requests[0]!.target;
  gate.resolve();
  await submitted;
  expect((await actions.listProviderRequests("worker")).requests).toMatchObject([
    { target: updated, event: { prompt: "Updated question" } },
  ]);
});

test("a provider approval can be answered once, and a stale answer cannot reach the worker", async () => {
  const { actions, emit, request, delivered } = setup();
  emit(request);
  await actions.respondToApproval("worker", {
    approvalId: "approval-1",
    bindingId: "binding-1",
    actionId: "human-action",
    requestId: "rpc-1",
    decision: "deny",
  });
  await expect(
    actions.respondToApproval("worker", {
      approvalId: "approval-1",
      bindingId: "binding-1",
      actionId: "human-action",
      requestId: "rpc-1",
      decision: "allow",
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(delivered).toEqual([{ sessionId: "worker", requestId: "rpc-1", decision: "deny" }]);
});

test("request snapshots fence changed requests and preserve another pending worker question", async () => {
  const { actions, emit, request, delivered, session } = setup();
  emit(request);
  const snapshot = await actions.listProviderRequests("worker");
  const expectedTarget = snapshot.requests[0]!.target;
  expect(expectedTarget).toMatchObject({
    hostId: "host",
    sessionId: "worker",
    providerInstanceId: "codex-cli",
  });
  expect(snapshot.requests[0]!.event).toEqual(request);
  emit({ ...request, detail: { command: "different command" } });
  await expect(
    actions.respondToApproval("worker", {
      approvalId: "approval-1",
      bindingId: "binding-1",
      actionId: "human-action",
      requestId: "rpc-1",
      decision: "allow",
      expectedTarget,
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(delivered).toEqual([]);
  const current = await actions.listProviderRequests("worker");
  emit({
    ...request,
    type: "user_input_request",
    requestId: "question",
    prompt: "Choose JSON or text",
  });
  await actions.respondToApproval("worker", {
    approvalId: "approval-1",
    bindingId: "binding-1",
    actionId: "human-action",
    requestId: "rpc-1",
    decision: "deny",
    expectedTarget: current.requests[0]!.target,
  });
  expect(
    (await actions.listProviderRequests("worker")).requests.map((item) => item.event.requestId),
  ).toEqual(["question"]);
  expect(session.status).toBe("needs_attention");
});

test("disconnected and expired provider requests cannot be revived by an old snapshot", async () => {
  const { actions, emit, request, delivered } = setup();
  for (const terminal of [
    { ...request, type: "session_status" as const, status: "stopped" as const },
    { ...request, type: "error" as const, fatal: true, message: "Disconnected" },
  ]) {
    emit(request);
    const expectedTarget = (await actions.listProviderRequests("worker")).requests[0]!.target;
    emit(terminal);
    expect((await actions.listProviderRequests("worker")).requests).toEqual([]);
    await expect(
      actions.respondToApproval("worker", {
        approvalId: "approval-1",
        bindingId: "binding-1",
        actionId: "human-action",
        requestId: "rpc-1",
        decision: "allow",
        expectedTarget,
      }),
    ).rejects.toMatchObject({ status: 409 });
  }
  expect(delivered).toEqual([]);
});

test("interruption retains a native request until its authoritative response", async () => {
  const { actions, emit, request, delivered } = setup();
  emit(request);
  const expectedTarget = (await actions.listProviderRequests("worker")).requests[0]!.target;
  emit({ ...request, type: "turn_finished", stopReason: "interrupted" });
  expect((await actions.listProviderRequests("worker")).requests).toHaveLength(1);
  await actions.respondToApproval("worker", {
    approvalId: request.approvalId,
    bindingId: request.bindingId,
    actionId: "human-action",
    requestId: request.requestId,
    decision: "allow",
    expectedTarget,
  });
  expect(delivered).toHaveLength(1);
});

test("stopping a worker invalidates its request before the provider exits", async () => {
  const { actions, service, session, emit, request } = setup();
  emit(request);
  void service.stop(session);
  expect((await actions.listProviderRequests("worker")).requests).toEqual([]);
});

test("a child completion or fatal child error cannot remove a pending root input request", async () => {
  const { actions, emit, request, delivered } = setup();
  emit({
    ...request,
    type: "user_input_request",
    requestId: "root-question",
    prompt: "Which marker?",
    threadId: "root",
    turnId: "root-turn",
  });
  const expectedTarget = (await actions.listProviderRequests("worker")).requests[0]!.target;
  emit({
    ...request,
    type: "turn_finished",
    stopReason: "completed",
    threadId: "child",
    parentThreadId: "root",
    turnId: "child-turn",
  });
  emit({
    ...request,
    type: "error",
    fatal: true,
    message: "Child failed",
    threadId: "child",
    parentThreadId: "root",
    turnId: "child-turn",
  });
  expect(
    (await actions.listProviderRequests("worker")).requests.map((entry) => entry.event.requestId),
  ).toEqual(["root-question"]);
  await actions.respondToUserInput("worker", {
    requestId: "root-question",
    text: "Cobalt",
    expectedTarget,
  });
  expect(delivered).toEqual([{ sessionId: "worker", requestId: "root-question", text: "Cobalt" }]);
});

test("turn completion preserves exact root and child requests until their response lifecycle", async () => {
  const { actions, emit, request } = setup();
  emit({
    ...request,
    requestId: "root-approval",
    approvalId: "root-approval-occurrence",
    threadId: "root",
    turnId: "root-turn",
  });
  emit({
    ...request,
    requestId: "child-approval",
    approvalId: "child-approval-occurrence",
    threadId: "child",
    parentThreadId: "root",
    turnId: "child-turn",
  });
  emit({
    ...request,
    type: "user_input_request",
    requestId: "async-question",
    prompt: "Optional marker?",
    responseMode: "message",
    threadId: "root",
    turnId: "root-turn",
  });
  emit({
    ...request,
    type: "turn_finished",
    stopReason: "completed",
    threadId: "child",
    parentThreadId: "root",
    turnId: "previous-child-turn",
  });
  expect((await actions.listProviderRequests("worker")).requests).toHaveLength(3);
  emit({
    ...request,
    type: "turn_finished",
    stopReason: "completed",
    threadId: "root",
    turnId: "root-turn",
  });
  expect(
    (await actions.listProviderRequests("worker")).requests.map((entry) => entry.event.requestId),
  ).toEqual(["root-approval", "child-approval", "async-question"]);
  emit({
    ...request,
    type: "turn_finished",
    stopReason: "completed",
    threadId: "child",
    parentThreadId: "root",
    turnId: "child-turn",
  });
  expect(
    (await actions.listProviderRequests("worker")).requests.map((entry) => entry.event.requestId),
  ).toEqual(["root-approval", "child-approval", "async-question"]);
  emit({ ...request, type: "session_status", status: "stopped" });
  expect((await actions.listProviderRequests("worker")).requests).toEqual([]);
});

test("child completion preserves a submitted root response until native acknowledgment", async () => {
  const db = new Database(":memory:");
  const { actions, emit, request } = setup(db);
  try {
    emit({
      ...request,
      type: "user_input_request",
      prompt: "Which marker?",
      threadId: "root",
      turnId: "root-turn",
    });
    const expectedTarget = (await actions.listProviderRequests("worker")).requests[0]!.target;
    await actions.respondToUserInput("worker", {
      requestId: request.requestId,
      text: "Cobalt",
      expectedTarget,
    });
    emit({
      ...request,
      type: "turn_finished",
      stopReason: "completed",
      threadId: "child",
      parentThreadId: "root",
      turnId: "child-turn",
    });
    emit({
      ...request,
      type: "notice",
      text: "Resolved",
      resolvedProviderRequestId: request.requestId,
    });
    expect((await actions.listProviderRequests("worker")).responses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ requestId: request.requestId, delivery: "acknowledged" }),
      ]),
    );
  } finally {
    db.close();
  }
});

test("inspecting a pending provider request does not bind or adopt existing work", async () => {
  const { actions, service, emit, request } = setup();
  emit(request);
  expect((await actions.listProviderRequests("worker")).requests).toHaveLength(1);
  expect(service.getBinding("worker")).toBeUndefined();
});

test("the response history survives a daemon restart without reviving an approval", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    const { actions, emit, request } = setup(db);
    emit(request);
    const target = (await actions.listProviderRequests("worker")).requests[0]!.target;
    await actions.respondToApproval("worker", {
      approvalId: "approval-1",
      bindingId: "binding-1",
      actionId: "human-action",
      requestId: "rpc-1",
      decision: "deny",
      expectedTarget: target,
    });
    const restarted = setup(db);
    const history = await restarted.actions.listProviderRequests("worker");
    expect(history.requests).toEqual([]);
    expect(history.responses).toMatchObject([
      { target, requestId: "rpc-1", answer: "deny", delivery: "submitted" },
    ]);
  } finally {
    db.close();
  }
});

test("saved approval history retains request scope after restart", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    const { actions, emit, request } = setup(db, "claude-sdk");
    emit({
      ...request,
      detail: {
        options: [
          { optionId: "always", kind: "allow_always", name: "Always allow" },
          { optionId: "no", kind: "reject_once", name: "Reject once" },
        ],
      },
    });
    await actions.respondToApproval("worker", {
      approvalId: "approval-1",
      bindingId: "binding-1",
      actionId: "human-action",
      requestId: "rpc-1",
      decision: "allow",
    });
    const restarted = setup(db, "claude-sdk");
    expect((await restarted.actions.listProviderRequests("worker")).responses).toMatchObject([
      {
        answer: "allow",
        approval: { decision: "allow", scope: "request" },
      },
    ]);
  } finally {
    db.close();
  }
});

test("a replaced provider connection cannot accept a request from before resume", async () => {
  const { actions, service, session, emit, request, delivered } = setup();
  emit(request);
  const expectedTarget = (await actions.listProviderRequests("worker")).requests[0]!.target;
  await service.resume(session, {
    id: "context",
    hostId: "host",
    path: "/tmp",
    type: "arbitrary_directory",
    label: "test",
    createdAt: "2026-09-14",
    lastUsedAt: "2026-09-14",
  });
  await expect(
    actions.respondToApproval("worker", {
      approvalId: "approval-1",
      bindingId: "binding-1",
      actionId: "human-action",
      requestId: "rpc-1",
      decision: "allow",
      expectedTarget,
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(delivered).toEqual([]);
});

test("host and worker identities cannot be replaced in a provider-input answer", async () => {
  const { actions, emit, request, delivered } = setup();
  emit({ ...request, type: "user_input_request", prompt: "Choose JSON or plain text" });
  const expectedTarget = (await actions.listProviderRequests("worker")).requests[0]!.target;
  for (const wrong of [
    { hostId: "other-host" },
    { sessionId: "other-worker" },
    { providerInstanceId: "other-provider" },
  ]) {
    await expect(
      actions.respondToUserInput("worker", {
        requestId: "rpc-1",
        text: "JSON",
        expectedTarget: { ...expectedTarget, ...wrong },
      }),
    ).rejects.toMatchObject({ status: 409 });
  }
  await actions.respondToUserInput("worker", { requestId: "rpc-1", text: "JSON", expectedTarget });
  expect(delivered).toEqual([{ sessionId: "worker", requestId: "rpc-1", text: "JSON" }]);
});

test("a request that expired inside the provider cannot be answered from a saved event", async () => {
  const { actions, emit, request, expire, delivered } = setup();
  emit(request);
  const expectedTarget = (await actions.listProviderRequests("worker")).requests[0]!.target;
  expire();
  expect((await actions.listProviderRequests("worker")).requests).toEqual([]);
  await expect(
    actions.respondToApproval("worker", {
      approvalId: "approval-1",
      bindingId: "binding-1",
      actionId: "human-action",
      requestId: "rpc-1",
      decision: "allow",
      expectedTarget,
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(delivered).toEqual([]);
});

test("a provider acknowledgment is recorded separately from submitting the human response", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    const { actions, emit, request } = setup(db);
    emit(request);
    await actions.respondToApproval("worker", {
      approvalId: "approval-1",
      bindingId: "binding-1",
      actionId: "human-action",
      requestId: "rpc-1",
      decision: "allow",
    });
    expect((await actions.listProviderRequests("worker")).responses.at(-1)?.delivery).toBe(
      "submitted",
    );
    emit({
      ...request,
      type: "notice",
      text: "Provider resolved request",
      resolvedProviderRequestId: "rpc-1",
    });
    expect((await actions.listProviderRequests("worker")).responses.at(-1)?.delivery).toBe(
      "acknowledged",
    );
  } finally {
    db.close();
  }
});

test("an acknowledgment from another provider cannot remove the current worker request", async () => {
  const { actions, emit, request } = setup();
  emit(request);
  const before = await actions.listProviderRequests("worker");
  emit({
    ...request,
    providerInstanceId: "replaced-provider",
    type: "notice",
    text: "Resolved",
    resolvedProviderRequestId: "rpc-1",
  });
  expect((await actions.listProviderRequests("worker")).requests).toEqual(before.requests);
});

test("a new connection cannot acknowledge a response submitted on the old connection", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    const { actions, service, session, emit, request } = setup(db);
    emit(request);
    await actions.respondToApproval("worker", {
      approvalId: "approval-1",
      bindingId: "binding-1",
      actionId: "human-action",
      requestId: "rpc-1",
      decision: "allow",
    });
    await service.resume(session, {
      id: "context",
      hostId: "host",
      path: "/tmp",
      type: "arbitrary_directory",
      label: "test",
      createdAt: "2026-09-14",
      lastUsedAt: "2026-09-14",
    });
    emit(request);
    emit({
      ...request,
      type: "notice",
      text: "Resolved new request elsewhere",
      resolvedProviderRequestId: "rpc-1",
    });
    expect((await actions.listProviderRequests("worker")).responses).toHaveLength(1);
    expect((await actions.listProviderRequests("worker")).responses[0]?.delivery).toBe("submitted");
  } finally {
    db.close();
  }
});
