import {
  CONVERSATION_PROTOCOL_VERSION,
  type ConversationAttachment,
  type ConversationPage,
  type ConversationSubmission,
  type ProviderCatalog,
  type RuntimeEvent,
} from "@agent-canvas/shared";
import type { SchemaDatabase } from "../db/migrations";
import {
  retainConversationEvent,
  retainedConversationEvent,
  preserveReferencedReply,
  conversationEventFromRow,
  CONVERSATION_EVENT_COLUMNS,
  CONVERSATION_REPLY_JOIN,
} from "./conversation-history-policy";

import { retainToolOutput } from "./conversation-tool-output";

type ItemRow = { first_sequence: number; last_sequence: number; event_json: string };

/** Native requests are scoped to their connection and ancestry, never their text. */
export function conversationQuestionIdentity(event: RuntimeEvent): string {
  return event.runtimeGenerationId
    ? JSON.stringify([
        event.providerInstanceId,
        event.runtimeGenerationId,
        event.threadId ?? "",
        event.parentThreadId ?? "",
        "requestId" in event ? event.requestId : "",
      ])
    : "requestId" in event
      ? event.requestId
      : "";
}

function identity(event: RuntimeEvent, sequence: number): string {
  const scope = JSON.stringify([event.threadId ?? "", event.turnId ?? ""]);
  if (event.type === "hook_activity")
    return `hook:${JSON.stringify([event.threadId ?? "", event.hookId])}`;
  if (event.type === "message_chunk" && event.itemId)
    return `${scope}:message:${JSON.stringify([event.itemId, event.role, event.streamId ?? ""])}`;
  if (event.type === "tool_call") return `${scope}:tool:${event.toolCallId}`;
  if (event.type === "file_changed" && event.itemId)
    return `${scope}:file:${event.itemId}:${event.path}`;
  if (event.type === "turn_diff") return `${scope}:diff`;
  if (event.type === "provider_catalog") return "catalog";
  if (event.type === "user_input_request") return `question:${conversationQuestionIdentity(event)}`;
  if (event.type === "user_input_resolved")
    return `question-resolution:${conversationQuestionIdentity(event)}`;
  if (event.type === "turn_started" || event.type === "turn_finished")
    return `${scope}:${event.type}`;
  return `event:${sequence}`;
}

/** A final snapshot replaces deltas, including an explicitly empty snapshot. */
export function mergeConversationItem(
  previous: RuntimeEvent | undefined,
  event: RuntimeEvent,
): RuntimeEvent {
  if (event.type === "message_chunk" && event.itemId) {
    const old = previous?.type === "message_chunk" ? previous : undefined;
    const prefix = old?.text ?? "";
    const messagePhase = event.messagePhase ?? old?.messagePhase;
    return {
      ...event,
      ...(messagePhase ? { messagePhase } : {}),
      ...((event.nativeItemId ?? previous?.nativeItemId)
        ? { nativeItemId: event.nativeItemId ?? previous?.nativeItemId }
        : {}),
      ...((event.submissionId ?? previous?.submissionId)
        ? { submissionId: event.submissionId ?? previous?.submissionId }
        : {}),
      text: event.contentMode !== "snapshot" ? prefix + event.text : event.text,
      contentMode: "snapshot",
    };
  }
  if (event.type === "tool_call") {
    const old = previous?.type === "tool_call" ? previous : undefined;
    const output =
      event.outputMode === "delta"
        ? (typeof old?.output === "string" ? old.output : "") +
          (typeof event.output === "string" ? event.output : "")
        : (event.output ?? old?.output);
    return {
      ...old,
      ...event,
      name: event.name || old?.name || "tool",
      input: event.input ?? old?.input,
      output,
      outputMode: "snapshot",
    };
  }
  return event;
}

/** Runs in the worker transaction assigning the sequence, before live-log pruning. */
export function projectConversationEvent(
  db: Pick<SchemaDatabase, "prepare">,
  event: RuntimeEvent,
  sequence: number,
  allowLifecycle = true,
): RuntimeEvent {
  db.prepare(
    `INSERT INTO conversation_state(session_id, last_sequence) VALUES (?, ?)
    ON CONFLICT(session_id) DO UPDATE SET last_sequence = excluded.last_sequence
      WHERE conversation_state.last_sequence < excluded.last_sequence`,
  ).run(event.sessionId, sequence);
  if (event.eventId) {
    const receiptId = event.runtimeGenerationId
      ? JSON.stringify([event.providerInstanceId, event.runtimeGenerationId, event.eventId])
      : event.eventId;
    const prior = db
      .prepare(
        "SELECT sequence FROM conversation_event_receipts WHERE session_id = ? AND event_id = ?",
      )
      .get(event.sessionId, receiptId);
    if (prior) {
      if (event.type !== "tool_call") return event;
      const retained = db
        .prepare("SELECT event_json FROM conversation_items WHERE session_id = ? AND item_key = ?")
        .get(event.sessionId, identity(event, sequence)) as { event_json: string } | undefined;
      // Older imports can have projection receipts without admission receipts.
      // Their replay must publish the retained preview, not the raw bulk delta.
      if (retained) return JSON.parse(retained.event_json) as RuntimeEvent;
    } else {
      db.prepare(
        "INSERT INTO conversation_event_receipts(session_id, event_id, sequence) VALUES (?, ?, ?)",
      ).run(event.sessionId, receiptId, sequence);
    }
  }
  if (allowLifecycle && !event.parentThreadId && event.type === "turn_started" && event.turnId)
    db.prepare("UPDATE conversation_state SET active_turn_id = ? WHERE session_id = ?").run(
      event.turnId,
      event.sessionId,
    );
  if (allowLifecycle && !event.parentThreadId && event.type === "turn_finished" && event.turnId)
    db.prepare(
      "UPDATE conversation_state SET active_turn_id = NULL WHERE session_id = ? AND active_turn_id = ?",
    ).run(event.sessionId, event.turnId);
  if (
    allowLifecycle &&
    !event.parentThreadId &&
    event.type === "session_status" &&
    ["stopped", "failed", "finished"].includes(event.status)
  )
    db.prepare("UPDATE conversation_state SET active_turn_id = NULL WHERE session_id = ?").run(
      event.sessionId,
    );
  if (event.type === "provider_catalog")
    db.prepare("UPDATE conversation_state SET catalog_json = ? WHERE session_id = ?").run(
      JSON.stringify(event.catalog),
      event.sessionId,
    );
  if (!retainConversationEvent(event)) return event;
  const key = identity(event, sequence);
  const previous = db
    .prepare(
      "SELECT first_sequence, last_sequence, event_json FROM conversation_items WHERE session_id = ? AND item_key = ?",
    )
    .get(event.sessionId, key) as ItemRow | undefined;
  const previousEvent = previous ? (JSON.parse(previous.event_json) as RuntimeEvent) : undefined;
  const output =
    event.type === "tool_call"
      ? retainToolOutput(
          db,
          key,
          previousEvent?.type === "tool_call" ? previousEvent : undefined,
          event,
          sequence,
        )
      : undefined;
  const snapshot = mergeConversationItem(
    previousEvent,
    output ? ({ ...event, ...output } as RuntimeEvent) : event,
  );
  preserveReferencedReply(db, event.sessionId, key, previousEvent, snapshot);
  db.prepare(
    `INSERT INTO conversation_items(session_id, item_key, first_sequence, last_sequence, event_json) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(session_id, item_key) DO UPDATE SET last_sequence = excluded.last_sequence, event_json = excluded.event_json`,
  ).run(
    event.sessionId,
    key,
    previous?.first_sequence ?? sequence,
    sequence,
    JSON.stringify(retainedConversationEvent(db, snapshot)),
  );
  return event.type === "tool_call" ? snapshot : event;
}

export function conversationHistory(
  db: SchemaDatabase,
  sessionId: string,
  beforeSequence?: number,
  limit = 200,
): ConversationPage {
  db.exec("SAVEPOINT conversation_page");
  try {
    const boundedLimit = Math.max(
      1,
      Math.min(500, Number.isFinite(limit) ? Math.floor(limit) : 200),
    );
    const rows = db
      .prepare(
        `SELECT item.first_sequence, item.last_sequence, ${CONVERSATION_EVENT_COLUMNS}
    FROM conversation_items item ${CONVERSATION_REPLY_JOIN}
    WHERE item.session_id = ? AND item.first_sequence < ?
    AND NOT EXISTS (SELECT 1 FROM conversation_hidden_turns h WHERE h.session_id = item.session_id
      AND h.thread_id = COALESCE(json_extract(item.event_json, '$.threadId'), '')
      AND (h.turn_id = '*' OR h.turn_id = json_extract(item.event_json, '$.turnId')))
    ORDER BY item.first_sequence DESC LIMIT ?`,
      )
      .all(sessionId, beforeSequence ?? Number.MAX_SAFE_INTEGER, boundedLimit + 1) as ItemRow[];
    const hasMore = rows.length > boundedLimit;
    const page = rows.slice(0, boundedLimit).reverse();
    const state = db
      .prepare("SELECT last_sequence FROM conversation_state WHERE session_id = ?")
      .get(sessionId) as { last_sequence: number } | undefined;
    const events = page.map((row) => ({
      sequence: row.last_sequence,
      firstSequence: row.first_sequence,
      event: conversationEventFromRow(row),
    }));
    const submissions = new Map<string, ConversationSubmission>();
    for (const { event } of events) {
      if (event.parentThreadId || event.type !== "message_chunk" || event.role !== "user") continue;
      const submission = event.submissionId
        ? getConversationSubmission(db, sessionId, event.submissionId)
        : event.turnId
          ? getConversationSubmissionByTurn(db, sessionId, event.turnId)
          : undefined;
      if (submission) submissions.set(submission.id, submission);
    }
    return {
      protocolVersion: CONVERSATION_PROTOCOL_VERSION,
      events,
      submissions: [...submissions.values()],
      hasMore,
      ...(hasMore && page[0] ? { beforeSequence: page[0].first_sequence } : {}),
      lastSequence: state?.last_sequence ?? 0,
    };
  } finally {
    db.exec("RELEASE conversation_page");
  }
}

export function conversationActiveTurn(db: SchemaDatabase, sessionId: string): string | undefined {
  const row = db
    .prepare("SELECT active_turn_id FROM conversation_state WHERE session_id = ?")
    .get(sessionId) as { active_turn_id?: string } | undefined;
  return row?.active_turn_id || undefined;
}

export function conversationCatalog(
  db: SchemaDatabase,
  sessionId: string,
): ProviderCatalog | undefined {
  const row = db
    .prepare("SELECT catalog_json FROM conversation_state WHERE session_id = ?")
    .get(sessionId) as { catalog_json?: string } | undefined;
  return row?.catalog_json ? (JSON.parse(row.catalog_json) as ProviderCatalog) : undefined;
}

export function pendingConversationQuestions(
  db: SchemaDatabase,
  sessionId: string,
): RuntimeEvent[] {
  // Item-key prefixes are canonical and case-sensitive. GLOB can seek the
  // (session_id, item_key) primary key; case-insensitive LIKE instead scans
  // every conversation item on each state poll and explicit stop.
  const rows = db
    .prepare(
      `SELECT q.event_json FROM conversation_items q WHERE q.session_id = ? AND q.item_key GLOB 'question:*'
    AND NOT EXISTS (SELECT 1 FROM conversation_hidden_turns h WHERE h.session_id = q.session_id
      AND h.thread_id = COALESCE(json_extract(q.event_json, '$.threadId'), '')
      AND (h.turn_id = '*' OR h.turn_id = json_extract(q.event_json, '$.turnId')))
    AND NOT EXISTS (SELECT 1 FROM conversation_items r WHERE r.session_id = q.session_id AND r.item_key = 'question-resolution:' || substr(q.item_key, 10))
`,
    )
    .all(sessionId) as { event_json: string }[];
  return rows.map((r) => JSON.parse(r.event_json) as RuntimeEvent);
}

export function listConversationSubmissions(
  db: SchemaDatabase,
  sessionId: string,
): ConversationSubmission[] {
  const rows = db
    .prepare(
      "SELECT record_json FROM conversation_submissions WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 20",
    )
    .all(sessionId) as { record_json: string }[];
  const recent = rows.reverse().map((r) => JSON.parse(r.record_json) as ConversationSubmission);
  const activeTurn = conversationActiveTurn(db, sessionId);
  const active = activeTurn
    ? getConversationSubmissionByTurn(db, sessionId, activeTurn)
    : undefined;
  const all = new Map(
    [
      ...recent,
      ...listPendingConversationSubmissions(db, sessionId),
      ...(active ? [active] : []),
    ].map((s) => [s.id, s]),
  );
  return [...all.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Exact lookups retain idempotency and recoverability independently of the UI window. */
export function getConversationSubmission(
  db: SchemaDatabase,
  sessionId: string,
  id: string,
): ConversationSubmission | undefined {
  const row = db
    .prepare(
      "SELECT record_json FROM conversation_submissions WHERE session_id = ? AND submission_id = ?",
    )
    .get(sessionId, id) as { record_json: string } | undefined;
  return row ? (JSON.parse(row.record_json) as ConversationSubmission) : undefined;
}

export function getConversationSubmissionByTurn(
  db: SchemaDatabase,
  sessionId: string,
  turnId: string,
): ConversationSubmission | undefined {
  const row = db
    .prepare(
      "SELECT record_json FROM conversation_submissions WHERE session_id = ? AND json_extract(record_json, '$.providerTurnId') = ? LIMIT 1",
    )
    .get(sessionId, turnId) as { record_json: string } | undefined;
  return row ? (JSON.parse(row.record_json) as ConversationSubmission) : undefined;
}

export function listPendingConversationSubmissions(
  db: SchemaDatabase,
  sessionId: string,
): ConversationSubmission[] {
  // Sort only the pending set: SQL ORDER BY otherwise favors the chronological index
  // and scans every historic JSON prompt before filtering its state.
  const rows = db
    .prepare(
      "SELECT record_json, created_at, rowid AS ordinal FROM conversation_submissions WHERE session_id = ? AND json_extract(record_json, '$.state') IN ('queued', 'dispatching', 'delivery_unknown')",
    )
    .all(sessionId) as { record_json: string; created_at: string; ordinal: number }[];
  rows.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.ordinal - b.ordinal);
  return rows.map((row) => JSON.parse(row.record_json) as ConversationSubmission);
}

export function findUnboundConversationSubmission(
  db: SchemaDatabase,
  sessionId: string,
  includeSent: boolean,
): ConversationSubmission | undefined {
  const row = db
    .prepare(
      "WITH candidates AS MATERIALIZED (SELECT record_json, created_at, rowid AS ordinal FROM conversation_submissions WHERE session_id = ? AND json_extract(record_json, '$.providerTurnId') IS NULL AND json_extract(record_json, '$.state') IN ('dispatching', 'sent')) SELECT record_json FROM candidates WHERE json_extract(record_json, '$.state') = 'dispatching' OR ? = 1 ORDER BY created_at, ordinal LIMIT 1",
    )
    .get(sessionId, Number(includeSent)) as { record_json: string } | undefined;
  return row ? (JSON.parse(row.record_json) as ConversationSubmission) : undefined;
}

export function saveConversationSubmission(
  db: SchemaDatabase,
  submission: ConversationSubmission,
): void {
  db.prepare(
    `INSERT INTO conversation_submissions(session_id, submission_id, created_at, record_json) VALUES (?, ?, ?, ?)
    ON CONFLICT(session_id, submission_id) DO UPDATE SET record_json = excluded.record_json`,
  ).run(submission.sessionId, submission.id, submission.createdAt, JSON.stringify(submission));
}

export function saveConversationAttachment(
  db: SchemaDatabase,
  sessionId: string,
  attachment: ConversationAttachment,
): void {
  db.prepare(
    "INSERT INTO conversation_attachments(attachment_id, session_id, record_json, created_at) VALUES (?, ?, ?, ?)",
  ).run(attachment.id, sessionId, JSON.stringify(attachment), new Date().toISOString());
}

export function getConversationAttachment(
  db: SchemaDatabase,
  sessionId: string,
  id: string,
): ConversationAttachment | undefined {
  const row = db
    .prepare(
      "SELECT record_json FROM conversation_attachments WHERE session_id = ? AND attachment_id = ?",
    )
    .get(sessionId, id) as { record_json: string } | undefined;
  return row ? (JSON.parse(row.record_json) as ConversationAttachment) : undefined;
}

export function deleteConversation(db: SchemaDatabase, sessionId: string): void {
  for (const table of [
    "conversation_items",
    "conversation_tool_output_chunks",
    "conversation_state",
    "conversation_submissions",
    "conversation_attachments",
    "conversation_event_receipts",
    "conversation_hidden_turns",
    "conversation_operations",
    "conversation_answers",
  ])
    db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId);
}
