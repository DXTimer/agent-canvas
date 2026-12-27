import type { AttentionItemRecord } from "@agent-canvas/shared";
import { attentionFromRow } from "./records";
import { limitAttentionItem } from "../system/payload-limits";

type AttentionStoreStatement = {
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
};

export type AttentionStoreDatabase = {
  prepare(sql: string): AttentionStoreStatement;
};

export function listAttention(
  db: AttentionStoreDatabase,
  sessionId?: string,
): AttentionItemRecord[] {
  const sql = sessionId
    ? "SELECT * FROM attention_items WHERE session_id = ? ORDER BY created_at DESC"
    : "SELECT * FROM attention_items ORDER BY created_at DESC";
  const rows = sessionId ? db.prepare(sql).all(sessionId) : db.prepare(sql).all();
  return rows.map((row) => attentionFromRow(row as Record<string, unknown>));
}

export function persistAttention(db: AttentionStoreDatabase, item: AttentionItemRecord) {
  const bounded = limitAttentionItem(item);
  db.prepare(
    `
    INSERT INTO attention_items (id, host_id, session_id, node_id, type, severity, title, body, suggested_actions_json, created_at, resolved_at, state)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      severity = excluded.severity,
      title = excluded.title,
      body = excluded.body,
      suggested_actions_json = excluded.suggested_actions_json,
      resolved_at = excluded.resolved_at,
      state = excluded.state
  `,
  ).run(
    bounded.id,
    bounded.hostId,
    bounded.sessionId ?? null,
    bounded.nodeId ?? null,
    bounded.type,
    bounded.severity,
    bounded.title,
    bounded.body ?? null,
    bounded.suggestedActions ? JSON.stringify(bounded.suggestedActions) : null,
    bounded.createdAt,
    bounded.resolvedAt ?? null,
    bounded.state,
  );
}

/**
 * Resolve every open item for a session, in one statement, and return exactly
 * the ones it changed.
 *
 * This was a listing of the session's items, filtered in JavaScript, then one
 * full-row upsert per open item — rewriting title, body and actions to the
 * values they already held, because `state` was the only column changing. It
 * runs on every terminal submit.
 *
 * `RETURNING` is what makes the collapse safe rather than merely shorter. Each
 * of those upserts emitted a delta, and clients depend on them; re-reading the
 * session afterwards could not tell an item this call resolved from one
 * resolved a minute ago, so the rows have to come back from the write itself.
 */
export function resolveSessionAttentionItems(
  db: AttentionStoreDatabase,
  sessionId: string,
  resolvedAt: string,
  preserveQuestions = false,
): AttentionItemRecord[] {
  return db
    .prepare(
      `UPDATE attention_items SET state = 'resolved', resolved_at = ?
       WHERE session_id = ? AND state = 'open'
         AND id NOT LIKE 'approval:%'
         AND (? = 0 OR type <> 'question')
       RETURNING *`,
    )
    .all(resolvedAt, sessionId, preserveQuestions ? 1 : 0)
    .map((row) => attentionFromRow(row as Record<string, unknown>));
}
