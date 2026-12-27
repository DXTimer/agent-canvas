import { expect, test } from "bun:test";
import type { ConversationSubmission, SessionRecord } from "@agent-canvas/shared";
import { hasUnsettledConversationStop } from "./stopped-conversation-guard";

const session: SessionRecord = {
  id: "retained-session",
  hostId: "local",
  contextId: "context",
  runtimeAdapter: "codex-cli",
  status: "stopped",
  title: "Retained session",
  prompt: "Original prompt",
  createdAt: "2026-09-22T14:00:00Z",
  updatedAt: "2026-09-22T16:00:00Z",
  stoppedAt: "2026-09-22T15:00:00Z",
};
const submission = (
  createdAt: string,
  state: ConversationSubmission["state"] = "queued",
): ConversationSubmission => ({
  id: "follow-up",
  sessionId: session.id,
  input: { text: "Continue" },
  state,
  createdAt,
  updatedAt: createdAt,
});

test("post-stop input does not prevent restoring the draft or explicitly resuming", () => {
  expect(
    hasUnsettledConversationStop(session, undefined, [submission("2026-09-23T04:00:00Z")]),
  ).toBe(false);
  expect(
    hasUnsettledConversationStop(session, undefined, [submission("2026-09-22T15:30:00Z")]),
  ).toBe(false);
});

test("unfinished pre-stop work and unknown ordering still fence new input", () => {
  expect(hasUnsettledConversationStop(session, "native-turn", [])).toBe(true);
  expect(hasUnsettledConversationStop(session, undefined, [submission(session.createdAt)])).toBe(
    true,
  );
  expect(hasUnsettledConversationStop(session, undefined, [submission(session.stoppedAt!)])).toBe(
    true,
  );
  expect(hasUnsettledConversationStop(session, undefined, [submission("unknown")])).toBe(true);
  expect(
    hasUnsettledConversationStop({ ...session, stoppedAt: "unknown" }, undefined, [
      submission(session.updatedAt),
    ]),
  ).toBe(true);
});

test("cancelled input and running sessions do not imply an unfinished stop", () => {
  expect(
    hasUnsettledConversationStop(session, undefined, [submission(session.createdAt, "cancelled")]),
  ).toBe(false);
  expect(
    hasUnsettledConversationStop({ ...session, status: "running" }, "native-turn", [
      submission(session.createdAt),
    ]),
  ).toBe(false);
  expect(hasUnsettledConversationStop(undefined, undefined, [])).toBe(false);
});

test("Maestro may explicitly resume its preserved queue only after the active turn is reconciled", () => {
  const maestro = { ...session, role: "maestro" as const };
  expect(hasUnsettledConversationStop(maestro, undefined, [submission(session.createdAt)])).toBe(
    false,
  );
  expect(
    hasUnsettledConversationStop(maestro, "uncertain-native-turn", [submission(session.createdAt)]),
  ).toBe(true);
});
