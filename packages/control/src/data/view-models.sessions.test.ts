import assert from "node:assert/strict";
import test from "node:test";
import {
  deriveMachineStatus,
  deriveSessionBucket,
  HOST_OFFLINE_MS,
  HOST_WARN_MS,
  STALE_MS,
} from "@agent-canvas/shared";
import { attention, context, event, host, now, session } from "./view-model-test-fixtures";
import {
  finishSessionVM,
  sessionsForHost,
  toMachineVM,
  toSessionCoreVM,
  toSessionVM,
} from "./view-models";

test("deriveMachineStatus applies heartbeat and pairing rules", () => {
  assert.equal(deriveMachineStatus(host(), now), "live");
  assert.equal(
    deriveMachineStatus(host({ lastSeen: new Date(now - HOST_WARN_MS).toISOString() }), now),
    "flaky",
  );
  assert.equal(
    deriveMachineStatus(host({ lastSeen: new Date(now - HOST_OFFLINE_MS).toISOString() }), now),
    "offline",
  );
  assert.equal(
    deriveMachineStatus(
      host({
        lastSeen: new Date(now - HOST_OFFLINE_MS * 2).toISOString(),
        reachableVia: "local",
      }),
      now,
    ),
    "live",
  );
  assert.equal(
    deriveMachineStatus(host({ pairing: { state: "pairing", lastSeen: "", address: "" } }), now),
    "new",
  );
  assert.equal(deriveMachineStatus(host({ status: "offline" }), now), "offline");
});

test("deriveSessionBucket maps statuses and open attention", () => {
  assert.equal(deriveSessionBucket(session(), [], host(), now), "progress");
  assert.equal(deriveSessionBucket(session({ status: "needs_attention" }), [], host(), now), "input");
  assert.equal(
    deriveSessionBucket(session(), [attention({ type: "approval_needed" })], host(), now),
    "input",
  );
  assert.equal(deriveSessionBucket(session({ status: "finished" }), [], host(), now), "review");
  assert.equal(
    deriveSessionBucket(
      session({ status: "finished" }),
      [attention({ type: "review_ready", state: "resolved" })],
      host(),
      now,
    ),
    "done",
  );
  assert.equal(deriveSessionBucket(session({ status: "failed" }), [], host(), now), "down");
  assert.equal(deriveSessionBucket(session({ status: "stopping" }), [], host(), now), "down");
  assert.equal(deriveSessionBucket(session({ status: "stopped" }), [], host(), now), "stopped");
  assert.equal(
    deriveSessionBucket(session({ status: "finished", disposition: "done" }), [], host(), now),
    "done",
  );
  assert.equal(
    deriveSessionBucket(
      session({ status: "stopped", disposition: "discarded" }),
      [],
      host({ status: "offline" }),
      now,
    ),
    "done",
  );
  assert.equal(deriveSessionBucket(session(), [attention({ type: "failed" })], host(), now), "down");
  assert.equal(
    deriveSessionBucket(session(), [], host(), now, [event({ type: "session_failed" })]),
    "down",
  );
  assert.equal(deriveSessionBucket(session({ status: "created" }), [], host(), now), "unknown");
  assert.equal(
    deriveSessionBucket(
      session({ updatedAt: new Date(now - STALE_MS - 1).toISOString() }),
      [],
      host(),
      now,
    ),
    "unknown",
  );
  assert.equal(
    deriveSessionBucket(
      session({
        updatedAt: new Date(now - STALE_MS - 1).toISOString(),
        runtimeAttachment: {
          state: "attached",
          backend: "rmux-control",
          recoverable: true,
        },
      }),
      [],
      host(),
      now,
    ),
    "unknown",
  );
  assert.equal(
    deriveSessionBucket(
      session({ updatedAt: new Date(now - STALE_MS - 10_000).toISOString() }),
      [],
      host(),
      now,
      [event({ timestamp: new Date(now - STALE_MS + 1).toISOString() })],
    ),
    "progress",
  );
  assert.equal(
    deriveSessionBucket(
      session(),
      [],
      host({ pairing: { state: "unpaired", lastSeen: new Date(now).toISOString(), address: "" } }),
      now,
    ),
    "down",
  );
  assert.equal(deriveSessionBucket(session(), [], host({ status: "offline" }), now), "down");
});

test("deriveSessionBucket treats detached recoverable sessions as idle, not needs-input", () => {
  assert.equal(
    deriveSessionBucket(
      session({
        status: "running",
        runtimeAttachment: {
          state: "detached",
          backend: "rmux",
          recoverable: true,
          reason: "daemon restarted",
        },
      }),
      [],
      host(),
      now,
    ),
    "idle",
  );
  assert.equal(
    deriveSessionBucket(
      session({
        status: "failed",
        runtimeAttachment: {
          state: "detached",
          backend: "rmux",
          recoverable: true,
          reason: "daemon restarted",
        },
      }),
      [],
      host(),
      now,
    ),
    "down",
  );
});

test("deriveSessionBucket uses turn boundaries and resolved attention to distinguish live work", () => {
  const attached = session({
    runtimeAttachment: {
      state: "attached",
      backend: "codex-app-server",
      recoverable: true,
    },
  });
  const baseRuntimeEvent = {
    sessionId: attached.id,
    timestamp: new Date(now).toISOString(),
  };

  assert.equal(
    deriveSessionBucket(attached, [], host(), now, [], [
      { ...baseRuntimeEvent, type: "turn_started" },
    ]),
    "progress",
  );
  assert.equal(
    deriveSessionBucket(attached, [], host(), now, [], [
      { ...baseRuntimeEvent, type: "turn_finished" },
    ]),
    "idle",
  );
  assert.equal(
    deriveSessionBucket(
      { ...attached, status: "needs_attention" },
      [attention({ state: "resolved" })],
      host(),
      now,
      [],
      [{ ...baseRuntimeEvent, type: "turn_started" }],
    ),
    "progress",
  );
});

test("deriveSessionBucket keeps parent sessions in progress while provider child work is active", () => {
  const attached = session({
    status: "running",
    disposition: "done",
    dispositionAt: new Date(now - 10_000).toISOString(),
    updatedAt: new Date(now - 5_000).toISOString(),
    runtimeAttachment: {
      state: "attached",
      backend: "claude-sdk",
      recoverable: true,
    },
  });
  const baseRuntimeEvent = {
    sessionId: attached.id,
    timestamp: new Date(now).toISOString(),
  };

  assert.equal(
    deriveSessionBucket(
      attached,
      [attention({ type: "review_ready" })],
      host(),
      now,
      [],
      [
        { ...baseRuntimeEvent, type: "turn_finished" },
        {
          ...baseRuntimeEvent,
          type: "child_work_status",
          workId: "agent-1",
          status: "in_progress",
        },
      ],
    ),
    "progress",
  );
});

test("deriveSessionBucket settles child work from its latest lifecycle state", () => {
  const attached = session({
    status: "running",
    runtimeAttachment: {
      state: "attached",
      backend: "claude-sdk",
      recoverable: true,
    },
  });
  const timestamp = new Date(now).toISOString();

  assert.equal(
    deriveSessionBucket(attached, [], host(), now, [], [
      { sessionId: attached.id, timestamp, type: "turn_finished" },
      {
        sessionId: attached.id,
        timestamp,
        type: "child_work_status",
        workId: "agent-1",
        status: "in_progress",
      },
      {
        sessionId: attached.id,
        timestamp: new Date(now + 1).toISOString(),
        type: "child_work_status",
        workId: "agent-1",
        status: "completed",
      },
    ]),
    "idle",
  );
});

test("deriveSessionBucket does not keep completed tools active", () => {
  const attached = session({
    runtimeAttachment: {
      state: "attached",
      backend: "codex-app-server",
      recoverable: true,
    },
  });
  const timestamp = new Date(now).toISOString();

  assert.equal(
    deriveSessionBucket(attached, [], host(), now, [], [
      { sessionId: attached.id, timestamp, type: "turn_finished" },
      {
        sessionId: attached.id,
        timestamp: new Date(now + 1).toISOString(),
        type: "tool_call",
        toolCallId: "tool-1",
        status: "in_progress",
      },
      {
        sessionId: attached.id,
        timestamp: new Date(now + 2).toISOString(),
        type: "tool_call",
        toolCallId: "tool-1",
        status: "completed",
      },
    ]),
    "idle",
  );
});

test("deriveSessionBucket keeps unresolved input after newer running activity", () => {
  const oldInput = attention({
    type: "approval_needed",
    createdAt: new Date(now - 10_000).toISOString(),
  });
  assert.equal(
    deriveSessionBucket(
      session({ updatedAt: new Date(now).toISOString() }),
      [oldInput],
      host(),
      now,
    ),
    "input",
  );
  assert.equal(
    deriveSessionBucket(
      session({ updatedAt: new Date(now - 20_000).toISOString() }),
      [oldInput],
      host(),
      now,
    ),
    "input",
  );
});

test("deriveSessionBucket requires explicit resolution before provider activity clears input", () => {
  const staleInput = attention({
    type: "question",
    createdAt: new Date(now - 10_000).toISOString(),
  });
  assert.equal(
    deriveSessionBucket(
      session({ status: "needs_attention" }),
      [staleInput],
      host(),
      now,
      [],
      [
        {
          sessionId: "session-1",
          type: "turn_started",
          timestamp: new Date(now).toISOString(),
        },
      ],
    ),
    "input",
  );
  assert.equal(
    deriveSessionBucket(
      session({ status: "needs_attention" }),
      [],
      host(),
      now,
      [],
      [
        {
          sessionId: "session-1",
          type: "turn_started",
          timestamp: new Date(now).toISOString(),
        },
      ],
    ),
    "progress",
  );
});

test("deriveSessionBucket exposes an open completed-turn review", () => {
  assert.equal(
    deriveSessionBucket(
      session(),
      [attention({ type: "review_ready", title: "Turn finished." })],
      host(),
      now,
    ),
    "review",
  );
});

test("view-model mappers return design-facing labels", () => {
  const record = session({ updatedAt: new Date().toISOString() });
  const freshHost = host({ lastSeen: new Date().toISOString() });
  const machine = toMachineVM(freshHost, [record]);
  const row = toSessionVM(record, freshHost, undefined, [], []);

  assert.deepEqual(machine.tools, ["claude"]);
  assert.equal(machine.wtAvailable, false);
  assert.equal(
    toMachineVM(
      host({
        capabilities: [
          { id: "runtime.claude-code", label: "Claude Code", available: true },
          { id: "worktree.wt", label: "wt", available: true },
        ],
      }),
    ).wtAvailable,
    true,
  );
  assert.equal(machine.sessions, 1);
  assert.equal(
    toMachineVM(
      host({
        status: "offline",
        pairing: {
          state: "error",
          lastSeen: new Date(now - 5 * 60 * 1000).toISOString(),
          address: "http://remote.test:4127",
        },
      }),
      [],
      now,
    ).lastSeen,
    "5m",
  );
  assert.equal(row.tool, "claude");
  assert.equal(row.status, "progress");
  assert.equal(row.host, "local");
  assert.equal(row.hostId, "host-1");
  assert.equal(row.contextId, "ctx-1");
});

test("session history keeps its project identity after workspace removal", () => {
  const row = toSessionVM(
    session({
      status: "finished",
      disposition: "done",
      contextSnapshot: {
        contextId: "ctx-1",
        label: "feature-worktree",
        path: "/work/feature-worktree",
        type: "repo_worktree",
        projectId: "project-1",
        projectName: "Agent Canvas",
        branch: "codex/session-lifecycle",
        removedAt: "2026-08-15T00:10:00.000Z",
      },
    }),
    host(),
    undefined,
    [],
    [],
  );

  assert.equal(row.status, "done");
  assert.equal(row.project, "Agent Canvas");
  assert.equal(row.branch, "codex/session-lifecycle");
  assert.equal(row.contextRemovedAt, "2026-08-15T00:10:00.000Z");
});

test("session view-model exposes fork lineage metadata", () => {
  const row = toSessionVM(
    session({
      adapterSessionId: "native-session-1",
      parentSessionId: "parent-session-1",
      adapterParentSessionId: "native-parent-1",
      forkedAt: new Date(now).toISOString(),
    }),
    host(),
    undefined,
    [],
    [],
  );

  assert.equal(row.adapterSessionId, "native-session-1");
  assert.equal(row.parentSessionId, "parent-session-1");
  assert.equal(row.forked, true);
});

test("session view-model exposes runtime attachment metadata", () => {
  const row = toSessionVM(
    session({
      runtimeAttachment: {
        state: "attached",
        backend: "rmux-render",
        recoverable: true,
      },
    }),
    host(),
    undefined,
    [],
    [],
  );

  assert.deepEqual(row.runtimeAttachment, {
    state: "attached",
    backend: "rmux-render",
    recoverable: true,
  });
});

test("session creation age survives activity, stops, completion, and restart", () => {
  const createdAt = new Date(now - 2 * 60 * 60 * 1_000).toISOString();
  const latestActivityAt = new Date(now).toISOString();
  for (const overrides of [
    { status: "running" as const },
    { status: "stopped" as const },
    { status: "finished" as const, disposition: "done" as const },
    { status: "starting" as const },
  ]) {
    const record = session({
      ...overrides,
      createdAt,
      updatedAt: latestActivityAt,
      runtimeSummary: {
        sequence: 1,
        lastActivityAt: latestActivityAt,
        activeTools: {},
        activeChildren: {},
      },
    });
    const core = toSessionCoreVM(record, "local", undefined, [
      event({ timestamp: latestActivityAt }),
    ]);
    const row = finishSessionVM(core, record, host(), now);
    assert.equal(row.time, "2h");
    assert.equal(row.activityAt, latestActivityAt);
  }
});

test("session creation age uses compact seconds, minutes, hours, days, and weeks", () => {
  for (const [ageMs, expected] of [
    [2_000, "2s"],
    [2 * 60_000, "2m"],
    [2 * 60 * 60_000, "2h"],
    [24 * 60 * 60_000, "1d"],
    [2 * 24 * 60 * 60_000, "2d"],
    [7 * 24 * 60 * 60_000, "1w"],
    [14 * 24 * 60 * 60_000, "2w"],
  ] as const) {
    const record = session({ createdAt: new Date(now - ageMs).toISOString() });
    const core = toSessionCoreVM(record, "local", undefined);
    assert.equal(finishSessionVM(core, record, host(), now).time, expected);
  }
});

test("session view-model does not render raw terminal control chunks", () => {
  const row = toSessionVM(
    session({ status: "finished" }),
    host(),
    context(),
    [
      event({
        type: "progress",
        summary: "MCP servers (1/2): codex_apps",
        body: "MCP servers (1/2): codex_apps\x1b[25;42H(0s \u0007 esc to interrupt)\x1b[28;1H\ufffd agent-canvas\u0007q\x1b[?25h",
      }),
    ],
  );

  assert.equal(row.lines[0].t, "MCP servers (1/2): codex_apps");
  assert.equal(row.lines[0].t.includes("\x1b"), false);
  assert.equal(row.lines[0].t.includes("\u0007"), false);
  assert.equal(row.lines[0].t.includes("\ufffd"), false);
});

test("session host filters scope fleet connect results", () => {
  const alpha = toSessionVM(
    session({ id: "session-alpha", title: "alpha", hostId: "host-alpha" }),
    host({ id: "host-alpha", name: "Alpha" }),
    context(),
    [],
    [],
  );
  const beta = toSessionVM(
    session({ id: "session-beta", title: "beta", hostId: "host-beta" }),
    host({ id: "host-beta", name: "Beta" }),
    context(),
    [],
    [],
  );

  assert.deepEqual(
    sessionsForHost([alpha, beta], "host-beta").map((item) => item.id),
    ["session-beta"],
  );
  assert.deepEqual(
    sessionsForHost([alpha, beta]).map((item) => item.id),
    ["session-alpha", "session-beta"],
  );
});
