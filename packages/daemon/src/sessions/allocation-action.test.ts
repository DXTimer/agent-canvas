import { expect, test } from "bun:test";
import type { SessionLaunchProgressReport, SessionRecord } from "@agent-canvas/shared";
import { createSessionAllocationAction } from "./allocation-action";

const session = (status: SessionRecord["status"] = "needs_attention"): SessionRecord =>
  ({
    id: "reserved-1",
    hostId: "host-2",
    contextId: "context-1",
    runtimeAdapter: "claude-code",
    status,
    title: "Existing session",
    prompt: "Do the work",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }) as SessionRecord;

const allocate = (overrides: Partial<Parameters<typeof createSessionAllocationAction>[0]> = {}) =>
  createSessionAllocationAction({
    getSession: () => undefined,
    getInFlight: () => undefined,
    assertLocalWritable: () => undefined,
    assertRuntimeAllowed: () => undefined,
    runtimeImplemented: () => true,
    ...overrides,
  });

test("a free reserved id on a writable host is available", () => {
  const result = allocate()({ reservedSessionId: "reserved-1", runtimeAdapter: "claude-code" });
  expect(result).toEqual({ verdict: "available" });
});

test("an id the host already owns comes back as occupied with the session", () => {
  const existing = session();
  const result = allocate({ getSession: () => existing })({
    reservedSessionId: "reserved-1",
    runtimeAdapter: "claude-code",
  });
  expect(result.verdict).toBe("occupied");
  expect(result.session).toBe(existing);
  expect(result.reason).toContain("needs_attention");
});

test("occupancy is reported before any policy gate, so an adoptable session is never refused", () => {
  // A host that has since gone read-only still owns the session it started, and
  // the caller's next move is to adopt it rather than to start anything.
  const result = allocate({
    getSession: () => session(),
    assertLocalWritable: () => {
      throw new Error("Host is read-only: Session start is not permitted.");
    },
  })({ reservedSessionId: "reserved-1", runtimeAdapter: "claude-code" });
  expect(result.verdict).toBe("occupied");
});

test("a read-only host refuses and carries its own reason", () => {
  const result = allocate({
    assertLocalWritable: () => {
      throw new Error("Host is read-only: Session start is not permitted.");
    },
  })({ reservedSessionId: "reserved-1", runtimeAdapter: "claude-code" });
  expect(result).toEqual({
    verdict: "refused",
    reason: "Host is read-only: Session start is not permitted.",
  });
});

test("a runtime the host does not implement refuses by name", () => {
  const result = allocate({ runtimeImplemented: () => false })({
    reservedSessionId: "reserved-1",
    runtimeAdapter: "claude-code",
  });
  expect(result.verdict).toBe("refused");
  expect(result.reason).toContain("claude-code");
});

test("a runtime the host disallows refuses with the policy message", () => {
  const result = allocate({
    assertRuntimeAllowed: () => {
      throw new Error("Runtime adapter is not allowed on this host: claude-code");
    },
  })({ reservedSessionId: "reserved-1", runtimeAdapter: "claude-code" });
  expect(result).toEqual({
    verdict: "refused",
    reason: "Runtime adapter is not allowed on this host: claude-code",
  });
});

test("a missing reserved id is a request error, not a verdict", () => {
  expect(() => allocate()({ reservedSessionId: "  ", runtimeAdapter: "claude-code" })).toThrow(
    "reservedSessionId is required.",
  );
});

test("a create running right now reports in_progress with the host's phase", () => {
  const progress: SessionLaunchProgressReport = {
    phase: "provisioning_worktree",
    message: "Provisioning the worktree with wt…",
    startedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:01:00.000Z",
  };
  const result = allocate({ getInFlight: () => progress })({
    reservedSessionId: "reserved-1",
    runtimeAdapter: "claude-code",
  });
  expect(result.verdict).toBe("in_progress");
  expect(result.progress).toBe(progress);
});

test("a running create outranks an existing row, so a waiting caller is never told to adopt early", () => {
  // The session row appears near the end of a create. If both are somehow true,
  // the honest answer for a caller still waiting on the request is "working".
  const result = allocate({
    getInFlight: () => ({
      phase: "starting_runtime",
      message: "Starting the agent runtime…",
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:30.000Z",
    }),
    getSession: () => session(),
  })({ reservedSessionId: "reserved-1", runtimeAdapter: "claude-code" });
  expect(result.verdict).toBe("in_progress");
});
