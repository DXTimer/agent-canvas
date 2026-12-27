import type { RuntimeEvent, RuntimeUserInputResponse } from "@agent-canvas/shared";
import type { SchemaDatabase } from "../db/migrations";
import { createHash } from "node:crypto";

export type ConversationAnswerIntent = {
  sessionId: string;
  requestId: string;
  response: RuntimeUserInputResponse;
  fingerprint?: string;
  identity?: Partial<
    Pick<
      RuntimeEvent,
      | "threadId"
      | "turnId"
      | "itemId"
      | "parentThreadId"
      | "parentTurnId"
      | "providerInstanceId"
      | "runtimeGenerationId"
    >
  >;
};
type StoredAnswer = {
  requestId?: string;
  response: RuntimeUserInputResponse;
  identity?: ConversationAnswerIntent["identity"];
};
function answerKey(requestId: string, identity?: ConversationAnswerIntent["identity"]): string {
  return identity?.runtimeGenerationId
    ? JSON.stringify([
        identity.providerInstanceId ?? "",
        identity.runtimeGenerationId,
        identity.threadId ?? "",
        identity.parentThreadId ?? "",
        requestId,
      ])
    : requestId;
}
function readStored(value: string): StoredAnswer {
  const parsed = JSON.parse(value) as StoredAnswer | RuntimeUserInputResponse;
  return "response" in parsed ? parsed : { response: parsed };
}

/** Await this write before native dispatch, which may resolve the question synchronously. */
export function saveConversationAnswer(
  db: Pick<SchemaDatabase, "prepare">,
  intent: ConversationAnswerIntent,
): RuntimeUserInputResponse {
  const fingerprint =
    intent.fingerprint ??
    createHash("sha256")
      .update(JSON.stringify({ ...intent.response, answeredAt: undefined }))
      .digest("hex");
  const previous = db
    .prepare(
      "SELECT intent_hash,response_json FROM conversation_answers WHERE session_id=? AND request_id=?",
    )
    .get(intent.sessionId, answerKey(intent.requestId, intent.identity)) as
    | { intent_hash: string; response_json: string }
    | undefined;
  if (previous) {
    if (previous.intent_hash !== fingerprint)
      throw new Error(
        "This question already has a submitted answer. Retry the same answer while its outcome is checked.",
      );
    return readStored(previous.response_json).response;
  }
  db.prepare(
    "INSERT INTO conversation_answers(session_id,request_id,intent_hash,response_json) VALUES (?,?,?,?)",
  ).run(
    intent.sessionId,
    answerKey(intent.requestId, intent.identity),
    fingerprint,
    JSON.stringify({
      requestId: intent.requestId,
      response: intent.response,
      identity: intent.identity,
    }),
  );
  return intent.response;
}

export function conversationAnswer(
  db: Pick<SchemaDatabase, "prepare">,
  sessionId: string,
  requestId: string,
  identity?: ConversationAnswerIntent["identity"],
): RuntimeUserInputResponse | undefined {
  let row = db
    .prepare("SELECT response_json FROM conversation_answers WHERE session_id=? AND request_id=?")
    .get(sessionId, answerKey(requestId, identity)) as { response_json: string } | undefined;
  if (!row && identity?.runtimeGenerationId && identity.threadId === undefined) {
    const matches = db
      .prepare(
        `SELECT response_json FROM conversation_answers WHERE session_id=?
      AND json_extract(response_json, '$.requestId')=?
      AND json_extract(response_json, '$.identity.runtimeGenerationId')=?
      AND (? IS NULL OR json_extract(response_json, '$.identity.providerInstanceId')=?) LIMIT 2`,
      )
      .all(
        sessionId,
        requestId,
        identity.runtimeGenerationId,
        identity.providerInstanceId ?? null,
        identity.providerInstanceId ?? null,
      ) as { response_json: string }[];
    if (matches.length === 1) row = matches[0];
  }
  return row ? readStored(row.response_json).response : undefined;
}

/** A bare provider acknowledgement is enriched by exact session/request identity. */
export function enrichConversationAnswerResolution(
  db: Pick<SchemaDatabase, "prepare">,
  event: Extract<RuntimeEvent, { type: "user_input_resolved" }>,
): Extract<RuntimeEvent, { type: "user_input_resolved" }>;
export function enrichConversationAnswerResolution(
  db: Pick<SchemaDatabase, "prepare">,
  event: RuntimeEvent,
): RuntimeEvent;
export function enrichConversationAnswerResolution(
  db: Pick<SchemaDatabase, "prepare">,
  event: RuntimeEvent,
): RuntimeEvent {
  if (event.type !== "user_input_resolved") return event;
  const row = db
    .prepare("SELECT response_json FROM conversation_answers WHERE session_id=? AND request_id=?")
    .get(event.sessionId, answerKey(event.requestId, event)) as
    | { response_json: string }
    | undefined;
  if (!row) return event;
  const stored = readStored(row.response_json);
  for (const key of [
    "providerInstanceId",
    "runtimeGenerationId",
    "threadId",
    "parentThreadId",
  ] as const) {
    if (stored.identity?.[key] && event[key] && stored.identity[key] !== event[key]) return event;
  }
  // A proven child acknowledgement must never borrow a saved root identity.
  if (event.parentThreadId && event.parentThreadId !== stored.identity?.parentThreadId)
    return event;
  return { ...event, ...stored.identity, response: stored.response };
}
