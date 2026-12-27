import { expect, test } from "bun:test";
import { deriveSessionBucket } from "./session-buckets";
import {
  reduceRuntimeObservation,
  runtimeObservationInvalidations,
  runtimeObservationWaits,
  runtimeObservationReadState,
  type RuntimeObservationEvent,
} from "./runtime-observation";
import type { SessionRecord } from "./sessions";
import type { NormalizedEventRecord } from "./sessions";

const t0 = "2026-09-30T10:00:00.000Z";
const t1 = "2026-09-30T10:00:01.000Z";
const t2 = "2026-09-30T10:00:02.000Z";
const session: SessionRecord = {
  id: "session",
  hostId: "host",
  contextId: "context",
  runtimeAdapter: "codex-cli",
  status: "running",
  title: "Work",
  prompt: "Work",
  createdAt: t0,
  updatedAt: t0,
  runtimeAttachment: { state: "attached", recoverable: true },
};
const observation = (
  overrides: Partial<RuntimeObservationEvent> = {},
): RuntimeObservationEvent => ({
  type: "runtime_observation",
  source: "codex-app-server",
  timestamp: t0,
  ...overrides,
});

test("native Claude final repairs stale root waits while preserving newer waits, child work and actual RPC input", () => {
  const root = { source: "claude-hooks" as const, threadId: "native-root" };
  let state = reduceRuntimeObservation(
    undefined,
    observation({ ...root, attention: { id: "old-approval", kind: "approval", state: "waiting" } }),
  );
  state = reduceRuntimeObservation(
    state,
    observation({
      source: "claude-agents",
      threadId: "native-root",
      attention: { id: "provider-wait", kind: "approval", state: "waiting" },
    }),
  );
  state = reduceRuntimeObservation(
    state,
    observation({
      ...root,
      threadId: "child",
      parentThreadId: "native-root",
      activity: "running",
      attention: { id: "child-request", kind: "input", state: "waiting" },
    }),
  );
  const final = observation({ ...root, timestamp: t1, activity: "idle", rootWaitsResolved: true });
  state = reduceRuntimeObservation(state, final);
  expect(runtimeObservationWaits(state).map((wait) => wait.id)).toEqual(["child-request"]);
  expect(state.children.child?.activity).toBe("running");
  expect(reduceRuntimeObservation(state, final)).toBe(state);
  state = reduceRuntimeObservation(
    state,
    observation({ ...root, attention: { id: "unseen-old", kind: "approval", state: "waiting" } }),
  );
  expect(runtimeObservationWaits(state).some((wait) => wait.id === "unseen-old")).toBe(false);
  state = reduceRuntimeObservation(
    state,
    observation({
      ...root,
      timestamp: t2,
      attention: { id: "new-request", kind: "approval", state: "waiting" },
    }),
  );
  expect(runtimeObservationWaits(state).some((wait) => wait.id === "new-request")).toBe(true);
  expect(
    deriveSessionBucket(
      { ...session, runtimeState: state },
      [
        {
          id: "rpc",
          sessionId: session.id,
          hostId: session.hostId,
          type: "question",
          state: "open",
          title: "Reply",
          severity: "normal",
          createdAt: t0,
        },
      ],
      undefined,
      Date.parse(t2),
    ),
  ).toBe("input");
});

test("replaying identical root, child and resolved observations preserves checkpoint identity", () => {
  for (const event of [
    observation({ activity: "idle" }),
    observation({ activity: "running", threadId: "child", parentThreadId: "root" }),
    observation({ attention: { id: "receipt", kind: "approval", state: "resolved" } }),
    observation({
      source: "claude-agents",
      threadId: "native-root",
      activity: "idle",
      attention: { id: "provider-wait", kind: "other", state: "resolved" },
    }),
  ]) {
    const state = reduceRuntimeObservation(undefined, event);
    expect(reduceRuntimeObservation(state, event)).toBe(state);
  }
  const wait = observation({ attention: { id: "request", kind: "input", state: "waiting" } });
  const state = reduceRuntimeObservation(undefined, wait);
  expect(
    runtimeObservationWaits(
      reduceRuntimeObservation(state, {
        ...wait,
        attention: { ...wait.attention!, state: "resolved" },
      }),
    ),
  ).toHaveLength(0);
});

test("compact observation reads preserve older pending waits and fence resolved child receipts", () => {
  const child = { source: "claude-hooks" as const, threadId: "child", parentThreadId: "root" };
  let state = reduceRuntimeObservation(
    undefined,
    observation({ ...child, attention: { id: "pending", kind: "input", state: "waiting" } }),
  );
  state = reduceRuntimeObservation(
    state,
    observation({
      ...child,
      timestamp: t1,
      attention: { id: "done", kind: "approval", state: "resolved" },
    }),
  );
  const read = runtimeObservationReadState(state);
  expect(Object.keys(state.attention)).toHaveLength(2);
  expect(Object.keys(read.attention)).toHaveLength(1);
  for (const timestamp of [t0, t1]) {
    const replayed = reduceRuntimeObservation(
      read,
      observation({
        ...child,
        timestamp,
        attention: { id: "done", kind: "approval", state: "waiting" },
      }),
    );
    expect(replayed).toBe(read);
    expect(runtimeObservationWaits(replayed).map((item) => item.id)).toEqual(["pending"]);
  }
  for (const update of [
    {
      ...child,
      timestamp: t2,
      attention: { id: "newer", kind: "input" as const, state: "waiting" as const },
    },
    {
      ...child,
      threadId: "other-child",
      attention: { id: "other-thread", kind: "input" as const, state: "waiting" as const },
    },
    {
      ...child,
      source: "codex-app-server" as const,
      attention: { id: "other-provider", kind: "input" as const, state: "waiting" as const },
    },
  ]) {
    expect(
      runtimeObservationWaits(reduceRuntimeObservation(read, observation(update))),
    ).toHaveLength(2);
  }
  const resolvedPending = reduceRuntimeObservation(
    read,
    observation({
      ...child,
      timestamp: t1,
      attention: { id: "pending", kind: "input", state: "resolved" },
    }),
  );
  expect(runtimeObservationWaits(resolvedPending)).toHaveLength(0);
  expect(runtimeObservationReadState(read)).toBe(read);
  expect(
    deriveSessionBucket({ ...session, runtimeState: read }, [], undefined, Date.parse(t2)),
  ).toBe("input");
});

test("a successful snapshot for another root still compacts its own older receipts", () => {
  let state = reduceRuntimeObservation(
    undefined,
    observation({
      source: "claude-hooks",
      threadId: "other-root",
      attention: { id: "wait", kind: "input", state: "waiting" },
    }),
  );
  state = reduceRuntimeObservation(
    state,
    observation({
      source: "claude-agents",
      threadId: "native-root",
      timestamp: t2,
      attention: { id: "provider-wait", kind: "other", state: "resolved" },
    }),
  );
  expect(runtimeObservationWaits(state)).toHaveLength(1);
  state = reduceRuntimeObservation(
    state,
    observation({
      source: "claude-agents",
      threadId: "other-root",
      timestamp: t1,
      attention: { id: "provider-wait", kind: "other", state: "resolved" },
    }),
  );
  expect(runtimeObservationWaits(state)).toHaveLength(0);
});

test("unresolved attention wins while a child continues working", () => {
  let runtimeState = reduceRuntimeObservation(
    undefined,
    observation({ attention: { id: "question", kind: "input", state: "waiting" } }),
  );
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({ timestamp: t1, activity: "running", threadId: "child", parentThreadId: "root" }),
  );
  expect(deriveSessionBucket({ ...session, runtimeState }, [], undefined, Date.parse(t1))).toBe(
    "input",
  );
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({ timestamp: t1, attention: { id: "question", kind: "input", state: "resolved" } }),
  );
  expect(deriveSessionBucket({ ...session, runtimeState }, [], undefined, Date.parse(t1))).toBe(
    "progress",
  );
});

test("quiet provider-confirmed work does not decay into idle", () => {
  const runtimeState = reduceRuntimeObservation(undefined, observation({ activity: "running" }));
  expect(
    deriveSessionBucket({ ...session, runtimeState }, [], undefined, Date.parse(t0) + 3_600_000),
  ).toBe("progress");
  expect(deriveSessionBucket(session, [], undefined, Date.parse(t0) + 3_600_000)).toBe("unknown");
});

test("native work continues when its control attachment is detached, while legacy activity remains idle", () => {
  const detached: SessionRecord = {
    ...session,
    externalClaudeBackground: { backgroundId: "background", configDir: "/claude" },
    runtimeAttachment: { state: "detached", recoverable: true },
  };
  expect(
    deriveSessionBucket(
      detached,
      [],
      undefined,
      Date.parse(t1),
      [],
      [{ sessionId: session.id, type: "turn_started", timestamp: t0 }],
    ),
  ).toBe("idle");
  let runtimeState = reduceRuntimeObservation(
    undefined,
    observation({ source: "claude-agents", activity: "running" }),
  );
  expect(deriveSessionBucket({ ...detached, runtimeState }, [], undefined, Date.parse(t1))).toBe(
    "progress",
  );
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({ source: "claude-agents", timestamp: t1, activity: "unavailable" }),
  );
  expect(deriveSessionBucket({ ...detached, runtimeState }, [], undefined, Date.parse(t1))).toBe(
    "unknown",
  );
});

test("native idle repairs a missed root completion but keeps child work independent", () => {
  let runtimeState = reduceRuntimeObservation(
    undefined,
    observation({ timestamp: t1, activity: "idle" }),
  );
  const events = [{ sessionId: session.id, timestamp: t0, type: "turn_started" }];
  expect(
    deriveSessionBucket({ ...session, runtimeState }, [], undefined, Date.parse(t1), [], events),
  ).toBe("idle");
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({ timestamp: t1, activity: "running", threadId: "child", parentThreadId: "root" }),
  );
  expect(
    deriveSessionBucket({ ...session, runtimeState }, [], undefined, Date.parse(t1), [], events),
  ).toBe("progress");
});

test("out-of-order and replayed waits cannot undo their resolution", () => {
  let state = reduceRuntimeObservation(
    undefined,
    observation({ timestamp: t1, attention: { id: "question", kind: "input", state: "resolved" } }),
  );
  for (const timestamp of [t0, t1])
    state = reduceRuntimeObservation(
      state,
      observation({ timestamp, attention: { id: "question", kind: "input", state: "waiting" } }),
    );
  expect(runtimeObservationWaits(state)).toHaveLength(0);
});

test("lost observation does not claim idle or resolve a pending request", () => {
  let runtimeState = reduceRuntimeObservation(undefined, observation({ activity: "running" }));
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({ timestamp: t1, activity: "unavailable" }),
  );
  expect(deriveSessionBucket({ ...session, runtimeState }, [], undefined, Date.parse(t1))).toBe(
    "unknown",
  );
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({
      timestamp: t1,
      attention: { id: "approval", kind: "approval", state: "waiting" },
    }),
  );
  expect(deriveSessionBucket({ ...session, runtimeState }, [], undefined, Date.parse(t1))).toBe(
    "input",
  );
});

test("a child turn completion cannot close the root turn", () => {
  expect(
    deriveSessionBucket(
      session,
      [],
      undefined,
      Date.parse(t1),
      [],
      [
        { sessionId: session.id, timestamp: t0, type: "turn_started" },
        {
          sessionId: session.id,
          timestamp: t1,
          type: "turn_finished",
          parentThreadId: "root",
          threadId: "child",
        },
      ],
    ),
  ).toBe("progress");
});

test("fresh execution repairs an older unavailable observation", () => {
  const runtimeState = reduceRuntimeObservation(
    undefined,
    observation({ activity: "unavailable" }),
  );
  for (const event of [
    { sessionId: session.id, type: "turn_started", timestamp: t1 },
    {
      sessionId: session.id,
      type: "tool_call",
      toolCallId: "quiet-tool",
      status: "in_progress" as const,
      timestamp: t1,
    },
  ])
    expect(
      deriveSessionBucket({ ...session, runtimeState }, [], undefined, Date.parse(t1), [], [event]),
    ).toBe("progress");
});

test("reconnected idle cannot revive pre-disconnect child evidence from a pruned checkpoint or replay", () => {
  let runtimeState = reduceRuntimeObservation(
    undefined,
    observation({ activity: "running", threadId: "child", parentThreadId: "root" }),
  );
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({ timestamp: t1, activity: "unavailable" }),
  );
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({ timestamp: t2, activity: "idle" }),
  );
  const olderChildren = [
    {
      sessionId: session.id,
      timestamp: t0,
      type: "child_work_status",
      workId: "child",
      status: "in_progress" as const,
    },
    {
      sessionId: session.id,
      ...observation({ activity: "running", threadId: "child", parentThreadId: "root" }),
    },
  ];
  expect(
    deriveSessionBucket(
      { ...session, runtimeState },
      [],
      undefined,
      Date.parse(t2),
      [],
      olderChildren,
    ),
  ).toBe("idle");
  expect(deriveSessionBucket({ ...session, runtimeState }, [], undefined, Date.parse(t2))).toBe(
    "idle",
  );
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({ timestamp: t2, activity: "running", threadId: "child", parentThreadId: "root" }),
  );
  expect(deriveSessionBucket({ ...session, runtimeState }, [], undefined, Date.parse(t2))).toBe(
    "progress",
  );
});

test("an idle observation preserves a finished session's review disposition", () => {
  const runtimeState = reduceRuntimeObservation(undefined, observation({ activity: "idle" }));
  expect(
    deriveSessionBucket(
      { ...session, status: "finished", runtimeState },
      [],
      undefined,
      Date.parse(t1),
    ),
  ).toBe("review");
});

test("a repaired attach failure does not keep a successfully resumed idle session down", () => {
  const failure: NormalizedEventRecord = {
    id: "failure",
    sessionId: session.id,
    type: "session_failed",
    level: "error",
    summary: "Attachment failed",
    timestamp: t0,
  };
  const idle = reduceRuntimeObservation(
    undefined,
    observation({ timestamp: t1, activity: "idle" }),
  );
  expect(
    deriveSessionBucket({ ...session, runtimeState: idle }, [], undefined, Date.parse(t1), [
      failure,
    ]),
  ).toBe("idle");
  // Failure remains current until there is later success evidence.
  expect(
    deriveSessionBucket({ ...session, runtimeState: idle }, [], undefined, Date.parse(t2), [
      { ...failure, timestamp: t2 },
    ]),
  ).toBe("down");
  expect(
    deriveSessionBucket(
      { ...session, status: "failed", runtimeState: idle },
      [],
      undefined,
      Date.parse(t1),
      [failure],
    ),
  ).toBe("down");
  expect(
    deriveSessionBucket(
      { ...session, runtimeState: idle },
      [
        {
          id: "open-failure",
          sessionId: session.id,
          hostId: session.hostId,
          type: "failed",
          state: "open",
          severity: "high",
          title: "Failure still needs attention",
          createdAt: t0,
        },
      ],
      undefined,
      Date.parse(t1),
      [failure],
    ),
  ).toBe("down");
  const running = reduceRuntimeObservation(
    undefined,
    observation({ timestamp: t1, activity: "running" }),
  );
  expect(
    deriveSessionBucket({ ...session, runtimeState: running }, [], undefined, Date.parse(t1), [
      failure,
    ]),
  ).toBe("progress");
  expect(
    deriveSessionBucket({ ...session, runtimeState: running }, [], undefined, Date.parse(t2), [
      { ...failure, timestamp: t2 },
    ]),
  ).toBe("down");
  expect(
    deriveSessionBucket(
      { ...session, runtimeState: running },
      [
        {
          id: "open-failure",
          sessionId: session.id,
          hostId: session.hostId,
          type: "failed",
          state: "open",
          severity: "high",
          title: "Failure still needs attention",
          createdAt: t0,
        },
      ],
      undefined,
      Date.parse(t1),
      [failure],
    ),
  ).toBe("down");
  const detached: SessionRecord = {
    ...session,
    updatedAt: t1,
    runtimeAttachment: { state: "detached", recoverable: true },
  };
  expect(deriveSessionBucket(detached, [], undefined, Date.parse(t1), [failure])).toBe("idle");
  expect(
    deriveSessionBucket({ ...detached, updatedAt: t0 }, [], undefined, Date.parse(t1), [
      failure,
      {
        ...failure,
        id: "restart",
        type: "session_started",
        level: "info",
        summary: "Session started",
        timestamp: t1,
      },
    ]),
  ).toBe("idle");
});

test("authoritative Claude no-wait snapshot repairs older root hooks but leaves child and RPC requests", () => {
  let runtimeState = reduceRuntimeObservation(
    undefined,
    observation({
      source: "claude-hooks",
      attention: { id: "missed-completion", kind: "input", state: "waiting" },
    }),
  );
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({
      source: "claude-hooks",
      threadId: "native-root",
      attention: { id: "root-approval", kind: "approval", state: "waiting" },
    }),
  );
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({
      source: "claude-hooks",
      threadId: "child",
      parentThreadId: "native-root",
      attention: { id: "child-question", kind: "input", state: "waiting" },
    }),
  );
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({
      source: "claude-hooks",
      threadId: "another-native-root",
      attention: { id: "foreign-question", kind: "input", state: "waiting" },
    }),
  );
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({
      source: "claude-agents",
      timestamp: t1,
      threadId: "native-root",
      activity: "idle",
      attention: { id: "provider-wait", kind: "other", state: "resolved" },
    }),
  );
  expect(runtimeObservationWaits(runtimeState).map((item) => item.id)).toEqual([
    "child-question",
    "foreign-question",
  ]);
  expect(
    deriveSessionBucket(
      { ...session, runtimeState },
      [
        {
          id: "actual-rpc-question",
          sessionId: session.id,
          hostId: session.hostId,
          type: "question",
          state: "open",
          severity: "normal",
          title: "Answer the pending provider request",
          createdAt: t0,
        },
      ],
      undefined,
      Date.parse(t1),
    ),
  ).toBe("input");
});

test("Claude reconciliation watermark rejects unseen replayed waits without hiding newer hooks", () => {
  let runtimeState = reduceRuntimeObservation(
    undefined,
    observation({
      source: "claude-agents",
      timestamp: t1,
      threadId: "native-root",
      attention: { id: "provider-wait", kind: "other", state: "resolved" },
    }),
  );
  // A subsequent roster wait must not erase the earlier no-wait watermark.
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({
      source: "claude-agents",
      timestamp: t2,
      threadId: "native-root",
      attention: { id: "provider-wait", kind: "input", state: "waiting" },
    }),
  );
  for (const timestamp of [t0, t1, t2])
    runtimeState = reduceRuntimeObservation(
      runtimeState,
      observation({
        source: "claude-hooks",
        timestamp,
        attention: { id: `late-hook-${timestamp}`, kind: "input", state: "waiting" },
      }),
    );
  expect(runtimeObservationWaits(runtimeState).map((item) => item.id)).toEqual([
    "provider-wait",
    `late-hook-${t1}`,
    `late-hook-${t2}`,
  ]);
  // A slower, successful snapshot predating the current hook cannot clear it.
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({
      source: "claude-agents",
      timestamp: t1,
      threadId: "native-root",
      attention: { id: "provider-wait", kind: "other", state: "resolved" },
    }),
  );
  expect(runtimeObservationWaits(runtimeState).map((item) => item.id)).toEqual([
    "provider-wait",
    `late-hook-${t1}`,
    `late-hook-${t2}`,
  ]);
});

test("equal-time native hooks win over registry activity regardless of source insertion order", () => {
  const hook = observation({ source: "claude-hooks", activity: "idle" });
  const registry = observation({ source: "claude-registry", activity: "running" });
  for (const [first, second] of [
    [hook, registry],
    [registry, hook],
  ]) {
    const runtimeState = reduceRuntimeObservation(
      reduceRuntimeObservation(undefined, first!),
      second!,
    );
    expect(deriveSessionBucket({ ...session, runtimeState }, [], undefined, Date.parse(t0))).toBe(
      "idle",
    );
  }
});

test("missing or child-scoped Claude snapshots cannot clear root hook attention", () => {
  let runtimeState = reduceRuntimeObservation(
    undefined,
    observation({
      source: "claude-hooks",
      attention: { id: "root-question", kind: "input", state: "waiting" },
    }),
  );
  for (const snapshot of [
    { source: "claude-agents" as const, timestamp: t1, activity: "unavailable" as const },
    {
      source: "claude-agents" as const,
      timestamp: t1,
      threadId: "child",
      parentThreadId: "native-root",
      attention: { id: "provider-wait", kind: "other" as const, state: "resolved" as const },
    },
    {
      source: "claude-agents" as const,
      timestamp: t1,
      attention: { id: "provider-wait", kind: "other" as const, state: "resolved" as const },
    },
  ])
    runtimeState = reduceRuntimeObservation(runtimeState, observation(snapshot));
  expect(runtimeObservationWaits(runtimeState).map((item) => item.id)).toEqual(["root-question"]);
});

test("restart invalidation fences persisted execution while preserving pending requests and fresher reconnect evidence", () => {
  let runtimeState = reduceRuntimeObservation(undefined, observation({ activity: "running" }));
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({ activity: "running", threadId: "child", parentThreadId: "root" }),
  );
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({ attention: { id: "pending", kind: "approval", state: "waiting" } }),
  );
  const invalidations = runtimeObservationInvalidations(runtimeState, t1);
  expect(invalidations).toHaveLength(1);
  runtimeState = invalidations.reduce(reduceRuntimeObservation, runtimeState);
  expect(deriveSessionBucket({ ...session, runtimeState }, [], undefined, Date.parse(t2))).toBe(
    "input",
  );
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({
      timestamp: t2,
      attention: { id: "pending", kind: "approval", state: "resolved" },
    }),
  );
  expect(deriveSessionBucket({ ...session, runtimeState }, [], undefined, Date.parse(t2))).toBe(
    "unknown",
  );
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({ timestamp: t2, activity: "running" }),
  );
  runtimeState = invalidations.reduce(reduceRuntimeObservation, runtimeState);
  expect(deriveSessionBucket({ ...session, runtimeState }, [], undefined, Date.parse(t2))).toBe(
    "progress",
  );
});

test("authoritative root watermark compacts resolved hook receipts without allowing their replay", () => {
  let runtimeState = reduceRuntimeObservation(
    undefined,
    observation({
      source: "claude-hooks",
      attention: { id: "old-permission", kind: "approval", state: "resolved" },
    }),
  );
  runtimeState = reduceRuntimeObservation(
    runtimeState,
    observation({
      source: "claude-agents",
      timestamp: t1,
      threadId: "native-root",
      attention: { id: "provider-wait", kind: "other", state: "resolved" },
    }),
  );
  expect(Object.values(runtimeState.attention)).toHaveLength(1);
  for (const state of ["waiting", "resolved"] as const)
    runtimeState = reduceRuntimeObservation(
      runtimeState,
      observation({
        source: "claude-hooks",
        attention: { id: "old-permission", kind: "approval", state },
      }),
    );
  expect(Object.values(runtimeState.attention)).toHaveLength(1);
  expect(runtimeObservationWaits(runtimeState)).toHaveLength(0);
});
