import { strict as assert } from "node:assert";
import test from "node:test";
import type {
  ApprovalLifecycleRecord,
  RuntimeEvent,
  SessionRecord,
  SessionRelocationOperation,
  SnapshotResponse,
  WorkspaceCleanupOperation,
} from "@agent-canvas/shared";
import { buildSelectedSessionDetailModel } from "./selected-session-detail-model";
import type { Session, State, Status } from "./types";

// These tests assert the timeline view-model that SessionRichView actually
// consumes (`sel.timeline`), i.e. the wiring from a fleet snapshot's
// runtimeEvents[sessionId] buffer through buildSelectedSessionDetailModel and
// deriveSessionTimeline. Derivation-rule coverage lives in
// data/session-timeline-model.test.ts; this file covers the threading.

const SESSION_ID = "session-1";

const base = {
  sessionId: SESSION_ID,
  providerInstanceId: "claude-code",
  providerKind: "claude-code" as const,
  timestamp: "2026-07-05T00:00:00.000Z",
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type RuntimeEventVariant = DistributiveOmit<RuntimeEvent, keyof typeof base>;
const evt = (event: RuntimeEventVariant): RuntimeEvent => ({ ...base, ...event }) as RuntimeEvent;

const statusMeta: Record<Status, { glyph: string; color: string; short: string }> = {
  input: { glyph: "◐", color: "#e3a008", short: "INPUT" },
  review: { glyph: "◍", color: "#3fb950", short: "REVIEW" },
  progress: { glyph: "◒", color: "#4493f8", short: "RUN" },
  idle: { glyph: "◦", color: "#7aa7e0", short: "IDLE" },
  stopped: { glyph: "■", color: "#8b8b95", short: "STOPPED" },
  done: { glyph: "✓", color: "#3fb950", short: "DONE" },
  down: { glyph: "◌", color: "#f85149", short: "DOWN" },
  unknown: { glyph: "○", color: "#8b8b95", short: "?" },
};

const session: Session = {
  id: SESSION_ID,
  hostId: "host-1",
  contextId: "ctx-1",
  name: "Rich session",
  desc: "",
  status: "progress" as Status,
  host: "host-1",
  project: "proj",
  branch: "main",
  tool: "claude",
  time: "now",
  forked: false,
  lines: [],
};

function buildModel(
  runtimeEvents: Record<string, RuntimeEvent[]>,
  resolvedRequestIds: Record<string, string[]> = {},
  selectedSession: Session = session,
  selectedRecord?: SessionRecord,
  sendFollowUp: (sessionId: string, text: string) => Promise<unknown> = async () => undefined,
  approvalLifecycles: Record<string, ApprovalLifecycleRecord[]> = {},
  stopSelectedSession: (sessionId: string) => Promise<unknown> = async () => undefined,
) {
  const noop = () => {};
  return buildSelectedSessionDetailModel({
    sessionsForSelectedHost: [selectedSession],
    selectedId: SESSION_ID,
    sessionRecords: selectedRecord ? [selectedRecord] : [],
    contexts: [] as SnapshotResponse["contexts"],
    runtimeEvents,
    approvalLifecycles,
    resolvedRequestIds,
    storeLoaded: true,
    state: { reviewSessionId: null } as unknown as State,
    statusMeta,
    glyphStyleFor: () => "",
    markReviewReviewed: noop,
    sendFollowUp,
    renameSession: async () => undefined,
    respondToApproval: async () => undefined,
    respondToUserInput: noop,
    revealSessionWorktree: noop,
    restartSession: noop,
    openForkDialog: noop,
    stopSelectedSession,
    cleanupWorkspaceContext: noop,
  });
}

test("sel preserves the follow-up promise, session identity and rejection", async () => {
  const result = Promise.resolve({ sent: true });
  const calls: string[][] = [];
  const model = buildModel({}, {}, session, undefined, (id, text) => {
    calls.push([id, text]);
    return result;
  });
  assert.equal(model.sendFollowUp("Follow up"), result);
  assert.deepEqual(calls, [[SESSION_ID, "Follow up"]]);
  const failure = new Error("Send failed");
  const failed = buildModel({}, {}, session, undefined, async () => {
    throw failure;
  });
  await assert.rejects(failed.sendFollowUp("Retry later"), (error) => error === failure);
});

test("sel awaits full Stop settlement and propagates its failure without losing session identity", async () => {
  let resolveStop!: (value: unknown) => void;
  const stopped = new Promise((resolve) => {
    resolveStop = resolve;
  });
  const calls: string[] = [];
  const model = buildModel(
    {},
    {},
    session,
    undefined,
    async () => undefined,
    {},
    (id) => {
      calls.push(id);
      return stopped;
    },
  );
  assert.equal(model.onStop(), stopped);
  assert.deepEqual(calls, [SESSION_ID]);
  let settled = false;
  void stopped.then(() => {
    settled = true;
  });
  await Promise.resolve();
  assert.equal(settled, false);
  resolveStop({ stopped: true });
  await stopped;
  assert.equal(settled, true);

  const failure = new Error("Conversation persistence unavailable");
  const failed = buildModel(
    {},
    {},
    session,
    undefined,
    async () => undefined,
    {},
    async () => {
      throw failure;
    },
  );
  await assert.rejects(failed.onStop(), (error) => error === failure);
});

test("resume is enabled only for a recoverable detached session", () => {
  const detached = buildModel(
    {},
    {},
    {
      ...session,
      runtimeAttachment: {
        state: "detached",
        backend: "rmux",
        recoverable: true,
        reason: "daemon restarted",
      },
    },
  );
  assert.equal(detached.restartDisabled, false);
  assert.match(detached.restartTitle, /Resume this session in place/);

  const attached = buildModel(
    {},
    {},
    {
      ...session,
      runtimeAttachment: { state: "attached", backend: "rmux-control", recoverable: true },
    },
  );
  assert.equal(attached.restartDisabled, true);
  assert.match(attached.restartTitle, /Only recoverable detached sessions/);
});

test("shows the daemon-confirmed effective runtime policy and native mapping", () => {
  const selectedRecord: SessionRecord = {
    id: SESSION_ID,
    hostId: "host-1",
    contextId: "ctx-1",
    runtimeAdapter: "claude-code",
    transport: "claude-pty",
    status: "running",
    title: "Rich session",
    prompt: "Work",
    launchOptions: { runtimeMode: "full-access", bypassPermissions: true },
    createdAt: "2026-08-06T00:00:00.000Z",
    updatedAt: "2026-08-06T00:00:00.000Z",
  };
  const model = buildModel({}, {}, session, selectedRecord);

  assert.equal(model.runtimePolicyLabel, "confirmed: Full access");
  assert.match(model.runtimePolicyTitle, /--dangerously-skip-permissions/);
  assert.equal(model.runtimePolicyTone, "danger");
});

test("an incompatible detached runtime offers stop but never resume", () => {
  const incompatible = buildModel(
    {},
    {},
    {
      ...session,
      runtimeAttachment: {
        state: "detached",
        backend: "rmux",
        recoverable: false,
        reason: "protocol version mismatch",
      },
    },
    {
      id: SESSION_ID,
      hostId: "host-1",
      contextId: "ctx-1",
      runtimeAdapter: "claude-code",
      status: "needs_attention",
      title: "Rich session",
      prompt: "work",
      createdAt: base.timestamp,
      updatedAt: base.timestamp,
    },
  );

  assert.equal(incompatible.restartDisabled, true);
  assert.equal(incompatible.stopDisabled, false);
});

test("an active relocation fences every session-changing surface", () => {
  const noop = () => {};
  const selectedRecord: SessionRecord = {
    id: SESSION_ID,
    hostId: "host-1",
    placement: { ownerHostId: "host-1", epoch: 1 },
    contextId: "ctx-1",
    runtimeAdapter: "claude-code",
    transport: "claude-pty",
    adapterSessionId: "native-1",
    status: "running",
    title: "Rich session",
    prompt: "Work",
    runtimeAttachment: { state: "attached", backend: "rmux-control", recoverable: true },
    createdAt: base.timestamp,
    updatedAt: base.timestamp,
  };
  const relocation: SessionRelocationOperation = {
    id: "relocation-1",
    idempotencyKey: "key-1",
    sessionId: SESSION_ID,
    sourceHostId: "host-1",
    targetHostId: "host-2",
    basePlacementEpoch: 1,
    targetPlacementEpoch: 2,
    phase: "transferring",
    message: "Transferring workspace.",
    attempt: 0,
    createdAt: base.timestamp,
    updatedAt: base.timestamp,
  };
  const model = buildSelectedSessionDetailModel({
    sessionsForSelectedHost: [
      {
        ...session,
        runtimeAttachment: selectedRecord.runtimeAttachment,
        adapterSessionId: "native-1",
      },
    ],
    selectedId: SESSION_ID,
    sessionRecords: [selectedRecord],
    contexts: [],
    hosts: [
      {
        id: "host-1",
        name: "MacBook",
        address: "source.local",
        daemonVersion: "1",
        capabilities: [],
        lastSeen: base.timestamp,
        status: "online",
      },
      {
        id: "host-2",
        name: "Mac Mini",
        address: "target.local",
        daemonVersion: "1",
        capabilities: [],
        lastSeen: base.timestamp,
        status: "online",
      },
    ],
    sessionRelocations: [relocation],
    runtimeEvents: {},
    resolvedRequestIds: {},
    storeLoaded: true,
    state: { reviewSessionId: null } as unknown as State,
    statusMeta,
    glyphStyleFor: () => "",
    markReviewReviewed: noop,
    sendFollowUp: async () => undefined,
    renameSession: async () => undefined,
    respondToApproval: async () => undefined,
    respondToUserInput: noop,
    revealSessionWorktree: noop,
    restartSession: noop,
    openForkDialog: noop,
    stopSelectedSession: async () => undefined,
    cleanupWorkspaceContext: noop,
  });

  assert.equal(model.mutationsDisabled, true);
  assert.equal(model.live, false);
  assert.equal(model.stopDisabled, true);
  assert.equal(model.restartDisabled, true);
  assert.equal(model.forkDisabled, true);
  assert.equal(model.openWorktreeDisabled, true);
  assert.equal(model.canMarkDone, false);
  assert.match(model.mutationsDisabledReason, /MacBook.*→.*Mac Mini/);
});

test("sel.timeline folds a representative runtimeEvents sequence for the selected session", () => {
  const events: RuntimeEvent[] = [
    evt({ type: "turn_started", turnId: "t1" }),
    evt({ type: "message_chunk", role: "user", text: "add a test" }),
    evt({ type: "message_chunk", role: "assistant", text: "On " }),
    evt({ type: "message_chunk", role: "assistant", text: "it." }),
    evt({
      type: "tool_call",
      toolCallId: "tc-1",
      name: "bash",
      status: "pending",
      input: { cmd: "ls" },
    }),
    evt({
      type: "tool_call",
      toolCallId: "tc-1",
      name: "bash",
      status: "completed",
      output: { stdout: "ok" },
    }),
    evt({ type: "file_changed", path: "src/a.ts", changeKind: "modified" }),
    evt({ type: "plan", entries: [{ text: "write test", status: "in_progress" }] }),
    evt({
      type: "usage",
      usage: {
        id: "u1",
        sessionId: SESSION_ID,
        source: "claude-code-result",
        scope: "turn",
        inputTokens: 100,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 40,
        reasoningOutputTokens: 0,
        totalTokens: 140,
        timestamp: base.timestamp,
      },
    }),
  ];

  const model = buildModel({ [SESSION_ID]: events });
  const timeline = model.timeline;

  // consecutive same-role assistant chunks merged into one entry, split by role
  assert.deepEqual(
    timeline.entries.map((e) => e.kind),
    ["message", "message", "tool_call", "file_changed"],
  );
  assert.deepEqual(timeline.entries[0], { kind: "message", role: "user", text: "add a test" });
  assert.deepEqual(timeline.entries[1], { kind: "message", role: "assistant", text: "On it." });

  const tool = timeline.entries[2];
  assert.equal(tool.kind, "tool_call");
  if (tool.kind !== "tool_call") throw new Error("expected tool_call");
  assert.equal(tool.status, "completed");
  assert.deepEqual(tool.input, { cmd: "ls" });
  assert.deepEqual(tool.output, { stdout: "ok" });

  assert.deepEqual(timeline.entries[3], {
    kind: "file_changed",
    path: "src/a.ts",
    changeKind: "modified",
  });

  assert.deepEqual(timeline.plan, {
    schema: "legacy.plan",
    title: "Plan",
    entries: [{ text: "write test", status: "in_progress" }],
  });
  assert.equal(timeline.usage?.totalTokens, 140);
  assert.equal(timeline.activeTurn, true);
});

test("sel.timeline leaves legacy approvals read-only while surfacing user inputs", () => {
  const model = buildModel({
    [SESSION_ID]: [
      evt({ type: "turn_started", turnId: "t1" }),
      evt({ type: "approval_request", requestId: "ar-1", tool: "apply_patch" }),
      evt({ type: "user_input_request", requestId: "ui-1", prompt: "Which branch?" }),
    ],
  });
  assert.equal(model.timeline.pendingApprovals.length, 0);
  assert.equal(model.timeline.unverifiedApprovals?.[0].requestId, "ar-1");
  assert.equal(model.timeline.pendingUserInputs.length, 1);
  assert.equal(model.timeline.pendingUserInputs[0].requestId, "ui-1");
});

test("durable approvals ignore optimistic resolution while user input retains its overlay", () => {
  const runtimeEvents = {
    [SESSION_ID]: [
      evt({ type: "turn_started", turnId: "t1" }),
      evt({ type: "approval_request", requestId: "ar-1", tool: "apply_patch" }),
      evt({ type: "user_input_request", requestId: "ui-1", prompt: "Which branch?" }),
    ],
  };
  const approval: ApprovalLifecycleRecord = {
    ...base,
    approvalId: "occurrence-1",
    bindingId: "connection-1",
    requestId: "ar-1",
    tool: "write",
    requestedAt: base.timestamp,
    sequence: 1,
    state: "pending",
  };
  const build = (overlay: Record<string, string[]>) =>
    buildModel(runtimeEvents, overlay, session, undefined, undefined, { [SESSION_ID]: [approval] });
  const afterApproval = build({ [SESSION_ID]: ["ar-1"] });
  assert.deepEqual(afterApproval.timeline.pendingApprovals, [approval]);
  assert.equal(afterApproval.timeline.pendingUserInputs.length, 1);

  // Resolving both clears both.
  const afterBoth = build({ [SESSION_ID]: ["ar-1", "ui-1"] });
  assert.deepEqual(afterBoth.timeline.pendingApprovals, [approval]);
  assert.deepEqual(afterBoth.timeline.pendingUserInputs, []);

  // A resolution overlay scoped to a DIFFERENT session does not affect this one.
  const otherSessionResolved = build({ "other-session": ["ar-1"] });
  assert.equal(otherSessionResolved.timeline.pendingApprovals.length, 1);
});

test("sel exposes respondToApproval/respondToUserInput bound to the selected session", () => {
  const approvalCalls: unknown[][] = [];
  const inputCalls: unknown[][] = [];
  const noop = () => {};
  const sel = buildSelectedSessionDetailModel({
    sessionsForSelectedHost: [session],
    selectedId: SESSION_ID,
    sessionRecords: [] as SessionRecord[],
    contexts: [] as SnapshotResponse["contexts"],
    runtimeEvents: {},
    resolvedRequestIds: {},
    storeLoaded: true,
    state: { reviewSessionId: null } as unknown as State,
    statusMeta,
    glyphStyleFor: () => "",
    markReviewReviewed: noop,
    sendFollowUp: async () => undefined,
    renameSession: async () => undefined,
    respondToApproval: async (...args: unknown[]) => approvalCalls.push(args),
    respondToUserInput: (...args: unknown[]) => inputCalls.push(args),
    revealSessionWorktree: noop,
    restartSession: noop,
    openForkDialog: noop,
    stopSelectedSession: async () => undefined,
    cleanupWorkspaceContext: noop,
  });

  const identity = { approvalId: "occurrence-1", bindingId: "connection-1", actionId: "action-1" };
  sel.respondToApproval("ar-1", "allow", "looks safe", identity);
  sel.respondToUserInput("ui-1", "main");

  assert.deepEqual(approvalCalls, [[SESSION_ID, "ar-1", "allow", "looks safe", identity]]);
  assert.deepEqual(inputCalls, [[SESSION_ID, "ui-1", "main"]]);
});

test("sel.timeline is empty when the selected session has no runtimeEvents buffered", () => {
  const model = buildModel({
    "other-session": [evt({ type: "message_chunk", role: "user", text: "hi" })],
  });
  assert.deepEqual(model.timeline.entries, []);
  assert.equal(model.timeline.activeTurn, false);
  assert.equal(model.timeline.plan, undefined);
  assert.equal(model.timeline.usage, undefined);
});

test("workspace cleanup progress offers cancel while queued and retry after failure", () => {
  const calls: string[] = [];
  const noop = () => {};
  const context: SnapshotResponse["contexts"][number] = {
    id: "ctx-1",
    hostId: "host-1",
    path: "/tmp/worktree",
    type: "repo_worktree",
    label: "worktree",
    managedBy: "agent-canvas",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: "2026-01-01T00:00:00.000Z",
  };
  const record: SessionRecord = {
    id: SESSION_ID,
    hostId: "host-1",
    contextId: context.id,
    runtimeAdapter: "codex-cli",
    status: "stopped",
    disposition: "done",
    dispositionAt: "2026-01-01T00:01:30.000Z",
    title: "Stopped session",
    prompt: "done",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:01:00.000Z",
  };
  const queued: WorkspaceCleanupOperation = {
    id: "cleanup-1",
    idempotencyKey: "click-1",
    contextId: context.id,
    hostId: "host-1",
    repositoryKey: "host-1:repo",
    path: context.path,
    phase: "queued",
    message: "Queued for workspace cleanup.",
    ownerSessionId: SESSION_ID,
    cleanupIntent: "done",
    cleanupIntentId: record.dispositionAt,
    queuePosition: 2,
    attempt: 0,
    createdAt: "2026-01-01T00:02:00.000Z",
    updatedAt: "2026-01-01T00:02:00.000Z",
  };
  const buildCleanupModel = (
    workspaceCleanups: WorkspaceCleanupOperation[],
    sessionRecord: SessionRecord = record,
  ) =>
    buildSelectedSessionDetailModel({
      sessionsForSelectedHost: [session],
      selectedId: SESSION_ID,
      sessionRecords: [sessionRecord],
      contexts: [context],
      workspaceCleanups,
      runtimeEvents: {},
      resolvedRequestIds: {},
      storeLoaded: true,
      state: { reviewSessionId: null } as unknown as State,
      statusMeta,
      glyphStyleFor: () => "",
      markReviewReviewed: noop,
      sendFollowUp: async () => undefined,
      renameSession: async () => undefined,
      respondToApproval: async () => undefined,
      respondToUserInput: noop,
      revealSessionWorktree: noop,
      restartSession: noop,
      openForkDialog: noop,
      stopSelectedSession: async () => undefined,
      cleanupWorkspaceContext: (id) => calls.push(`enqueue:${id}`),
      cancelWorkspaceCleanup: (id) => calls.push(`cancel:${id}`),
      retryWorkspaceCleanup: (id) => calls.push(`retry:${id}`),
    });

  const queuedModel = buildCleanupModel([queued]);
  assert.equal(queuedModel.cleanupWorkspaceLabel, "cancel queued removal");
  assert.deepEqual(queuedModel.cleanupWorkspaceStatus, {
    message: "1 of 1 workspace removal is active.",
    phase: "queued",
    queuePosition: 2,
    error: undefined,
    activeCount: 1,
    retryableCount: 0,
    cleanedCount: 0,
    totalCount: 1,
  });
  queuedModel.onCleanupWorkspace();

  const failedModel = buildCleanupModel([
    {
      ...queued,
      phase: "failed",
      message: "Workspace cleanup failed.",
      error: "wt exited with code 1",
      updatedAt: "2026-01-01T00:03:00.000Z",
    },
  ]);
  assert.equal(failedModel.cleanupWorkspaceLabel, "retry removal");
  assert.match(failedModel.cleanupWorkspaceTitle, /wt exited with code 1/);
  failedModel.onCleanupWorkspace();

  assert.deepEqual(calls, ["cancel:cleanup-1", "retry:cleanup-1"]);

  calls.length = 0;
  const secondCopy = {
    contextId: "ctx-2",
    hostId: "host-2",
    path: "/tmp/worktree-2",
    type: "repo_worktree" as const,
    managedBy: "agent-canvas" as const,
  };
  const lineageRecord: SessionRecord = {
    ...record,
    contextSnapshot: {
      contextId: context.id,
      label: "worktree",
      path: context.path,
      type: "repo_worktree",
      workspaceCopies: [
        {
          contextId: context.id,
          hostId: context.hostId,
          path: context.path,
          type: context.type,
          managedBy: context.managedBy,
        },
        secondCopy,
      ],
    },
  };
  const secondQueued: WorkspaceCleanupOperation = {
    ...queued,
    id: "cleanup-2",
    contextId: secondCopy.contextId,
    hostId: secondCopy.hostId,
    path: secondCopy.path,
    queuePosition: 4,
  };
  const aggregateModel = buildCleanupModel([queued, secondQueued], lineageRecord);
  assert.equal(aggregateModel.cleanupWorkspaceLabel, "cancel queued 2 removals");
  assert.equal(
    aggregateModel.workspaceCopiesLabel,
    "2 workspace copies · 2 managed · 2 cleanup pending",
  );
  assert.deepEqual(aggregateModel.cleanupWorkspaceStatus, {
    message: "2 of 2 workspace removals are active.",
    phase: "queued",
    queuePosition: 2,
    error: undefined,
    activeCount: 2,
    retryableCount: 0,
    cleanedCount: 0,
    totalCount: 2,
  });
  aggregateModel.onCleanupWorkspace();
  assert.deepEqual(calls.sort(), ["cancel:cleanup-1", "cancel:cleanup-2"]);

  calls.length = 0;
  const aggregateRetryModel = buildCleanupModel(
    [queued, secondQueued].map((operation, index) => ({
      ...operation,
      phase: "failed",
      message: "Workspace cleanup failed.",
      error: `host ${index + 1} unavailable`,
      updatedAt: "2026-01-01T00:03:00.000Z",
    })),
    lineageRecord,
  );
  assert.equal(aggregateRetryModel.cleanupWorkspaceLabel, "retry 2 removals");
  assert.match(aggregateRetryModel.cleanupWorkspaceStatus?.message ?? "", /2 of 2/);
  aggregateRetryModel.onCleanupWorkspace();
  assert.deepEqual(calls.sort(), ["retry:cleanup-1", "retry:cleanup-2"]);

  calls.length = 0;
  const newlyDiscardedRecord: SessionRecord = {
    ...record,
    disposition: "discarded",
    dispositionAt: "2026-01-01T00:10:00.000Z",
  };
  const staleFailure: WorkspaceCleanupOperation = {
    ...queued,
    phase: "failed",
    message: "Old done cleanup failed.",
    error: "dirty worktree",
    updatedAt: "2026-01-01T00:03:00.000Z",
  };
  const supersededModel = buildCleanupModel([staleFailure], newlyDiscardedRecord);
  assert.equal(supersededModel.cleanupWorkspaceLabel, "remove workspace");
  assert.equal(supersededModel.cleanupWorkspaceStatus, null);
  supersededModel.onCleanupWorkspace();
  assert.deepEqual(calls, [`enqueue:${SESSION_ID}`]);

  calls.length = 0;
  const staleQueuedModel = buildCleanupModel([queued], newlyDiscardedRecord);
  assert.equal(staleQueuedModel.cleanupWorkspaceLabel, "supersede queued removal");
  assert.match(staleQueuedModel.cleanupWorkspaceStatus?.message ?? "", /stale-intent/);
  staleQueuedModel.onCleanupWorkspace();
  assert.deepEqual(calls, [`enqueue:${SESSION_ID}`]);

  calls.length = 0;
  const staleRunningModel = buildCleanupModel(
    [{ ...queued, phase: "removing", message: "Removing old done workspace." }],
    newlyDiscardedRecord,
  );
  assert.equal(staleRunningModel.cleanupWorkspaceLabel, "cancel stale removal");
  staleRunningModel.onCleanupWorkspace();
  assert.deepEqual(calls, ["cancel:cleanup-1"]);

  calls.length = 0;
  const clockSkewedCurrentOperation = {
    ...queued,
    createdAt: "2025-12-31T23:00:00.000Z",
    updatedAt: "2025-12-31T23:00:00.000Z",
  };
  const clockSkewedModel = buildCleanupModel([clockSkewedCurrentOperation]);
  assert.equal(clockSkewedModel.cleanupWorkspaceLabel, "cancel queued removal");
  assert.notEqual(clockSkewedModel.cleanupWorkspaceStatus, null);

  const reconfirmedDoneRecord: SessionRecord = {
    ...record,
    dispositionAt: "2026-01-01T00:20:00.000Z",
  };
  const previousDoneFailure: WorkspaceCleanupOperation = {
    ...queued,
    phase: "failed",
    message: "Previous done cleanup failed.",
    error: "dirty worktree",
  };
  const reconfirmedDoneModel = buildCleanupModel([previousDoneFailure], reconfirmedDoneRecord);
  assert.equal(reconfirmedDoneModel.cleanupWorkspaceStatus, null);
  assert.equal(reconfirmedDoneModel.cleanupWorkspaceLabel, "remove workspace");
});
