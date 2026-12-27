import { strict as assert } from "node:assert";
import test from "node:test";
import type { SessionRecord } from "@agent-canvas/shared";
import { restartSessionAction } from "./session-actions";

function session(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "session-1",
    hostId: "host-1",
    contextId: "context-1",
    runtimeAdapter: "claude-code",
    status: "needs_attention",
    title: "Retry me",
    prompt: "retry the original task",
    createdAt: "2026-07-20T00:00:00.000Z",
    updatedAt: "2026-07-20T00:00:00.000Z",
    runtimeAttachment: {
      state: "detached",
      backend: "rmux",
      recoverable: true,
      reason: "daemon restarted",
    },
    ...overrides,
  };
}

test("restart resumes a detached session in place without resubmitting a prompt", async () => {
  const record = session();
  const calls: string[] = [];
  const appliedSessions: SessionRecord[] = [];
  let reloads = 0;

  await restartSessionAction({
    sessionId: record.id,
    storeLoaded: true,
    sessions: [record],
    applySession: (value) => appliedSessions.push(value),
    reloadStore: async () => {
      reloads += 1;
    },
    alertUser: () => assert.fail("unexpected alert"),
    confirmUser: () => assert.fail("unexpected confirm"),
    resume: async (id) => {
      calls.push(id);
      return {
        session: { ...record, status: "running" },
      };
    },
  });

  assert.deepEqual(calls, [record.id]);
  assert.equal(appliedSessions[0]?.id, record.id);
  assert.equal(reloads, 1);
});

test("restart refuses to send the original prompt into an attached live terminal", async () => {
  const record = session({
    runtimeAttachment: { state: "attached", backend: "rmux-control", recoverable: true },
  });
  const alerts: string[] = [];
  let followedUp = false;

  await restartSessionAction({
    sessionId: record.id,
    storeLoaded: true,
    sessions: [record],
    applySession: () => {},
    reloadStore: async () => {},
    alertUser: (message) => alerts.push(message),
    confirmUser: () => assert.fail("unexpected confirm"),
    resume: async () => {
      followedUp = true;
      throw new Error("should not run");
    },
  });

  assert.equal(followedUp, false);
  assert.deepEqual(alerts, ["Only a recoverable detached session can be resumed in place."]);
});

function gone(message: string) {
  return Object.assign(new Error(message), { status: 410 });
}

test("a resume refused for a missing workspace offers to rebuild it, then resumes", async () => {
  const record = session();
  const confirmations: string[] = [];
  const alerts: string[] = [];
  const reprovisioned: string[] = [];
  let resumeAttempts = 0;

  await restartSessionAction({
    sessionId: record.id,
    storeLoaded: true,
    sessions: [record],
    applySession: () => {},
    reloadStore: async () => {},
    alertUser: (message) => alerts.push(message),
    confirmUser: (message) => {
      confirmations.push(message);
      return true;
    },
    resume: async () => {
      resumeAttempts += 1;
      if (resumeAttempts === 1) throw gone("Session workspace no longer exists: /repo/worktrees/x");
      return { session: { ...record, status: "running" } };
    },
    reprovisionWorkspace: async (id) => {
      reprovisioned.push(id);
      return {
        session: record,
        workspace: { path: "/repo/worktrees/x", branch: "agent-canvas/x", reattached: true },
      };
    },
  });

  assert.deepEqual(reprovisioned, [record.id]);
  assert.equal(resumeAttempts, 2);
  assert.match(confirmations[0] ?? "", /Session workspace no longer exists/u);
  // A clean reattach is the expected case and says nothing extra.
  assert.deepEqual(alerts, []);
});

test("declining the rebuild leaves the workspace and the session alone", async () => {
  const record = session();
  let reprovisions = 0;
  let resumeAttempts = 0;

  await restartSessionAction({
    sessionId: record.id,
    storeLoaded: true,
    sessions: [record],
    applySession: () => {},
    reloadStore: async () => {},
    alertUser: () => assert.fail("unexpected alert"),
    confirmUser: async () => false,
    resume: async () => {
      resumeAttempts += 1;
      throw gone("Session workspace no longer exists: /repo/worktrees/x");
    },
    reprovisionWorkspace: async () => {
      reprovisions += 1;
      throw new Error("should not run");
    },
  });

  assert.equal(reprovisions, 0);
  assert.equal(resumeAttempts, 1);
});

test("a branch that did not survive is reported instead of passing as recovered work", async () => {
  const record = session();
  const alerts: string[] = [];

  await restartSessionAction({
    sessionId: record.id,
    storeLoaded: true,
    sessions: [record],
    applySession: () => {},
    reloadStore: async () => {},
    alertUser: (message) => alerts.push(message),
    confirmUser: () => true,
    resume: async () => {
      if (!alerts.length) throw gone("Session workspace no longer exists: /repo/worktrees/x");
      return { session: record };
    },
    reprovisionWorkspace: async () => ({
      session: record,
      workspace: {
        path: "/repo/worktrees/x",
        branch: "agent-canvas/x",
        reattached: false,
        branchedFrom: "main",
      },
    }),
  });

  assert.match(alerts[0] ?? "", /recreated from main/u);
});

test("a resume refused for any other reason is reported, not rebuilt", async () => {
  const record = session();
  const alerts: string[] = [];
  let reprovisions = 0;

  await restartSessionAction({
    sessionId: record.id,
    storeLoaded: true,
    sessions: [record],
    applySession: () => {},
    reloadStore: async () => {},
    alertUser: (message) => alerts.push(message),
    confirmUser: () => assert.fail("unexpected confirm"),
    resume: async () => {
      throw Object.assign(new Error("Session resume is not permitted."), { status: 403 });
    },
    reprovisionWorkspace: async () => {
      reprovisions += 1;
      throw new Error("should not run");
    },
  });

  assert.equal(reprovisions, 0);
  assert.match(alerts[0] ?? "", /resuming the session failed/u);
});
