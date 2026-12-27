import { expect, test } from "bun:test";
import type { SessionRecord, WorkspaceCleanupOperation } from "@agent-canvas/shared";
import { cleanupWorkspaceContext } from "./session-controller-methods";

const workspaceCopy = {
  contextId: "copy-1",
  hostId: "mini",
  path: "/tmp/copy-1",
  type: "repo_worktree" as const,
  managedBy: "agent-canvas" as const,
  ownerSessionId: "session-1",
};

const session = (id: string, copies = [workspaceCopy]): SessionRecord => ({
  id,
  hostId: "mini",
  contextId: `${id}-current`,
  runtimeAdapter: "claude-code",
  status: "stopped",
  title: id,
  prompt: "done",
  disposition: "discarded",
  dispositionAt: "2026-08-21T00:05:00.000Z",
  contextSnapshot: {
    contextId: `${id}-current`,
    label: id,
    path: `/tmp/${id}-current`,
    type: "repo_worktree",
    workspaceCopies: copies,
  },
  createdAt: "2026-08-21T00:00:00.000Z",
  updatedAt: "2026-08-21T00:00:00.000Z",
});

function installWindow(confirm: (message: string) => boolean, alert: (message: string) => void) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { confirm, alert },
  });
  return () => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  };
}

test("single-session cleanup protects copies referenced by another session lineage", async () => {
  const alerts: string[] = [];
  const restoreWindow = installWindow(
    () => true,
    (message) => alerts.push(message),
  );
  let fetchCalled = false;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error("cleanup should not be enqueued");
  }) as unknown as typeof fetch;
  try {
    const selected = session("session-1");
    const controller = {
      store: {
        loaded: true,
        snapshot: {
          sessions: [selected, session("session-2")],
          contexts: [],
          workspaceCleanups: [],
        },
        applyDelta: () => undefined,
        load: async () => undefined,
      },
    };

    await cleanupWorkspaceContext(controller, selected.id, selected.contextId);

    expect(fetchCalled).toBe(false);
    expect(alerts[0]).toContain("No Agent Canvas managed workspace copies are eligible");
  } finally {
    globalThis.fetch = previousFetch;
    restoreWindow();
  }
});

test("explicitly supersedes a queued blocker from the previous cleanup intent", async () => {
  const confirmations: string[] = [];
  const restoreWindow = installWindow(
    (message) => {
      confirmations.push(message);
      return true;
    },
    () => undefined,
  );
  const previousFetch = globalThis.fetch;
  const requestBodies: Array<Record<string, unknown>> = [];
  const blocker: WorkspaceCleanupOperation = {
    id: "cleanup-old",
    idempotencyKey: "old-intent",
    contextId: workspaceCopy.contextId,
    hostId: workspaceCopy.hostId,
    repositoryKey: "mini:repo",
    path: workspaceCopy.path,
    phase: "queued",
    message: "Queued under done intent.",
    ownerSessionId: "session-1",
    cleanupIntent: "done",
    cleanupIntentId: "2026-08-21T00:01:00.000Z",
    discardChanges: false,
    attempt: 0,
    createdAt: "2026-08-21T00:00:00.000Z",
    updatedAt: "2026-08-21T00:00:00.000Z",
  };
  globalThis.fetch = (async (_input, init) => {
    requestBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ operation: blocker }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    const selected = session("session-1");
    const controller = {
      store: {
        loaded: true,
        snapshot: {
          sessions: [selected],
          contexts: [],
          workspaceCleanups: [blocker],
        },
        applyDelta: () => undefined,
        load: async () => undefined,
      },
    };

    await cleanupWorkspaceContext(controller, selected.id, selected.contextId);

    expect(confirmations[0]).toContain("supersede 1 queued removal request");
    expect(requestBodies).toHaveLength(1);
    expect(requestBodies[0]?.cleanupIntent).toBe("discarded");
    expect(requestBodies[0]?.cleanupIntentId).toBe(selected.dispositionAt);
    expect(requestBodies[0]?.supersedeOperationId).toBe(blocker.id);
  } finally {
    globalThis.fetch = previousFetch;
    restoreWindow();
  }
});
