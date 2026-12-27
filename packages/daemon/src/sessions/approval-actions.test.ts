import { describe, expect, test } from "bun:test";
import type { SessionRecord } from "@agent-canvas/shared";
import { createSessionApprovalActions } from "./approval-actions";

function sessionRecord(): SessionRecord {
  return {
    id: "session-1",
    hostId: "host-1",
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "needs_attention",
    title: "Test session",
    prompt: "do a thing",
    createdAt: "2026-07-05T00:00:00.000Z",
    updatedAt: "2026-07-05T00:00:00.000Z",
  };
}

type ApprovalCall = { session: SessionRecord; requestId: string; decision: string; note?: string };
type UserInputCall = { session: SessionRecord; requestId: string; text: string };

function buildActions(session: SessionRecord | undefined) {
  const approvalCalls: ApprovalCall[] = [];
  const userInputCalls: UserInputCall[] = [];
  const statusCalls: string[] = [];
  const resolvedSessions: string[] = [];
  const sessions = new Map<string, SessionRecord>();
  if (session) sessions.set(session.id, session);
  const actions = createSessionApprovalActions({
    getSession: (id) => sessions.get(id),
    remoteHostForSession: async () => null,
    fetchSignedJson: async () => {
      throw new Error("remote path should not be reached in these tests");
    },
    assertLocalWritable: () => {},
    assertHostWritable: () => {},

    approvalLifecycle: async (s, request) => {
      approvalCalls.push({ session: s, ...request });
      return {
        approvalId: request.approvalId!,
        bindingId: request.bindingId!,
        sessionId: s.id,
        providerInstanceId: "codex",
        providerKind: "codex-cli",
        requestId: request.requestId,
        tool: "write",
        requestedAt: s.createdAt,
        sequence: 2,
        state: "resolved",
        decision: request.decision,
        actionId: request.actionId,
      };
    },
    respondToUserInputRuntime: (s, requestId, text) => {
      userInputCalls.push({ session: s, requestId, text });
    },
  });
  return { actions, approvalCalls, userInputCalls, statusCalls, resolvedSessions };
}

describe("session approval actions -> providerService", () => {
  test("respondToApproval calls the provider with session, requestId, decision and note", async () => {
    const session = sessionRecord();
    const { actions, approvalCalls, statusCalls, resolvedSessions } = buildActions(session);

    const response = await actions.respondToApproval("session-1", {
      requestId: "ar-1",
      approvalId: "occurrence-1",
      bindingId: "connection-1",
      actionId: "action-1",
      decision: "allow",
      note: "looks safe",
    });

    expect(approvalCalls).toHaveLength(1);
    expect(approvalCalls[0]!.session).toBe(session);
    expect(approvalCalls[0]!.requestId).toBe("ar-1");
    expect(approvalCalls[0]!.decision).toBe("allow");
    expect(approvalCalls[0]!.note).toBe("looks safe");
    expect(response.approval?.state).toBe("resolved");
    expect(response.session.status).toBe("needs_attention");
    expect(statusCalls).toEqual([]);
    expect(resolvedSessions).toEqual([]);
  });

  test("respondToUserInput calls the provider with session, requestId and text", async () => {
    const session = sessionRecord();
    const { actions, userInputCalls, statusCalls, resolvedSessions } = buildActions(session);

    const response = await actions.respondToUserInput("session-1", {
      requestId: "ui-1",
      text: "main",
    });

    expect(userInputCalls).toHaveLength(1);
    expect(userInputCalls[0]!.session).toBe(session);
    expect(userInputCalls[0]!.requestId).toBe("ui-1");
    expect(userInputCalls[0]!.text).toBe("main");
    expect(response.session.status).toBe("needs_attention");
    expect(statusCalls).toEqual([]);
    expect(resolvedSessions).toEqual([]);
  });

  test("respondToApproval rejects a blank requestId (400) without calling the provider", async () => {
    const { actions, approvalCalls } = buildActions(sessionRecord());
    await expect(
      actions.respondToApproval("session-1", { requestId: "  ", decision: "allow" }),
    ).rejects.toMatchObject({ status: 400 });
    expect(approvalCalls).toHaveLength(0);
  });

  test("respondToApproval rejects an invalid decision (400)", async () => {
    const { actions, approvalCalls } = buildActions(sessionRecord());
    await expect(
      actions.respondToApproval("session-1", {
        requestId: "ar-1",
        // deliberately invalid decision
        decision: "maybe" as "allow",
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(approvalCalls).toHaveLength(0);
  });

  test("respondToApproval on an unknown local session forwards to no remote host (404)", async () => {
    // getSession miss AND remoteHostForSession null -> 404.
    const { actions } = buildActions(undefined);
    await expect(
      actions.respondToApproval("missing", { requestId: "ar-1", decision: "allow" }),
    ).rejects.toMatchObject({ status: 404 });
  });

  test("respondToUserInput rejects empty text (400)", async () => {
    const { actions, userInputCalls } = buildActions(sessionRecord());
    await expect(
      actions.respondToUserInput("session-1", { requestId: "ui-1", text: "" }),
    ).rejects.toMatchObject({ status: 400 });
    expect(userInputCalls).toHaveLength(0);
  });
});
