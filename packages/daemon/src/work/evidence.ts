import { canonicalSessionEvents } from "../sessions/canonical-read-views";
import {
  conversationEventFromRow,
  CONVERSATION_EVENT_COLUMNS,
  CONVERSATION_REPLY_JOIN,
} from "../sessions/conversation-history-policy";
import type {
  WorkEvidence,
  WorkReportPage,
  WorkReportQuery,
  RuntimeEvent,
} from "@agent-canvas/shared";
import type { SessionStoreDatabase } from "../sessions/store";
import { httpError } from "../http";

type ReportEvent = Extract<RuntimeEvent, { type: "turn_finished" }>;

function reportIdentity(event: ReportEvent) {
  return event.eventId ?? `turn:${event.turnId}`;
}

/** The caller must authorize the worker before selecting any report content. */
export function readWorkReportPage(
  db: SessionStoreDatabase,
  sessionId: string,
  query: WorkReportQuery & { reportId: string },
): WorkReportPage {
  const rows = db
    .prepare(
      `SELECT ${CONVERSATION_EVENT_COLUMNS} FROM conversation_items item ${CONVERSATION_REPLY_JOIN}
    WHERE item.session_id = ? AND json_extract(item.event_json, '$.type') = 'turn_finished'
      AND COALESCE(json_extract(item.event_json, '$.parentThreadId'), '') = ''
      AND COALESCE(json_extract(item.event_json, '$.eventId'), 'turn:' || json_extract(item.event_json, '$.turnId')) = ?
    ORDER BY item.last_sequence DESC LIMIT 2`,
    )
    .all(sessionId, query.reportId) as { event_json: string; assistant_text_snapshot?: unknown }[];
  if (!rows.length) throw httpError(404, "Report is unavailable for this worker.");
  if (rows.length > 1) throw httpError(409, "Report identity is ambiguous.");
  const event = conversationEventFromRow(rows[0]!) as ReportEvent;
  const text = event.assistantTextSnapshot ?? "";
  const offset = query.reportOffset ?? 0;
  if (offset > text.length) throw httpError(400, "Report offset is past the end of the report.");
  const high = (index: number) =>
    text.charCodeAt(index) >= 0xd800 && text.charCodeAt(index) <= 0xdbff;
  const low = (index: number) =>
    text.charCodeAt(index) >= 0xdc00 && text.charCodeAt(index) <= 0xdfff;
  if (offset > 0 && high(offset - 1) && low(offset))
    throw httpError(400, "Use the returned nextOffset; this offset splits a character.");
  let end = Math.min(text.length, offset + (query.reportLimit ?? 4000));
  if (end < text.length && high(end - 1) && low(end)) end--;
  return {
    id: reportIdentity(event),
    turnId: event.turnId ?? "",
    createdAt: event.timestamp,
    text: text.slice(offset, end),
    offset,
    totalChars: text.length,
    nextOffset: end < text.length ? end : null,
    offsetUnit: "utf16",
  };
}

/** Bounded projections of stored records, never transcript collection or claim verification. */
export function readWorkEvidence(
  db: SessionStoreDatabase,
  sessionId: string | undefined,
  observedAt: string,
  scope: { hostId: string; contextId: string },
): WorkEvidence {
  const events = sessionId ? canonicalSessionEvents(db, sessionId) : [];
  const reports = events
    .filter((event) => event.type === "turn_finished" && !event.parentThreadId)
    .reverse()
    .slice(0, 6)
    .map((event) => {
      const text = (event as ReportEvent).assistantTextSnapshot ?? "";
      return {
        id: reportIdentity(event as ReportEvent),
        sessionId: sessionId!,
        runId: "",
        turnId: event.turnId ?? "",
        createdAt: event.timestamp,
        excerpt: text.slice(0, 1200),
        truncated: text.length > 1200,
        href: `?view=sessions&sessionId=${encodeURIComponent(sessionId!)}`,
      };
    });
  const references = db
    .prepare(
      `SELECT o.id, o.run_id AS runId, o.kind, substr(o.title, 1, 300) AS title,
    substr(o.content_ref, 1, 1200) AS contentRef, o.created_at AS createdAt,
    (length(o.title) > 300 OR length(o.content_ref) > 1200) AS truncated
    FROM context_work_outputs o JOIN context_work_runs r ON r.id = o.run_id
    WHERE r.runtime_host_id = ? AND r.filesystem_context_id = ?
    AND EXISTS (SELECT 1 FROM json_each(r.session_ids_json) WHERE value = ?)
    AND (o.session_id IS NULL OR o.session_id = ?)
    ORDER BY o.created_at DESC, o.id DESC LIMIT 6`,
    )
    .all(scope.hostId, scope.contextId, sessionId ?? "", sessionId ?? "") as (Omit<
    WorkEvidence["references"]["items"][number],
    "href" | "truncated"
  > & { truncated: number })[];
  const usage = db
    .prepare(
      `SELECT id, source, scope, usage_relation AS relation, timestamp, total_tokens AS totalTokens, total_cost_usd AS totalCostUsd
    FROM session_usage WHERE session_id = ? AND (host_id IS NULL OR host_id = ?)
    ORDER BY timestamp DESC, id DESC LIMIT 6`,
    )
    .all(sessionId ?? "", scope.hostId) as Omit<WorkEvidence["usage"]["items"][number], "href">[];
  return {
    observedAt,
    reports: {
      items: reports.slice(0, 5).map((row) => ({ ...row, truncated: Boolean(row.truncated) })),
      truncated: reports.length > 5,
    },
    references: {
      items: references.slice(0, 5).map((row) => ({
        ...row,
        truncated: Boolean(row.truncated),
        href: `/api/work/runs/${encodeURIComponent(row.runId)}/outputs`,
      })),
      truncated: references.length > 5,
      explanation:
        "Stored output references are not independent test verification. Their contents have not been fetched or validated.",
    },
    usage: {
      items: usage.slice(0, 5).map((row) => ({
        ...row,
        href: `/api/usage/page?scope=local&sessionId=${encodeURIComponent(sessionId ?? "")}`,
      })),
      truncated: usage.length > 5,
      completeness: "unknown",
      explanation:
        "Stored usage for the worker session only, with each record's original scope and direct or child relation. Collection completeness is unknown. Records may overlap and are not summed; missing cost is unknown.",
    },
    verification: {
      status: "not_recorded",
      explanation:
        "Stored worker reports are claims. No independent test results are recorded here.",
    },
  };
}
