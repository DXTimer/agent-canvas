import type { SessionStoreDatabase } from "../sessions/store";
import { stableId } from "../system/ids";

/** Called only for an old transcript cursor, never on tokens or unchanged polls. */
export function pendingClaudeTaskFactIds(
  db: SessionStoreDatabase,
  localHostId: string,
  sessionId: string,
  childId?: string,
): string[] {
  const active = db
    .prepare(
      `SELECT w.work_key, s.adapter_session_id AS nativeId
    FROM runtime_active_work w JOIN sessions s ON s.id = w.session_id
    WHERE s.id = ? AND s.host_id = ? AND COALESCE(s.placement_owner_host_id, s.host_id) = s.host_id
    AND w.kind IN ('agent', 'background')`,
    )
    .all(sessionId, localHostId) as { work_key: string; nativeId?: string }[];
  if (!active.length) return [];
  const keys = new Set(active.map((row) => row.work_key));
  const nativeRoot = active[0]!.nativeId ?? sessionId;
  const identities = db
    .prepare(
      `SELECT DISTINCT json_extract(event_json, '$.threadId') AS threadId,
    json_extract(event_json, '$.workId') AS workId FROM conversation_items
    WHERE session_id = ? AND json_extract(event_json, '$.type') = 'child_work_status'
    ${childId ? "AND COALESCE(json_extract(event_json, '$.threadId'), '') = ?" : ""}`,
    )
    .all(sessionId, ...(childId ? [childId] : [])) as { threadId: string; workId: string }[];
  return [
    ...new Set(
      identities
        .filter(
          ({ threadId, workId }) =>
            keys.has(stableId(JSON.stringify([threadId, workId]))) ||
            keys.has(stableId(JSON.stringify([nativeRoot, workId]))),
        )
        .map(({ workId }) => workId),
    ),
  ];
}

/** Eligibility only: never load a session's prompt, resolved receipts or read-model decoration. */
export function needsClaudeTranscriptStatusReconciliation(
  db: SessionStoreDatabase,
  localHostId: string,
  sessionId: string,
  childId?: string,
): boolean {
  if (childId) {
    const row = db
      .prepare(
        `SELECT s.adapter_session_id AS nativeId, b.adapter_session_id AS currentNativeId,
        json_extract(CASE WHEN json_valid(s.runtime_summary_json) THEN s.runtime_summary_json ELSE '{}' END,
          '$.activeChildren') AS activeChildren
      FROM sessions s LEFT JOIN provider_session_bindings b ON b.session_id = s.id
      WHERE s.id = ? AND s.host_id = ?
        AND COALESCE(s.placement_owner_host_id, s.host_id) = s.host_id`,
      )
      .get(sessionId, localHostId) as
      | { nativeId: string | null; currentNativeId: string | null; activeChildren: string | null }
      | undefined;
    if (!row?.activeChildren) return false;
    try {
      const children = JSON.parse(row.activeChildren) as Record<string, string>;
      return [row.nativeId ?? sessionId, row.currentNativeId].some(
        (root) => root && Boolean(children?.[stableId(JSON.stringify([root, childId]))]),
      );
    } catch {
      return false;
    }
  }
  if (
    db
      .prepare(
        `SELECT 1 FROM runtime_active_work w JOIN sessions s ON s.id = w.session_id
    WHERE s.id = ? AND s.host_id = ? AND COALESCE(s.placement_owner_host_id, s.host_id) = s.host_id
    AND w.kind IN ('agent', 'background') LIMIT 1`,
      )
      .get(sessionId, localHostId)
  )
    return true;
  // SQLite returns one bit instead of allocating the full durable observation
  // object in JavaScript on every unchanged transcript refresh. Resolved receipts
  // can be megabytes; only an older root wait can justify the bounded tail read.
  // Reject blobs with no possible waiting value before walking their receipts.
  // Escaped ASCII must take the exact JSON path too (e.g. "\u0077aiting").
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM sessions s,
      json_each(CASE WHEN json_valid(s.runtime_state_json) THEN s.runtime_state_json ELSE '{}' END,
        '$.attention') wait
    WHERE s.id = ? AND s.host_id = ?
      AND COALESCE(s.placement_owner_host_id, s.host_id) = s.host_id
      AND (instr(CAST(s.runtime_state_json AS BLOB), CAST('"waiting"' AS BLOB)) > 0
        OR instr(CAST(s.runtime_state_json AS BLOB), CAST('\\u00' AS BLOB)) > 0)
      AND wait.type = 'object'
      AND json_extract(wait.value, '$.state') = 'waiting'
      AND COALESCE(json_extract(wait.value, '$.parentThreadId'), '') = ''
      AND julianday(json_extract(wait.value, '$.timestamp')) < julianday(json_extract(
        CASE WHEN json_valid(s.runtime_summary_json) THEN s.runtime_summary_json ELSE '{}' END,
        '$.lastRootTurnFinishedAt'))
    LIMIT 1`,
      )
      .get(sessionId, localHostId),
  );
}
