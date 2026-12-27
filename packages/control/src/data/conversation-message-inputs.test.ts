import { expect, test } from "bun:test";
import type { ConversationSubmission, RuntimeEvent } from "@agent-canvas/shared";
import { withConversationMessageInputs } from "./conversation-message-inputs";
import { deriveSessionTimeline } from "./session-timeline-model";
import { compactLiveConversationEvent } from "./conversation-history";
test("sent attachments and context bind to submission or acknowledged native turn, never equal text", () => {
  const base = deriveSessionTimeline([]);
  const input = {
    text: "same",
    attachments: [
      {
        id: "image",
        type: "image" as const,
        url: "/api/conversation/drafts/claimed/attachments/image",
      },
    ],
    contexts: [{ id: "context", kind: "file" as const, label: "@greet.ts" }],
  };
  const submission: ConversationSubmission = {
    id: "submission",
    sessionId: "session",
    providerTurnId: "turn",
    input,
    state: "sent",
    createdAt: "now",
    updatedAt: "now",
  };
  const model = withConversationMessageInputs(
    {
      ...base,
      entries: [
        { kind: "message", role: "user", text: "same", submissionId: "submission" },
        { kind: "message", role: "user", text: "same", turnId: "turn", itemId: "user:turn" },
        { kind: "message", role: "user", text: "same", turnId: "other" },
        { kind: "message", role: "assistant", text: "same", submissionId: "submission" },
      ],
    },
    [submission],
  );
  expect(model.entries[0]).toMatchObject({
    input: {
      contexts: input.contexts,
      attachments: [{ url: "/api/sessions/session/conversation/attachments/image" }],
    },
  });
  expect(model.entries[1]).toHaveProperty("input");
  expect(model.entries[2]).not.toHaveProperty("input");
  expect(model.entries[3]).not.toHaveProperty("input");
  const projected = withConversationMessageInputs(model, [submission]);
  expect(projected.entries[0].kind === "message" && projected.entries[0].input).toBe(
    model.entries[0].kind === "message" && model.entries[0].input,
  );
  const nativeEcho = withConversationMessageInputs(
    {
      ...base,
      entries: [
        {
          kind: "message",
          role: "user",
          text: "same\nProvider attachment path instructions",
          submissionId: "submission",
        },
      ],
    },
    [submission],
  );
  expect(nativeEcho.entries[0]).toMatchObject({ text: "same" });
});

test("active-turn answers keep their own text while the original prompt retains rich input", () => {
  const submission: ConversationSubmission = {
    id: "submission",
    sessionId: "session",
    providerTurnId: "turn",
    input: {
      text: "original prompt",
      contexts: [{ id: "file", kind: "file", label: "@greet.ts" }],
    },
    state: "sent",
    createdAt: "now",
    updatedAt: "now",
  };
  const envelope = {
    sessionId: "session",
    providerInstanceId: "codex",
    providerKind: "codex-cli",
    timestamp: "now",
    threadId: "thread",
    turnId: "turn",
    type: "message_chunk",
    role: "user",
    contentMode: "snapshot",
  } as const;
  const events: RuntimeEvent[] = [
    {
      ...envelope,
      itemId: "user:turn",
      streamId: "user:turn",
      text: "original prompt with native context",
    },
    {
      ...envelope,
      itemId: "user:turn",
      streamId: "user:turn",
      nativeItemId: "native-initial",
      submissionId: "submission",
      text: "original prompt with native context",
    },
    {
      ...envelope,
      itemId: "native-answer",
      nativeItemId: "native-answer",
      text: "answer accepted",
    },
    { ...envelope, itemId: "native-repeat", text: "original prompt" },
    {
      ...envelope,
      itemId: "user:turn",
      parentThreadId: "thread",
      threadId: "child",
      text: "child prompt",
    },
  ];
  const model = withConversationMessageInputs(deriveSessionTimeline(events), [submission]);
  expect(model.entries).toHaveLength(4);
  expect(model.entries[0]).toMatchObject({
    text: "original prompt",
    nativeItemId: "native-initial",
    submissionId: "submission",
    input: submission.input,
  });
  expect(model.entries[1]).toMatchObject({ text: "answer accepted", itemId: "native-answer" });
  expect(model.entries[2]).toMatchObject({ text: "original prompt", itemId: "native-repeat" });
  expect(model.entries[3]).toMatchObject({ text: "child prompt" });
  for (const entry of model.entries.slice(1)) expect(entry).not.toHaveProperty("input");
});

test("turn identity alone and an unknown explicit submission never borrow original input", () => {
  const submission: ConversationSubmission = {
    id: "submission",
    sessionId: "session",
    providerTurnId: "turn",
    input: { text: "original" },
    state: "sent",
    createdAt: "now",
    updatedAt: "now",
  };
  const model = withConversationMessageInputs(
    {
      ...deriveSessionTimeline([]),
      entries: [
        { kind: "message", role: "user", turnId: "turn", text: "resumed answer" },
        {
          kind: "message",
          role: "user",
          turnId: "turn",
          itemId: "user:turn",
          submissionId: "different",
          text: "uncorrelated",
        },
      ],
    },
    [submission],
  );
  expect(model.entries.map((entry) => entry.kind === "message" && entry.text)).toEqual([
    "resumed answer",
    "uncorrelated",
  ]);
  expect(model.entries.every((entry) => !("input" in entry))).toBe(true);
});

test("live compaction retains native and submission identities on later projection-only snapshots", () => {
  const event: RuntimeEvent = {
    sessionId: "session",
    providerInstanceId: "codex",
    providerKind: "codex-cli",
    timestamp: "now",
    threadId: "thread",
    turnId: "turn",
    type: "message_chunk",
    role: "user",
    contentMode: "snapshot",
    itemId: "user:turn",
    nativeItemId: "native-initial",
    submissionId: "initial-submission",
    text: "prompt",
  };
  const { nativeItemId: _, submissionId: _submission, ...projectionOnly } = event;
  const first = compactLiveConversationEvent(undefined, { sequence: 1, event });
  const compacted = compactLiveConversationEvent(first, { sequence: 2, event: projectionOnly });
  expect(compacted.event).toMatchObject({
    itemId: "user:turn",
    nativeItemId: "native-initial",
    submissionId: "initial-submission",
    text: "prompt",
  });
  expect(compacted.firstSequence).toBe(1);
});

test("multiple submissions bound to one turn require exact submission identity", () => {
  const original: ConversationSubmission = {
    id: "original",
    sessionId: "session",
    providerTurnId: "turn",
    input: { text: "original prompt" },
    state: "sent",
    createdAt: "now",
    updatedAt: "now",
  };
  const steer: ConversationSubmission = {
    ...original,
    id: "steer",
    input: { text: "later steer" },
  };
  for (const submissions of [
    [original, steer],
    [steer, original],
  ]) {
    const model = withConversationMessageInputs(
      {
        ...deriveSessionTimeline([]),
        entries: [
          {
            kind: "message",
            role: "user",
            turnId: "turn",
            itemId: "user:turn",
            text: "unmatched native prompt",
          },
          {
            kind: "message",
            role: "user",
            turnId: "turn",
            itemId: "user:turn",
            submissionId: "original",
            text: "native prompt with context",
          },
          {
            kind: "message",
            role: "user",
            turnId: "turn",
            itemId: "native-steer",
            submissionId: "steer",
            text: "native steer with context",
          },
        ],
      },
      submissions,
    );
    expect(model.entries[0]).toMatchObject({ text: "unmatched native prompt" });
    expect(model.entries[0]).not.toHaveProperty("input");
    expect(model.entries[1]).toMatchObject({ text: "original prompt", input: original.input });
    expect(model.entries[2]).toMatchObject({ text: "later steer", input: steer.input });
  }
});
