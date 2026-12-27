import { expect, test } from "bun:test";
import { deriveSessionBucket } from "./session-buckets";
import type { AttentionItemRecord, SessionRecord } from "./sessions";

test("a current approval is needs input while its tool is still in progress", () => {
  const timestamp = "2026-09-09T10:43:46.917Z";
  const session: SessionRecord = {
    id: "worker",
    hostId: "local",
    contextId: "workspace",
    runtimeAdapter: "codex-cli",
    status: "needs_attention",
    title: "Read README",
    prompt: "Read README",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const approval: AttentionItemRecord = {
    id: "approval",
    sessionId: session.id,
    hostId: "local",
    type: "approval_needed",
    severity: "normal",
    title: "Approve reading repository guidance",
    state: "open",
    createdAt: timestamp,
  };
  const tool = {
    sessionId: session.id,
    type: "tool_call",
    toolCallId: "read",
    status: "in_progress" as const,
    timestamp,
  };
  expect(
    deriveSessionBucket(session, [approval], undefined, Date.parse(timestamp), [], [tool]),
  ).toBe("input");
  expect(
    deriveSessionBucket(
      session,
      [{ ...approval, state: "resolved" }],
      undefined,
      Date.parse(timestamp),
      [],
      [tool],
    ),
  ).toBe("progress");
});
