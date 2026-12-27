import type {
  NormalizedEventRecord,
  ProviderInstanceRecord,
  ProviderSessionBinding,
  RuntimeEvent,
  SequencedRuntimeEvent,
  SessionPage,
  SessionPageQuery,
  SessionRecord,
  SessionContextSnapshot,
  SessionDisposition,
  SessionLaunchOptions,
  SessionSearchResponse,
  SessionStatus,
  SessionUsageRecord,
} from "@agent-canvas/shared";
import {
  appendSessionWorkspaceCopy,
  markSessionWorkspaceCopyRemoved as markWorkspaceCopyRemoved,
  reduceRuntimeObservation,
  validateSessionPageIds,
} from "@agent-canvas/shared";
import {
  eventFromRow,
  providerInstanceFromRow,
  providerSessionBindingFromRow,
  runtimeEventFromRow,
  sessionFromRow,
  usageFromRow,
} from "./records";
import { eventDedupeHash } from "./event-dedupe";
import { RUNTIME_EVENT_BUFFER_CAP } from "./runtime-event-buffer";
import {
  retainedRuntimeEvents,
  conversationEventFromRow,
  CONVERSATION_EVENT_COLUMNS,
  CONVERSATION_REPLY_JOIN,
} from "./conversation-history-policy";
import {
  rebuildUsageRollupBuckets,
  usageRollupBucketForRecord,
  type UsageRollupBucket,
} from "../usage/rollup-store";

type SessionStoreStatement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type SessionStoreDatabase = {
  prepare(sql: string): SessionStoreStatement;
};

export function listSessions(
  db: SessionStoreDatabase,
  authoritativeOwnerHostId?: string,
): SessionRecord[] {
  return db
    .prepare(
      `SELECT * FROM sessions
       WHERE (? IS NULL OR COALESCE(placement_owner_host_id, host_id) = ?)
       ORDER BY created_at DESC`,
    )
    .all(authoritativeOwnerHostId ?? null, authoritativeOwnerHostId ?? null)
    .map((row) => sessionFromRow(row as Record<string, unknown>));
}

/** Contexts needed by the preview timer; never fetch or decode checkpoints. */
export function listActiveSessionContextIds(
  db: SessionStoreDatabase,
  localHostId: string,
): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT context_id FROM sessions
       WHERE status IN ('running', 'needs_attention')
         AND host_id = ?
         AND COALESCE(placement_owner_host_id, host_id) = ?`,
    )
    .all(localHostId, localHostId) as { context_id: string }[];
  return rows.map((row) => String(row.context_id));
}

export function searchSessions(
  db: SessionStoreDatabase,
  request: { query: string; hostId?: string; limit?: number; sessionIds?: readonly string[] },
): SessionSearchResponse {
  const query = request.query.trim().toLocaleLowerCase();
  if (query.length < 2 || Buffer.byteLength(query) > 512) {
    throw new Error("Session search query must be between 2 and 512 bytes.");
  }
  const limit = Math.floor(request.limit ?? 50);
  if (limit < 1 || limit > 100) throw new Error("Session search limit must be between 1 and 100.");
  const pattern = `%${query.replace(/[\\%_]/gu, (value) => `\\${value}`)}%`;
  const rows = db
    .prepare(
      `SELECT sessions.*,
              CASE
                WHEN lower(sessions.title) LIKE ? ESCAPE '\\' THEN 'title'
                WHEN lower(sessions.prompt) LIKE ? ESCAPE '\\' THEN 'prompt'
                ELSE 'conversation'
              END AS search_field,
              COALESCE(
                CASE
                  WHEN lower(sessions.title) LIKE ? ESCAPE '\\' THEN sessions.title
                  WHEN lower(sessions.prompt) LIKE ? ESCAPE '\\' THEN sessions.prompt
                END,
                (
                  SELECT COALESCE(events.body, events.summary)
                  FROM events
                  WHERE events.session_id = sessions.id
                    AND (
                      lower(events.summary) LIKE ? ESCAPE '\\'
                      OR lower(COALESCE(events.body, '')) LIKE ? ESCAPE '\\'
                    )
                  ORDER BY events.timestamp DESC
                  LIMIT 1
                )
              ) AS search_snippet
       FROM sessions
       WHERE (? IS NULL OR sessions.host_id = ?)
         AND (? IS NULL OR sessions.id IN (SELECT value FROM json_each(?)))
         AND (
           lower(sessions.title) LIKE ? ESCAPE '\\'
           OR lower(sessions.prompt) LIKE ? ESCAPE '\\'
           OR EXISTS (
             SELECT 1 FROM events
             WHERE events.session_id = sessions.id
               AND (
                 lower(events.summary) LIKE ? ESCAPE '\\'
                 OR lower(COALESCE(events.body, '')) LIKE ? ESCAPE '\\'
               )
           )
         )
       ORDER BY sessions.updated_at DESC, sessions.id DESC
       LIMIT ?`,
    )
    .all(
      pattern,
      pattern,
      pattern,
      pattern,
      pattern,
      pattern,
      request.hostId ?? null,
      request.hostId ?? null,
      request.sessionIds === undefined ? null : JSON.stringify(request.sessionIds),
      request.sessionIds === undefined ? null : JSON.stringify(request.sessionIds),
      pattern,
      pattern,
      pattern,
      pattern,
      limit,
    ) as Record<string, unknown>[];
  return {
    sessions: rows.map(sessionFromRow),
    matches: rows.map((row) => ({
      sessionId: String(row.id),
      hostId: String(row.host_id),
      field: row.search_field as "title" | "prompt" | "conversation",
      snippet: String(row.search_snippet ?? "").slice(0, 2_000),
    })),
    partial: false,
    failures: [],
  };
}

export function getSession(
  db: SessionStoreDatabase,
  sessionId: string,
  authoritativeOwnerHostId?: string,
) {
  const row = db
    .prepare(
      `SELECT * FROM sessions
       WHERE id = ?
         AND (? IS NULL OR COALESCE(placement_owner_host_id, host_id) = ?)
       LIMIT 1`,
    )
    .get(sessionId, authoritativeOwnerHostId ?? null, authoritativeOwnerHostId ?? null) as
    | Record<string, unknown>
    | undefined;
  return row ? sessionFromRow(row) : undefined;
}

export function listActiveTerminalSessions(
  db: SessionStoreDatabase,
  localHostId?: string,
): SessionRecord[] {
  return db
    .prepare(
      `
        SELECT *
        FROM sessions
        WHERE status IN ('starting', 'running', 'needs_attention')
          AND runtime_adapter IN ('claude-code', 'codex-cli')
          AND (? IS NULL OR COALESCE(placement_owner_host_id, host_id) = ?)
        ORDER BY updated_at DESC, id DESC
      `,
    )
    .all(localHostId ?? null, localHostId ?? null)
    .map((row) => sessionFromRow(row as Record<string, unknown>));
}

const TERMINAL_SESSION_STATUSES: SessionStatus[] = ["finished", "failed", "stopped", "archived"];

export function sessionCursorForRecord(record: SessionRecord) {
  return Buffer.from(
    JSON.stringify({ updatedAt: record.updatedAt, id: record.id }),
    "utf8",
  ).toString("base64url");
}

function decodeSessionCursor(value: string | undefined) {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as {
      updatedAt?: unknown;
      id?: unknown;
    };
    if (typeof parsed.updatedAt !== "string" || typeof parsed.id !== "string") {
      throw new Error("invalid cursor");
    }
    return { updatedAt: parsed.updatedAt, id: parsed.id };
  } catch {
    throw new Error("cursor is invalid.");
  }
}

export function listBootstrapSessions(
  db: SessionStoreDatabase,
  activeLimit = 200,
  recentTerminalLimit = 25,
  authoritativeOwnerHostId?: string,
) {
  const terminalPlaceholders = TERMINAL_SESSION_STATUSES.map(() => "?").join(", ");
  const activeRows = db
    .prepare(
      `
        SELECT *
        FROM sessions
        WHERE status NOT IN (${terminalPlaceholders})
          AND (? IS NULL OR COALESCE(placement_owner_host_id, host_id) = ?)
        ORDER BY updated_at DESC, id DESC
        LIMIT ?
      `,
    )
    .all(
      ...TERMINAL_SESSION_STATUSES,
      authoritativeOwnerHostId ?? null,
      authoritativeOwnerHostId ?? null,
      activeLimit + 1,
    ) as Array<Record<string, unknown>>;
  const terminalRows = db
    .prepare(
      `
        SELECT *
        FROM sessions
        WHERE status IN (${terminalPlaceholders})
          AND (? IS NULL OR COALESCE(placement_owner_host_id, host_id) = ?)
        ORDER BY updated_at DESC, id DESC
        LIMIT ?
      `,
    )
    .all(
      ...TERMINAL_SESSION_STATUSES,
      authoritativeOwnerHostId ?? null,
      authoritativeOwnerHostId ?? null,
      recentTerminalLimit + 1,
    ) as Array<Record<string, unknown>>;
  const sessions = activeRows
    .slice(0, activeLimit)
    .concat(terminalRows.slice(0, recentTerminalLimit))
    .map(sessionFromRow)
    .sort(
      (left, right) =>
        Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || right.id.localeCompare(left.id),
    );
  return {
    sessions,
    truncated: activeRows.length > activeLimit || terminalRows.length > recentTerminalLimit,
  };
}

export function listSessionPage(
  db: SessionStoreDatabase,
  query: SessionPageQuery = {},
  authoritativeOwnerHostId?: string,
): SessionPage {
  const limit = Math.min(query.limit ?? 100, 200);
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("limit must be a positive integer.");
  }
  const cursor = decodeSessionCursor(query.cursor);
  const clauses: string[] = [];
  const params: unknown[] = [];
  const add = (clause: string, ...values: unknown[]) => {
    clauses.push(clause);
    params.push(...values);
  };
  if (query.hostId) add("host_id = ?", query.hostId);
  if (authoritativeOwnerHostId) {
    add("COALESCE(placement_owner_host_id, host_id) = ?", authoritativeOwnerHostId);
  }
  if (query.status) add("status = ?", query.status);
  if (query.sessionIds !== undefined) {
    const ids = validateSessionPageIds(query.sessionIds);
    add(`id IN (${ids.map(() => "?").join(", ")})`, ...ids);
  }
  if (cursor) {
    add(
      "(updated_at < ? OR (updated_at = ? AND id < ?))",
      cursor.updatedAt,
      cursor.updatedAt,
      cursor.id,
    );
  }
  const rows = db
    .prepare(
      `
        SELECT *
        FROM sessions
        ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
        ORDER BY updated_at DESC, id DESC
        LIMIT ?
      `,
    )
    .all(...params, limit + 1) as Array<Record<string, unknown>>;
  const hasMore = rows.length > limit;
  const sessions = rows.slice(0, limit).map(sessionFromRow);
  return {
    sessions,
    nextCursor:
      hasMore && sessions.length
        ? sessionCursorForRecord(sessions[sessions.length - 1])
        : undefined,
    partial: false,
    failures: [],
  };
}

/**
 * Cap on the session-less listing. Unbounded it reads the whole table — 219k
 * rows and 262MB on a developer machine left running for days — blocking the
 * daemon's main thread and then serialising all of it into a single JSON
 * response. Nothing that asks for every session's events at once wants the
 * whole of history; the newest slice is the useful part.
 */
export const GLOBAL_EVENT_LIST_CAP = 2_000;

export function listEvents(db: SessionStoreDatabase, sessionId?: string): NormalizedEventRecord[] {
  const rows = sessionId
    ? db.prepare("SELECT * FROM events WHERE session_id = ? ORDER BY timestamp ASC").all(sessionId)
    : // Newest first to apply the cap, then flipped back so callers still see
      // the oldest-first ordering the per-session query gives them.
      db
        .prepare(
          `SELECT * FROM (
             SELECT * FROM events ORDER BY timestamp DESC, id DESC LIMIT ?
           ) ORDER BY timestamp ASC, id ASC`,
        )
        .all(GLOBAL_EVENT_LIST_CAP);
  return rows.map((row) => eventFromRow(row as Record<string, unknown>));
}

/**
 * The newest `perSessionLimit` events for each session, oldest-first overall.
 *
 * One query per session, not one windowed query over all of them. The windowed
 * spelling — `ROW_NUMBER() OVER (PARTITION BY session_id ...)` filtered to a
 * rank — reads as the tidier way to say this, but SQLite has to rank EVERY
 * event of every listed session before the rank filter can discard any of them.
 * At bootstrap's cap of 5 that meant ranking ~220k rows, each fetched from the
 * table by rowid and its body materialised, to return 165: measured at
 * 250-965ms per call, on the thread that also serves every terminal WebSocket.
 *
 * Per session, `idx_events_session_timestamp (session_id, timestamp DESC,
 * id DESC)` already stores the rows in exactly the order wanted, so each
 * statement walks the index and stops after `perSessionLimit` rows. The loop
 * costs one indexed lookup per session and touches only rows it returns.
 */
/**
 * The events a session review actually reads.
 *
 * `sessionReviewResponse` derives six things from a session's history: the last
 * `message`, the last turn/session terminator, every `file_changed` and
 * `artifact_produced`, and everything at error or warning level. It was handed
 * the entire history to do it -- 78,938 rows for a long-running session, of
 * which 1,659 (2.1%) are consulted and 69,492 are `tool_activity` that nothing
 * here looks at. Each of the other 97.9% was still read, had its body
 * materialised, and became a JavaScript object, on the thread that also serves
 * every terminal WebSocket; the slow-statement log caught it at 1174ms.
 *
 * The predicate is exactly the union of what the response derives, and the
 * order is unchanged, so the review is computed from identical input. There is
 * deliberately no new index: the filter is not indexable without one on
 * `(session_id, type)` and `(session_id, level)`, which measured 38MB and only
 * pays off once `ANALYZE` statistics exist -- and nothing maintains those
 * today. Skipping the materialisation of 97.9% of the rows is most of the win
 * and costs nothing.
 */
const REVIEW_EVENT_TYPES = [
  "message",
  "turn_finished",
  "session_finished",
  "session_failed",
  "session_stopped",
  "file_changed",
  "artifact_produced",
] as const;

/**
 * The newest events a review derives from, bounded.
 *
 * `events` is the persisted audit log and is never pruned — one real session
 * holds 91,726 rows — so an unbounded per-session read costs the whole of that
 * session's history, forever, and grows. Reading all 2,157 matching rows took
 * 52.7ms warm on that session and was measured at 1.0-1.3 SECONDS on a machine
 * under memory pressure, which is where every stall over a second in the
 * reported logs came from.
 *
 * Bounding it rather than pruning the table is deliberate: the read consumes
 * six of those rows plus two short lists, so the fix belongs to the read.
 * Destroying history to speed a summary that ignores 99.7% of what it scans
 * would be the wrong trade, and this table is where history lives — the runtime
 * buffer's cap exists precisely so that this one does not have to.
 *
 * Newest-first off `idx_events_session_timestamp`, then reversed, so callers
 * still receive oldest-to-newest as they always have. Three other shapes were
 * measured first and every one was SLOWER than the unbounded scan: an indexed
 * UNION of two seeks, and a split into four targeted per-category queries that
 * read 367 rows instead of 2,157. This table punishes seek-scatter; it rewards
 * stopping early. 52.7ms -> 1.0ms at a limit of 100.
 */
export const SESSION_REVIEW_EVENT_LIMIT = 100;

export function listSessionReviewEvents(
  db: SessionStoreDatabase,
  sessionId: string,
  limit: number = SESSION_REVIEW_EVENT_LIMIT,
): { events: NormalizedEventRecord[]; truncated: boolean } {
  const types = REVIEW_EVENT_TYPES.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT * FROM events
       WHERE session_id = ?
         AND (type IN (${types}) OR level IN ('error', 'warning'))
       ORDER BY timestamp DESC
       LIMIT ?`,
    )
    .all(sessionId, ...REVIEW_EVENT_TYPES, limit);
  return {
    // Reversed rather than re-sorted: the query already returned them in
    // timestamp order, just from the other end.
    events: rows.reverse().map((row) => eventFromRow(row as Record<string, unknown>)),
    // Exactly `limit` rows means older matching events were left unread. The
    // caller says so rather than presenting a partial list as complete.
    truncated: rows.length === limit,
  };
}

export function listRecentEvents(
  db: SessionStoreDatabase,
  sessionIds: string[],
  perSessionLimit: number,
): NormalizedEventRecord[] {
  if (sessionIds.length === 0 || perSessionLimit <= 0) return [];
  const limit = Math.floor(perSessionLimit);
  const statement = db.prepare(
    "SELECT * FROM events WHERE session_id = ? ORDER BY timestamp DESC, id DESC LIMIT ?",
  );
  const events: NormalizedEventRecord[] = [];
  for (const sessionId of sessionIds) {
    for (const row of statement.all(sessionId, limit)) {
      events.push(eventFromRow(row as Record<string, unknown>));
    }
  }
  // The per-session reads arrive newest-first and grouped; callers expect one
  // oldest-first sequence, which is what the windowed query's trailing ORDER BY
  // produced.
  return events.sort((left, right) =>
    left.timestamp === right.timestamp
      ? left.id.localeCompare(right.id)
      : left.timestamp.localeCompare(right.timestamp),
  );
}

/**
 * Cap on the session-less usage listing, for the same reason as
 * `GLOBAL_EVENT_LIST_CAP`: unbounded it walks the whole `session_usage` table —
 * 68k rows and 81MB on a developer machine, measured at 1.7s — on the one
 * synchronous connection the terminal WebSockets are also waiting on.
 * `listUsagePage` is the paginated read for callers that want more than this.
 */
export const GLOBAL_USAGE_LIST_CAP = 5_000;

export function listUsage(db: SessionStoreDatabase, sessionId?: string): SessionUsageRecord[] {
  const rows = sessionId
    ? db
        .prepare("SELECT * FROM session_usage WHERE session_id = ? ORDER BY timestamp ASC")
        .all(sessionId)
    : db
        .prepare(
          `SELECT * FROM (
             SELECT * FROM session_usage ORDER BY timestamp DESC, id DESC LIMIT ?
           ) ORDER BY timestamp ASC, id ASC`,
        )
        .all(GLOBAL_USAGE_LIST_CAP);
  return rows.map((row) => usageFromRow(row as Record<string, unknown>));
}

export function updateSessionStatus(
  db: SessionStoreDatabase,
  sessionId: string,
  status: SessionStatus,
  updatedAt: string,
  stoppedAt: string | null,
) {
  const reopensDisposition =
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "needs_attention";
  db.prepare(
    `UPDATE sessions
     SET status = ?,
         updated_at = ?,
         stopped_at = ?,
         disposition = CASE WHEN ? THEN 'open' ELSE disposition END,
         disposition_at = CASE WHEN ? THEN NULL ELSE disposition_at END
     WHERE id = ?`,
  ).run(
    status,
    updatedAt,
    stoppedAt,
    reopensDisposition ? 1 : 0,
    reopensDisposition ? 1 : 0,
    sessionId,
  );
}

export function updateSessionTitle(
  db: SessionStoreDatabase,
  sessionId: string,
  title: string,
  updatedAt: string,
) {
  db.prepare("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?").run(
    title,
    updatedAt,
    sessionId,
  );
}

export function updateSessionDisposition(
  db: SessionStoreDatabase,
  sessionId: string,
  disposition: Exclude<SessionDisposition, "open">,
  dispositionAt: string,
) {
  db.prepare(
    "UPDATE sessions SET disposition = ?, disposition_at = ?, updated_at = ? WHERE id = ?",
  ).run(disposition, dispositionAt, dispositionAt, sessionId);
}

export function updateSessionContextSnapshot(
  db: SessionStoreDatabase,
  sessionId: string,
  snapshot: SessionContextSnapshot,
) {
  const row = db
    .prepare("SELECT context_snapshot_json FROM sessions WHERE id = ?")
    .get(sessionId) as { context_snapshot_json?: unknown } | undefined;
  let existing: SessionContextSnapshot | undefined;
  try {
    existing = row?.context_snapshot_json
      ? (JSON.parse(String(row.context_snapshot_json)) as SessionContextSnapshot)
      : undefined;
  } catch {
    existing = undefined;
  }
  let workspaceCopies = existing?.workspaceCopies;
  for (const copy of snapshot.workspaceCopies ?? []) {
    workspaceCopies = appendSessionWorkspaceCopy(workspaceCopies, copy);
  }
  const merged = {
    ...existing,
    ...snapshot,
    removedAt: existing?.removedAt ?? snapshot.removedAt,
    workspaceCopies,
  };
  db.prepare("UPDATE sessions SET context_snapshot_json = ? WHERE id = ?").run(
    JSON.stringify(merged),
    sessionId,
  );
}

export function updateSessionContextSnapshotsForContext(
  db: SessionStoreDatabase,
  contextId: string,
  snapshot: SessionContextSnapshot,
) {
  const rows = db.prepare("SELECT id FROM sessions WHERE context_id = ?").all(contextId) as Array<{
    id: string;
  }>;
  for (const row of rows) updateSessionContextSnapshot(db, String(row.id), snapshot);
}

export function markSessionContextRemoved(
  db: SessionStoreDatabase,
  contextId: string,
  removedAt: string,
) {
  const rows = db
    .prepare(
      "SELECT id, context_id, context_snapshot_json FROM sessions WHERE context_snapshot_json IS NOT NULL",
    )
    .all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    let snapshot: SessionContextSnapshot | undefined;
    try {
      snapshot = row.context_snapshot_json
        ? (JSON.parse(String(row.context_snapshot_json)) as SessionContextSnapshot)
        : undefined;
    } catch {
      snapshot = undefined;
    }
    if (!snapshot) continue;
    const workspaceCopies = markWorkspaceCopyRemoved(
      snapshot.workspaceCopies,
      contextId,
      removedAt,
    );
    const matchedCopy = workspaceCopies.some(
      (copy, index) => copy.removedAt !== snapshot!.workspaceCopies?.[index]?.removedAt,
    );
    if (String(row.context_id) !== contextId && !matchedCopy) continue;
    updateSessionContextSnapshot(db, String(row.id), {
      ...snapshot,
      removedAt:
        String(row.context_id) === contextId
          ? (snapshot.removedAt ?? removedAt)
          : snapshot.removedAt,
      workspaceCopies,
    });
  }
}

export function markSessionWorkspaceCopyRemoved(
  db: SessionStoreDatabase,
  sessionId: string,
  contextId: string,
  removedAt: string,
) {
  const row = db
    .prepare("SELECT context_snapshot_json FROM sessions WHERE id = ?")
    .get(sessionId) as { context_snapshot_json?: unknown } | undefined;
  if (!row?.context_snapshot_json) return;
  const snapshot = JSON.parse(String(row.context_snapshot_json)) as SessionContextSnapshot;
  updateSessionContextSnapshot(db, sessionId, {
    ...snapshot,
    removedAt:
      snapshot.contextId === contextId ? (snapshot.removedAt ?? removedAt) : snapshot.removedAt,
    workspaceCopies: markWorkspaceCopyRemoved(snapshot.workspaceCopies, contextId, removedAt),
  });
}

/**
 * Persist an amended `launchOptions` for a session that already exists.
 *
 * Only the Library-overlay amendment path writes this today. It is a whole-blob
 * write because `launch_options_json` is stored as one JSON column, so callers
 * must pass the complete options object they want persisted, not a fragment.
 */
export function updateSessionLaunchOptions(
  db: SessionStoreDatabase,
  sessionId: string,
  launchOptions: SessionLaunchOptions | undefined,
  updatedAt: string,
) {
  db.prepare("UPDATE sessions SET launch_options_json = ?, updated_at = ? WHERE id = ?").run(
    launchOptions ? JSON.stringify(launchOptions) : null,
    updatedAt,
    sessionId,
  );
}

export function updateSessionAdapterSessionId(
  db: SessionStoreDatabase,
  sessionId: string,
  adapterSessionId: string,
  updatedAt: string,
) {
  db.prepare("UPDATE sessions SET adapter_session_id = ?, updated_at = ? WHERE id = ?").run(
    adapterSessionId,
    updatedAt,
    sessionId,
  );
}

export function updateSessionAdapterParentSessionId(
  db: SessionStoreDatabase,
  sessionId: string,
  adapterParentSessionId: string,
  updatedAt: string,
) {
  db.prepare("UPDATE sessions SET adapter_parent_session_id = ?, updated_at = ? WHERE id = ?").run(
    adapterParentSessionId,
    updatedAt,
    sessionId,
  );
}

export function insertEvent(db: SessionStoreDatabase, event: NormalizedEventRecord) {
  db.prepare(
    `
    INSERT INTO events (id, session_id, type, level, summary, body, timestamp, raw_ref, dedupe_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    event.id,
    event.sessionId,
    event.type,
    event.level,
    event.summary,
    event.body ?? null,
    event.timestamp,
    event.rawRef ?? null,
    // Hashed off the record as stored — callers length-limit before reaching
    // here, and the dedup lookup applies the same limits before hashing.
    eventDedupeHash(event.type, event.summary, event.body),
  );
}

/**
 * Write the row and report which rollup buckets it invalidated, WITHOUT
 * rebuilding them.
 *
 * Split out so a batch can rebuild once at the end instead of once per record.
 * `rebuildUsageRollupBuckets` already dedupes the buckets it is handed — it was
 * built to take many — but calling it per record hands it one bucket at a time,
 * so a batch of N records landing in the same session-day rebuilt that same
 * bucket N times over a set that grew each pass. Measured on a real database
 * that is quadratic: per-record cost rose from 0.17ms at ten records to 3.76ms
 * at four hundred, which makes naive batching slower than not batching.
 *
 * A row can invalidate TWO buckets: the one it now belongs to, and the one it
 * left if an upsert moved it across a day or a session.
 */
export function insertUsageRow(
  db: SessionStoreDatabase,
  usage: SessionUsageRecord,
): UsageRollupBucket[] {
  const previous = db
    .prepare("SELECT session_id, timestamp FROM session_usage WHERE id = ? LIMIT 1")
    .get(usage.id) as { session_id?: unknown; timestamp?: unknown } | undefined;
  const usageRelation = usage.metadata?.usageRelation === "child" ? "child" : "direct";
  const usageKind =
    typeof usage.metadata?.usageKind === "string" ? usage.metadata.usageKind : undefined;
  const childSessionId =
    typeof usage.metadata?.childSessionId === "string" ? usage.metadata.childSessionId : undefined;
  db.prepare(
    `
    INSERT INTO session_usage (
      id,
      session_id,
      host_id,
      runtime_adapter,
      session_title,
      session_status,
      source,
      scope,
      input_tokens,
      cached_input_tokens,
      cache_creation_input_tokens,
      cache_read_input_tokens,
      cache_write_input_tokens,
      output_tokens,
      reasoning_output_tokens,
      total_tokens,
      total_cost_usd,
      duration_ms,
      num_turns,
      service_tier,
      model,
      metadata_json,
      usage_relation,
      usage_kind,
      child_session_id,
      timestamp,
      raw_ref
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      session_id = excluded.session_id,
      host_id = excluded.host_id,
      runtime_adapter = excluded.runtime_adapter,
      session_title = excluded.session_title,
      session_status = excluded.session_status,
      source = excluded.source,
      scope = excluded.scope,
      input_tokens = excluded.input_tokens,
      cached_input_tokens = excluded.cached_input_tokens,
      cache_creation_input_tokens = excluded.cache_creation_input_tokens,
      cache_read_input_tokens = excluded.cache_read_input_tokens,
      cache_write_input_tokens = excluded.cache_write_input_tokens,
      output_tokens = excluded.output_tokens,
      reasoning_output_tokens = excluded.reasoning_output_tokens,
      total_tokens = excluded.total_tokens,
      total_cost_usd = excluded.total_cost_usd,
      duration_ms = excluded.duration_ms,
      num_turns = excluded.num_turns,
      service_tier = excluded.service_tier,
      model = excluded.model,
      metadata_json = excluded.metadata_json,
      usage_relation = excluded.usage_relation,
      usage_kind = excluded.usage_kind,
      child_session_id = excluded.child_session_id,
      timestamp = excluded.timestamp,
      raw_ref = excluded.raw_ref
  `,
  ).run(
    usage.id,
    usage.sessionId,
    usage.hostId ?? null,
    usage.runtimeAdapter ?? null,
    usage.sessionTitle ?? null,
    usage.sessionStatus ?? null,
    usage.source,
    usage.scope,
    usage.inputTokens,
    usage.cachedInputTokens,
    usage.cacheCreationInputTokens,
    usage.cacheReadInputTokens,
    usage.cacheWriteInputTokens,
    usage.outputTokens,
    usage.reasoningOutputTokens,
    usage.totalTokens,
    usage.totalCostUsd ?? null,
    usage.durationMs ?? null,
    usage.numTurns ?? null,
    usage.serviceTier ?? null,
    usage.model ?? null,
    usage.metadata ? JSON.stringify(usage.metadata) : null,
    usageRelation,
    usageKind ?? null,
    childSessionId ?? null,
    usage.timestamp,
    usage.rawRef ?? null,
  );
  return [
    previous?.session_id && previous.timestamp
      ? {
          sessionId: String(previous.session_id),
          timestamp: String(previous.timestamp),
        }
      : undefined,
    usage,
  ]
    .filter((record) => record !== undefined)
    .map(usageRollupBucketForRecord);
}

/** One row, rollups rebuilt immediately. The single-record path. */
export function insertUsage(db: SessionStoreDatabase, usage: SessionUsageRecord) {
  rebuildUsageRollupBuckets(db, insertUsageRow(db, usage));
}

// --- Runtime events (persisted canonical RuntimeEvent stream) ---------------
//
// SQLite backing for the per-session RuntimeEvent stream so the rich timeline
// survives a DAEMON restart (the in-memory ring buffer only survives a client
// reconnect). The whole event is stored verbatim as JSON; `seq` is a per-session
// monotonic counter that yields a stable oldest->newest order, and the
// (session_id, seq) index keeps the MAX(seq) lookup + capped reads cheap.

/**
 * Persist one RuntimeEvent, assigning the next per-session `seq` in the same
 * statement (`MAX(seq)+1` scoped to the session) so ordering never depends on
 * wall-clock `timestamp` collisions.
 */
export function insertRuntimeEvent(db: SessionStoreDatabase, event: RuntimeEvent): number {
  const seq = allocateRuntimeEventSequence(db, event);
  db.prepare(
    "INSERT INTO runtime_events(session_id, seq, event_json, timestamp) VALUES (?, ?, ?, ?)",
  ).run(event.sessionId, seq, JSON.stringify(event), event.timestamp);
  return seq;
}

/** Canonical admission uses a durable head, independently of transient replay. Caller owns the transaction. */
export function allocateRuntimeEventSequence(
  db: SessionStoreDatabase,
  event: RuntimeEvent,
): number {
  const row = db
    .prepare(
      `
    INSERT INTO conversation_state (session_id, last_sequence)
    VALUES (?, MAX(
      COALESCE((SELECT last_sequence FROM conversation_state WHERE session_id = ?), 0),
      COALESCE((SELECT MAX(seq) FROM runtime_events WHERE session_id = ?), 0)
    ) + 1)
    ON CONFLICT(session_id) DO UPDATE SET last_sequence = excluded.last_sequence
    RETURNING last_sequence AS seq
  `,
    )
    .get(event.sessionId, event.sessionId, event.sessionId) as {
    seq: number;
  };
  // Checkpoint observations before the bounded audit stream is pruned. This
  // runs in append_runtime_event's transaction, so reconnects cannot lose a
  // still-pending wait when its original event falls out of the retained tail.
  if (event.type === "runtime_observation") {
    const session = getSession(db, event.sessionId);
    if (session) {
      const next = reduceRuntimeObservation(session.runtimeState, event);
      if (next !== session.runtimeState)
        db.prepare("UPDATE sessions SET runtime_state_json = ? WHERE id = ?").run(
          JSON.stringify(next),
          event.sessionId,
        );
    }
  }
  return Number(row.seq);
}

export type RuntimeEventSequenceBounds = {
  firstSequence: number;
  lastSequence: number;
};

/** The retained sequence window for a session, or zeros when it has no events. */
export function runtimeEventSequenceBounds(
  db: SessionStoreDatabase,
  sessionId: string,
): RuntimeEventSequenceBounds {
  const row = db
    .prepare(
      `
      SELECT COALESCE(MIN(seq), 0) AS first_sequence,
             COALESCE(MAX(seq), 0) AS last_sequence
      FROM runtime_events
      WHERE session_id = ?
    `,
    )
    .get(sessionId) as { first_sequence: number; last_sequence: number };
  return {
    firstSequence: Number(row.first_sequence),
    lastSequence: Number(row.last_sequence),
  };
}

/**
 * Read sequenced events in ascending order. Without a cursor this returns the
 * newest retained window; with a cursor it returns only newer retained rows.
 */
export function listSequencedRuntimeEvents(
  db: SessionStoreDatabase,
  sessionId: string,
  afterSequence?: number,
  keepLast: number = RUNTIME_EVENT_BUFFER_CAP,
): SequencedRuntimeEvent[] {
  const rows =
    afterSequence === undefined
      ? db
          .prepare(
            `
            SELECT seq, event_json FROM (
              SELECT seq, event_json FROM runtime_events
              WHERE session_id = ?
              ORDER BY seq DESC
              LIMIT ?
            )
            ORDER BY seq ASC
          `,
          )
          .all(sessionId, keepLast)
      : db
          .prepare(
            `
            SELECT seq, event_json FROM runtime_events
            WHERE session_id = ? AND seq > ?
            ORDER BY seq ASC
            LIMIT ?
          `,
          )
          .all(sessionId, afterSequence, keepLast);

  return rows.map((row) => {
    const record = row as Record<string, unknown>;
    return {
      sequence: Number(record.seq),
      event: runtimeEventFromRow(record),
    };
  });
}

/**
 * The last `keepLast` persisted events for a session, ordered oldest->newest.
 * Reads the newest N by `seq DESC` then re-sorts ascending, so the cap matches
 * the in-memory buffer's "keep the newest, evict the oldest" behaviour.
 */
export function listRuntimeEvents(
  db: SessionStoreDatabase,
  sessionId: string,
  keepLast: number = RUNTIME_EVENT_BUFFER_CAP,
): RuntimeEvent[] {
  // The replay table is only a compatibility import surface. Service readers
  // use retained snapshots, never a transient delta ring.
  const hasItems = db
    .prepare("SELECT 1 FROM conversation_items WHERE session_id = ? LIMIT 1")
    .get(sessionId);
  if (!hasItems)
    return listSequencedRuntimeEvents(db, sessionId, undefined, keepLast).map((item) => item.event);
  return retainedRuntimeEvents(db, sessionId, keepLast).map((item) => item.event);
}

/**
 * A session's usage events above a sequence mark, with the mark to resume from.
 *
 * The session/seq range is what makes this cheap: `idx_runtime_events_session_seq`
 * turns it into a seek, so SQLite skips past already-processed rows without
 * reading their `event_json` at all. Filtering on type alone cannot do that —
 * it has to decode every blob to know what it is, which is why the unbounded
 * form costs seconds on a cold cache and this one costs nothing.
 *
 * `nextSequence` is the session's highest sequence, NOT the highest usage
 * sequence. The mark records what has been EXAMINED; advancing it only past
 * matches would re-examine every non-usage event in between on every run, which
 * is the cost this exists to remove.
 */
export function listSessionUsageEventsAfter(
  db: SessionStoreDatabase,
  sessionId: string,
  afterSequence: number,
): { events: RuntimeEvent[]; nextSequence: number } {
  const bound = db
    .prepare("SELECT last_sequence AS max_seq FROM conversation_state WHERE session_id = ?")
    .get(sessionId) as { max_seq: number | null } | undefined;
  const nextSequence = Number(bound?.max_seq ?? afterSequence);
  if (nextSequence <= afterSequence) return { events: [], nextSequence: afterSequence };

  const rows = db
    .prepare(
      `
      SELECT last_sequence, event_json FROM conversation_items
      WHERE session_id = ?
        AND last_sequence > ?
        AND json_extract(event_json, '$.type') = 'usage'
      ORDER BY last_sequence ASC LIMIT 512
    `,
    )
    .all(sessionId, afterSequence);
  return {
    events: rows.map((row) => runtimeEventFromRow(row as Record<string, unknown>)),
    nextSequence:
      rows.length === 512
        ? Number((rows.at(-1) as { last_sequence: number }).last_sequence)
        : nextSequence,
  };
}

/**
 * Just the retained events the Claude harness backfills could possibly project.
 *
 * Both backfills scan every event they are handed and keep only the ones that
 * are a `tool_call` from `claude-code` named `Write` or `Artifact`. On a real
 * database that is a few hundred rows out of tens of thousands, so handing them
 * the whole table meant decoding ~99.5% of it to JavaScript objects in order to
 * discard it — seconds of blocked event loop on every boot, growing with
 * history.
 *
 * The predicate is pushed into SQL so the discarding happens in C, over the
 * stored text, without allocating. It is deliberately the CHEAP half of each
 * matcher's test: the matchers still run in full on what comes back, and they
 * still decide. Nothing here may reject an event a matcher would have accepted,
 * which is why it tests only the three scalar fields both agree on and leaves
 * the payload inspection (`claudePlanFileWrite`, `claudeArtifactInput`) alone.
 *
 * Ordered by timestamp because both backfills keep the LAST event they see for
 * a given key, so the order is what "latest" means. Reading session by session
 * made that "latest within whichever session happened to be iterated last",
 * which is only the same thing when a key never spans sessions. Chronological
 * order is what the backfills document themselves as doing.
 */
export function listClaudeHarnessBackfillCandidates(db: SessionStoreDatabase): RuntimeEvent[] {
  const rows = db
    .prepare(
      `
      SELECT ${CONVERSATION_EVENT_COLUMNS} FROM conversation_items item ${CONVERSATION_REPLY_JOIN}
      WHERE json_extract(item.event_json, '$.type') = 'tool_call'
        AND json_extract(item.event_json, '$.providerKind') = 'claude-code'
        AND json_extract(item.event_json, '$.name') IN ('Write', 'Artifact')
      ORDER BY json_extract(item.event_json, '$.timestamp') ASC, item.session_id ASC, item.last_sequence ASC
    `,
    )
    .all();
  return rows.map((row) => conversationEventFromRow(row as { event_json: string }));
}

/**
 * Delete a session's oldest rows beyond the cap, keeping only the newest
 * `keepLast`. Bounds per-session write growth (a long turn can emit thousands of
 * message chunks); called after each write-through insert.
 */
export function pruneRuntimeEvents(
  db: SessionStoreDatabase,
  sessionId: string,
  keepLast: number = RUNTIME_EVENT_BUFFER_CAP,
) {
  db.prepare(
    `
    DELETE FROM runtime_events
    WHERE session_id = ?
      AND seq NOT IN (
        SELECT seq FROM runtime_events
        WHERE session_id = ?
        ORDER BY seq DESC
        LIMIT ?
      )
  `,
  ).run(sessionId, sessionId, keepLast);
}

/** Drop every persisted event for a session (called on session delete/cleanup). */
export function deleteRuntimeEvents(db: SessionStoreDatabase, sessionId: string) {
  db.prepare("DELETE FROM runtime_active_work WHERE session_id = ?").run(sessionId);
  db.prepare("DELETE FROM runtime_event_receipts WHERE session_id = ?").run(sessionId);
  db.prepare("DELETE FROM runtime_events WHERE session_id = ?").run(sessionId);
}

// --- Provider instances -----------------------------------------------------

export function listProviderInstances(db: SessionStoreDatabase): ProviderInstanceRecord[] {
  return db
    .prepare("SELECT * FROM provider_instances ORDER BY id ASC")
    .all()
    .map((row) => providerInstanceFromRow(row as Record<string, unknown>));
}

export function getProviderInstance(
  db: SessionStoreDatabase,
  id: string,
): ProviderInstanceRecord | undefined {
  const rows = db.prepare("SELECT * FROM provider_instances WHERE id = ? LIMIT 1").all(id);
  const row = rows[0];
  return row ? providerInstanceFromRow(row as Record<string, unknown>) : undefined;
}

/**
 * Insert a NEW provider instance. Unlike `ensureProviderInstance` (INSERT OR
 * IGNORE, used for idempotent seeding) this is a plain INSERT, so a duplicate id
 * throws — CRUD callers check uniqueness first and surface a clean 4xx.
 */
export function insertProviderInstance(db: SessionStoreDatabase, instance: ProviderInstanceRecord) {
  db.prepare(
    `
    INSERT INTO provider_instances (
      id, kind, host_id, label, transport, config, enabled, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    instance.id,
    instance.kind,
    instance.hostId,
    instance.label,
    instance.transport,
    JSON.stringify(instance.config ?? {}),
    instance.enabled ? 1 : 0,
    instance.createdAt,
    instance.updatedAt,
  );
}

/**
 * Update an instance's mutable fields (label / transport / config / enabled /
 * updated_at). The id, kind and host are immutable routing keys and are matched
 * on, never rewritten.
 */
export function updateProviderInstance(db: SessionStoreDatabase, instance: ProviderInstanceRecord) {
  db.prepare(
    `
    UPDATE provider_instances
    SET label = ?, transport = ?, config = ?, enabled = ?, updated_at = ?
    WHERE id = ?
  `,
  ).run(
    instance.label,
    instance.transport,
    JSON.stringify(instance.config ?? {}),
    instance.enabled ? 1 : 0,
    instance.updatedAt,
    instance.id,
  );
}

export function deleteProviderInstance(db: SessionStoreDatabase, id: string) {
  db.prepare("DELETE FROM provider_instances WHERE id = ?").run(id);
}

/**
 * Idempotent seed: inserts the instance only when its id is absent, so
 * re-running at every startup never clobbers a user-edited instance.
 */
export function ensureProviderInstance(db: SessionStoreDatabase, instance: ProviderInstanceRecord) {
  db.prepare(
    `
    INSERT OR IGNORE INTO provider_instances (
      id, kind, host_id, label, transport, config, enabled, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    instance.id,
    instance.kind,
    instance.hostId,
    instance.label,
    instance.transport,
    JSON.stringify(instance.config ?? {}),
    instance.enabled ? 1 : 0,
    instance.createdAt,
    instance.updatedAt,
  );
}

// --- Provider session bindings ----------------------------------------------

export function listProviderSessionBindings(db: SessionStoreDatabase): ProviderSessionBinding[] {
  return db
    .prepare("SELECT * FROM provider_session_bindings")
    .all()
    .map((row) => providerSessionBindingFromRow(row as Record<string, unknown>));
}

export function getProviderSessionBinding(
  db: SessionStoreDatabase,
  sessionId: string,
): ProviderSessionBinding | undefined {
  const rows = db
    .prepare("SELECT * FROM provider_session_bindings WHERE session_id = ? LIMIT 1")
    .all(sessionId);
  const row = rows[0];
  return row ? providerSessionBindingFromRow(row as Record<string, unknown>) : undefined;
}

export function upsertProviderSessionBinding(
  db: SessionStoreDatabase,
  binding: ProviderSessionBinding,
) {
  db.prepare(
    `
    INSERT OR REPLACE INTO provider_session_bindings (
      session_id, provider_instance_id, adapter_session_id, resume_cursor, runtime_payload, status
    )
    VALUES (?, ?, ?, ?, ?, ?)
  `,
  ).run(
    binding.sessionId,
    binding.providerInstanceId,
    binding.adapterSessionId ?? null,
    binding.resumeCursor ?? null,
    binding.runtimePayload ? JSON.stringify(binding.runtimePayload) : null,
    binding.status,
  );
}

export function updateProviderSessionBindingStatus(
  db: SessionStoreDatabase,
  sessionId: string,
  status: SessionStatus,
) {
  db.prepare("UPDATE provider_session_bindings SET status = ? WHERE session_id = ?").run(
    status,
    sessionId,
  );
}

export function mergeProviderSessionBindingRuntimePayload(
  db: SessionStoreDatabase,
  sessionId: string,
  patch: Record<string, unknown>,
) {
  const row = db
    .prepare("SELECT runtime_payload FROM provider_session_bindings WHERE session_id = ?")
    .get(sessionId) as Record<string, unknown> | undefined;
  if (!row) return;
  let current: Record<string, unknown> = {};
  if (row.runtime_payload) {
    try {
      const parsed = JSON.parse(String(row.runtime_payload));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed;
    } catch {
      // Replace malformed legacy payloads with provider-owned metadata.
    }
  }
  db.prepare("UPDATE provider_session_bindings SET runtime_payload = ? WHERE session_id = ?").run(
    JSON.stringify({ ...current, ...patch }),
    sessionId,
  );
}

export function deleteProviderSessionBinding(db: SessionStoreDatabase, sessionId: string) {
  db.prepare("DELETE FROM provider_session_bindings WHERE session_id = ?").run(sessionId);
}

export function insertSession(db: SessionStoreDatabase, session: SessionRecord) {
  db.prepare(
    `
    INSERT INTO sessions (
      id,
      host_id,
      placement_owner_host_id,
      placement_epoch,
      context_id,
      runtime_adapter,
      status,
      title,
      prompt,
      context_mode,
      context_package_id,
      launch_options_json,
      adapter_session_id,
      parent_session_id,
      adapter_parent_session_id,
      forked_at,
      disposition,
      disposition_at,
      context_snapshot_json,
      external_claude_background_json,
      created_at,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    session.id,
    session.hostId,
    session.placement?.ownerHostId ?? session.hostId,
    session.placement?.epoch ?? 0,
    session.contextId,
    session.runtimeAdapter,
    session.status,
    session.title,
    session.prompt,
    session.contextMode ?? null,
    session.contextPackageId ?? null,
    session.launchOptions ? JSON.stringify(session.launchOptions) : null,
    session.adapterSessionId ?? null,
    session.parentSessionId ?? null,
    session.adapterParentSessionId ?? null,
    session.forkedAt ?? null,
    session.disposition ?? "open",
    session.dispositionAt ?? null,
    session.contextSnapshot ? JSON.stringify(session.contextSnapshot) : null,
    session.externalClaudeBackground ? JSON.stringify(session.externalClaudeBackground) : null,
    session.createdAt,
    session.updatedAt,
  );
  if (session.runtimeSummary)
    db.prepare("UPDATE sessions SET runtime_summary_json = ? WHERE id = ?").run(
      JSON.stringify(session.runtimeSummary),
      session.id,
    );
  if (session.runtimeState)
    db.prepare("UPDATE sessions SET runtime_state_json = ? WHERE id = ?").run(
      JSON.stringify(session.runtimeState),
      session.id,
    );
  // A newly persisted session owns its id again. Orphan recovery checks the
  // tombstone before calling this function, while ordinary launches use fresh
  // UUIDs; clearing here also makes an explicit restore deterministic.
  db.prepare("DELETE FROM session_tombstones WHERE session_id = ?").run(session.id);
}
