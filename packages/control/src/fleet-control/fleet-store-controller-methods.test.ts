/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect, test } from "bun:test";
import {
  latestReadySessionRuntimeModePreference,
  reconcileSessionSelection,
  syncFromStore,
} from "./fleet-store-controller-methods";
import { createInitialFleetState } from "./initial-state";
import {
  retainedSessionLaunchComposerState,
  sessionComposerDraftSignature,
} from "./session-launch-composer-state";

function captured(operationId: string, hostId = "host-a", projectId = "project-a") {
  return {
    operationId,
    idempotencyKey: `${operationId}-key`,
    submissionSequence: operationId.endsWith("b") ? 2 : 1,
    hostId,
    hostLabel: hostId,
    projectId,
    projectLabel: projectId,
    contextId: `${hostId}-context`,
    prompt: `start ${operationId}`,
  };
}

function launchController({ batched = false }: { batched?: boolean } = {}) {
  let loadCalls = 0;
  const staleSession = { id: "session-old", contextId: "old-context", status: "progress" };
  const launchedSession = {
    id: "session-new",
    contextId: "worktree-context",
    status: "progress",
  };
  const pending: any[] = [];
  const state: any = {
    ...createInitialFleetState(),
    sessionLaunchOperations: [captured("launch-1")],
    selectedSessionIds: [],
    selectedId: staleSession.id,
    sessionSelectionAnchorId: staleSession.id,
    detailMode: "compose",
  };
  state.sessionLaunchAutoFocus = {
    operationId: "launch-1",
    composerSignature: sessionComposerDraftSignature(state),
  };
  const controller: any = {
    state,
    sessionLaunchReloadRequestedIds: new Set<string>(),
    sessionLaunchReloadAttempts: new Map<string, { revision: string; attempts: number }>(),
    sessionLaunchFinalizedIds: new Set<string>(),
    store: {
      snapshot: {
        sessionLaunches: [{ id: "launch-1", phase: "ready", sessionId: launchedSession.id }],
        contexts: [{ id: "old-context" }],
      },
      load: async () => {
        loadCalls += 1;
      },
    },
    currentSessions: () => [staleSession, launchedSession],
    setState(update: any) {
      if (batched) pending.push(update);
      else {
        Object.assign(
          controller.state,
          typeof update === "function" ? update(controller.state) : update,
        );
      }
    },
    flush() {
      let next = { ...controller.state };
      for (const update of pending) {
        next = { ...next, ...(typeof update === "function" ? update(next) : update) };
      }
      pending.length = 0;
      controller.state = next;
    },
    syncCanvasFromStore() {},
    nodes: [],
    currentCanvasId: () => "",
    loadSessionReview() {},
  };
  return { controller, loadCalls: () => loadCalls };
}

test("an empty bootstrap snapshot preserves a deep-linked session detail", () => {
  const state = createInitialFleetState("sessions", "session-from-url");

  expect(reconcileSessionSelection(state, [], new Set(), "")).toMatchObject({
    selectedId: "session-from-url",
    selectedSessionIds: ["session-from-url"],
    sessionSelectionAnchorId: "session-from-url",
    detailMode: "session",
  });
});

test("runtime mode preference follows the newest successful ready launch", () => {
  expect(
    latestReadySessionRuntimeModePreference([
      {
        id: "launch-failed",
        idempotencyKey: "failed-key",
        hostId: "host-a",
        repositoryKey: "host-a:project",
        reservedSessionId: "failed-session",
        phase: "failed",
        message: "failed",
        effectiveRuntimeMode: "full-access",
        attempt: 1,
        createdAt: "2026-09-20T08:00:00.000Z",
        updatedAt: "2026-09-20T11:00:00.000Z",
        completedAt: "2026-09-20T11:00:00.000Z",
      },
      {
        id: "launch-old",
        idempotencyKey: "old-key",
        hostId: "host-a",
        repositoryKey: "host-a:project",
        reservedSessionId: "old-session",
        phase: "ready",
        message: "ready",
        effectiveRuntimeMode: "approval-required",
        attempt: 1,
        createdAt: "2026-09-20T08:00:00.000Z",
        updatedAt: "2026-09-20T09:00:00.000Z",
        completedAt: "2026-09-20T09:00:00.000Z",
      },
      {
        id: "launch-new",
        idempotencyKey: "new-key",
        hostId: "host-a",
        repositoryKey: "host-a:project",
        reservedSessionId: "new-session",
        phase: "ready",
        message: "ready",
        effectiveRuntimeMode: "auto",
        attempt: 1,
        createdAt: "2026-09-20T09:00:00.000Z",
        updatedAt: "2026-09-20T10:00:00.000Z",
        completedAt: "2026-09-20T10:00:00.000Z",
      },
    ]),
  ).toEqual({
    runtimeMode: "auto",
    completedAt: "2026-09-20T10:00:00.000Z",
    operationId: "launch-new",
  });
});

test("an empty bootstrap snapshot preserves an intentional composer", () => {
  const state = {
    ...createInitialFleetState("sessions", "session-under-composer"),
    detailMode: "compose" as const,
  };

  expect(reconcileSessionSelection(state, [], new Set(), "").detailMode).toBe("compose");
});

test("waits for a newly created worktree context before finalizing launch", () => {
  const { controller, loadCalls } = launchController();

  syncFromStore(controller);
  expect(loadCalls()).toBe(1);
  expect(controller.state.sessionLaunchAutoFocus?.operationId).toBe("launch-1");

  syncFromStore(controller);
  expect(loadCalls()).toBe(1);

  // Replace the snapshot rather than mutating it in place: the fleet selectors cache on
  // snapshot object identity, so an in-place push is invisible to them until the time
  // bucket rolls. The real store always replaces the snapshot immutably (see emit()), so
  // mutating here would test a state the app never produces.
  controller.store.snapshot = {
    ...controller.store.snapshot,
    contexts: [...controller.store.snapshot.contexts, { id: "worktree-context" }],
  };
  syncFromStore(controller);

  expect(controller.state.sessionLaunchAutoFocus).toBe(null);
  expect(controller.state.selectedId).toBe("session-new");
  expect(controller.sessionLaunchFinalizedIds.has("launch-1")).toBe(true);
});

test("a diagnostics deep link keeps session details selected while the initial snapshot loads", () => {
  const { controller } = launchController();
  controller.state = createInitialFleetState("sessions", "internal-root");
  controller.store.snapshot.sessionLaunches = [];
  controller.store.loaded = false;
  controller.currentSessions = () => [];
  syncFromStore(controller);
  expect(controller.state.detailMode).toBe("session");
  controller.store.loaded = true;
  controller.currentSessions = () => [{ id: "internal-root", status: "stopped" }];
  syncFromStore(controller);
  expect(controller.state.selectedId).toBe("internal-root");
  expect(controller.state.detailMode).toBe("session");
});

test("reload-recovered launches keep retrying partial store reconciliation without autofocus", async () => {
  const { controller, loadCalls } = launchController();
  controller.state.sessionLaunchOperations = [];
  controller.state.sessionLaunchAutoFocus = null;

  syncFromStore(controller);
  expect(loadCalls()).toBe(1);
  await Promise.resolve();
  await Promise.resolve();

  syncFromStore(controller);
  expect(loadCalls()).toBe(2);

  // Replace the snapshot rather than mutating it in place: the fleet selectors cache on
  // snapshot object identity, so an in-place push is invisible to them until the time
  // bucket rolls. The real store always replaces the snapshot immutably (see emit()), so
  // mutating here would test a state the app never produces.
  controller.store.snapshot = {
    ...controller.store.snapshot,
    contexts: [...controller.store.snapshot.contexts, { id: "worktree-context" }],
  };
  syncFromStore(controller);
  expect(controller.sessionLaunchFinalizedIds.has("launch-1")).toBe(true);
  expect(controller.state.selectedId).toBe("session-old");
  expect(controller.state.detailMode).toBe("compose");
});

test("keeps the launched session selected when state updates are batched", () => {
  const { controller, loadCalls } = launchController({ batched: true });

  syncFromStore(controller);
  controller.flush();
  expect(loadCalls()).toBe(1);
  expect(controller.state.detailMode).toBe("compose");

  // Replace the snapshot rather than mutating it in place: the fleet selectors cache on
  // snapshot object identity, so an in-place push is invisible to them until the time
  // bucket rolls. The real store always replaces the snapshot immutably (see emit()), so
  // mutating here would test a state the app never produces.
  controller.store.snapshot = {
    ...controller.store.snapshot,
    contexts: [...controller.store.snapshot.contexts, { id: "worktree-context" }],
  };
  syncFromStore(controller);
  // Re-observe the same ready snapshot before React commits the first update.
  syncFromStore(controller);
  controller.flush();

  expect(controller.state.selectedId).toBe("session-new");
  expect(controller.state.selectedSessionIds).toEqual(["session-new"]);
  expect(controller.state.sessionSelectionAnchorId).toBe("session-new");
  expect(controller.state.detailMode).toBe("session");
  expect(controller.state.sessionLaunchAutoFocus).toBe(null);
});

test("an edited fresh composer is never hijacked by launch completion", () => {
  const { controller } = launchController();
  // Replace the snapshot rather than mutating it in place: the fleet selectors cache on
  // snapshot object identity, so an in-place push is invisible to them until the time
  // bucket rolls. The real store always replaces the snapshot immutably (see emit()), so
  // mutating here would test a state the app never produces.
  controller.store.snapshot = {
    ...controller.store.snapshot,
    contexts: [...controller.store.snapshot.contexts, { id: "worktree-context" }],
  };
  controller.state.cPrompt = "a newer draft";
  controller.state.cRuntimeMode = "full-access";
  controller.store.snapshot.sessionLaunches[0].effectiveRuntimeMode = "auto";
  controller.store.snapshot.sessionLaunches[0].updatedAt = "2026-09-20T10:00:00.000Z";

  syncFromStore(controller);

  expect(controller.state.detailMode).toBe("compose");
  expect(controller.state.cPrompt).toBe("a newer draft");
  expect(controller.state.cRuntimeMode).toBe("full-access");
  expect(controller.state.selectedId).toBe("session-old");
  expect(controller.sessionLaunchFinalizedIds.has("launch-1")).toBe(true);
});

test("out-of-order older completion cannot replace the newer launched session", () => {
  const sessionA = { id: "session-a", contextId: "ctx-a", status: "progress" };
  const sessionB = { id: "session-b", contextId: "ctx-b", status: "progress" };
  const state: any = {
    ...createInitialFleetState(),
    detailMode: "compose",
    sessionLaunchOperations: [
      captured("launch-a", "host-a", "project-a"),
      captured("launch-b", "host-b", "project-b"),
    ],
  };
  state.sessionLaunchAutoFocus = {
    operationId: "launch-b",
    composerSignature: sessionComposerDraftSignature(state),
  };
  const controller: any = {
    state,
    sessionLaunchReloadRequestedIds: new Set<string>(),
    sessionLaunchReloadAttempts: new Map<string, { revision: string; attempts: number }>(),
    sessionLaunchFinalizedIds: new Set<string>(),
    store: {
      snapshot: {
        sessionLaunches: [
          { id: "launch-a", phase: "queued" },
          { id: "launch-b", phase: "ready", sessionId: "session-b" },
        ],
        contexts: [{ id: "ctx-a" }, { id: "ctx-b" }],
      },
      load: async () => undefined,
    },
    currentSessions: () => [sessionA, sessionB],
    setState(update: any) {
      Object.assign(
        controller.state,
        typeof update === "function" ? update(controller.state) : update,
      );
    },
    syncCanvasFromStore() {},
    nodes: [],
    currentCanvasId: () => "",
    loadSessionReview() {},
  };

  // Newer B finishes first and receives the one eligible auto-focus.
  syncFromStore(controller);
  expect(controller.state.selectedId).toBe("session-b");
  expect(controller.state.detailMode).toBe("session");

  // Older A finishes later. It is finalized for bookkeeping only.
  // Immutable replacement — see the note above on snapshot-identity caching.
  controller.store.snapshot = {
    ...controller.store.snapshot,
    sessionLaunches: [
      { id: "launch-a", phase: "ready", sessionId: "session-a" },
      ...controller.store.snapshot.sessionLaunches.slice(1),
    ],
  };
  syncFromStore(controller);

  expect(controller.state.selectedId).toBe("session-b");
  expect(controller.state.selectedSessionIds).toEqual(["session-b"]);
  expect(controller.sessionLaunchFinalizedIds.has("launch-a")).toBe(true);
});

test("composer retention keeps active launches and only the newest terminal rows", () => {
  const terminalIds = Array.from({ length: 7 }, (_, index) => `terminal-${index + 1}`);
  const state: any = {
    ...createInitialFleetState(),
    sessionLaunchOperations: [captured("active"), ...terminalIds.map((id) => captured(id))],
    sessionLaunchActionPendingIds: ["active", "terminal-1", "terminal-7"],
    sessionLaunchActionErrors: Object.fromEntries(
      ["active", ...terminalIds].map((id) => [id, `${id} error`]),
    ),
  };
  const launches: any[] = [
    { id: "active", phase: "queued", createdAt: "2026-01-01T00:00:00.000Z" },
    ...terminalIds.map((id, index) => ({
      id,
      phase: "ready",
      createdAt: `2026-01-01T00:0${index + 1}:00.000Z`,
      updatedAt: `2026-01-01T00:0${index + 1}:00.000Z`,
    })),
  ];

  const retained = retainedSessionLaunchComposerState(state, launches);

  expect(retained.sessionLaunchOperations.map(({ operationId }) => operationId)).toEqual([
    "active",
    "terminal-3",
    "terminal-4",
    "terminal-5",
    "terminal-6",
    "terminal-7",
  ]);
  expect(retained.sessionLaunchActionPendingIds).toEqual(["active", "terminal-7"]);
  expect(Object.keys(retained.sessionLaunchActionErrors)).toEqual([
    "active",
    "terminal-3",
    "terminal-4",
    "terminal-5",
    "terminal-6",
    "terminal-7",
  ]);
});

// ── the retry is bounded ─────────────────────────────────────────────────────
// The guard around this reload is released in a `finally` so a still-partial
// fleet snapshot cannot suppress a later attempt. That also means a launch whose
// session never resolves re-arms itself on every observation: measured at 102
// whole-fleet reloads in 330s from one watching tab, each a fan-out across every
// host. These pin the budget that stops it, and the condition that revives it.

test("a launch whose session never resolves stops reloading the fleet", async () => {
  const { controller, loadCalls } = launchController();
  controller.state.sessionLaunchOperations = [];
  controller.state.sessionLaunchAutoFocus = null;
  // Frozen: the context this launch needs never appears in the snapshot.
  controller.store.snapshot.sessionLaunches = [
    { id: "launch-1", phase: "ready", sessionId: "session-new", updatedAt: "2026-08-01T00:00:00Z" },
  ];

  for (let attempt = 0; attempt < 10; attempt += 1) {
    syncFromStore(controller);
    await Promise.resolve();
    await Promise.resolve();
  }

  // Bounded, not unbounded — ten observations, three reloads.
  expect(loadCalls()).toBe(3);
});

test("a launch that changes earns a fresh reload budget", async () => {
  const { controller, loadCalls } = launchController();
  controller.state.sessionLaunchOperations = [];
  controller.state.sessionLaunchAutoFocus = null;
  const launchAt = (updatedAt: string) => [
    { id: "launch-1", phase: "ready", sessionId: "session-new", updatedAt },
  ];
  controller.store.snapshot.sessionLaunches = launchAt("2026-08-01T00:00:00Z");

  for (let attempt = 0; attempt < 5; attempt += 1) {
    syncFromStore(controller);
    await Promise.resolve();
    await Promise.resolve();
  }
  expect(loadCalls()).toBe(3);

  // The operation itself moved, so there is genuinely new information and the
  // budget resets rather than leaving the launch permanently abandoned.
  controller.store.snapshot = {
    ...controller.store.snapshot,
    sessionLaunches: launchAt("2026-08-01T00:05:00Z"),
  };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    syncFromStore(controller);
    await Promise.resolve();
    await Promise.resolve();
  }
  expect(loadCalls()).toBe(6);
});

test("a resolved launch never spends its budget at all", async () => {
  const { controller, loadCalls } = launchController();
  controller.state.sessionLaunchOperations = [];
  controller.state.sessionLaunchAutoFocus = null;
  // The context is present from the outset, so the branch is never taken.
  controller.store.snapshot = {
    ...controller.store.snapshot,
    contexts: [...controller.store.snapshot.contexts, { id: "worktree-context" }],
  };

  syncFromStore(controller);
  await Promise.resolve();
  syncFromStore(controller);

  expect(loadCalls()).toBe(0);
  expect(controller.sessionLaunchReloadAttempts.size).toBe(0);
});
