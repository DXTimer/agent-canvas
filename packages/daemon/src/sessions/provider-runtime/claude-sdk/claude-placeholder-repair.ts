import type { Database } from "bun:sqlite";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Runs before worker/provider startup; never changes conversation audit evidence. */
export function repairClaudePlaceholderIdentities(db: Database): {
  repaired: string[];
  unrepaired: string[];
} {
  return db
    .transaction(() => {
      const result = { repaired: [] as string[], unrepaired: [] as string[] };
      const candidates = db
        .query<{ session_id: string; provider_instance_id: string }, []>(
          `
      SELECT b.session_id, b.provider_instance_id FROM provider_session_bindings b
      JOIN sessions s ON s.id = b.session_id
      JOIN provider_instances p ON p.id = b.provider_instance_id
      WHERE p.transport = 'claude-sdk' AND p.kind = 'claude-code'
        AND s.runtime_adapter = 'claude-code'
        AND b.adapter_session_id = b.session_id AND s.adapter_session_id = s.id
    `,
        )
        .all();
      const evidence = db.query<{ thread_id: string }, [string, string, string]>(`
      SELECT DISTINCT json_extract(event_json, '$.threadId') AS thread_id
      FROM conversation_items WHERE session_id = ?
        AND json_extract(event_json, '$.sessionId') = session_id
        AND json_extract(event_json, '$.providerInstanceId') = ?
        AND json_extract(event_json, '$.providerKind') = 'claude-code'
        AND json_extract(event_json, '$.type') = 'turn_finished'
        AND json_extract(event_json, '$.stopReason') = 'end_turn'
        AND json_extract(event_json, '$.parentThreadId') IS NULL
        AND json_extract(event_json, '$.parentTurnId') IS NULL
        AND json_type(event_json, '$.turnId') = 'text'
        AND length(json_extract(event_json, '$.turnId')) > 0
        AND json_type(event_json, '$.threadId') = 'text'
        AND json_extract(event_json, '$.threadId') != ?
      LIMIT 2
    `);
      for (const candidate of candidates) {
        const ids = evidence.all(
          candidate.session_id,
          candidate.provider_instance_id,
          candidate.session_id,
        );
        const nativeId = ids.length === 1 ? ids[0]!.thread_id : undefined;
        if (!nativeId || !UUID.test(nativeId)) {
          result.unrepaired.push(candidate.session_id);
          continue;
        }
        const changed = db
          .query(
            `UPDATE sessions SET adapter_session_id = ? WHERE id = ? AND adapter_session_id = id RETURNING id`,
          )
          .get(nativeId, candidate.session_id);
        if (!changed) {
          result.unrepaired.push(candidate.session_id);
          continue;
        }
        const bound = db
          .query(
            `UPDATE provider_session_bindings SET adapter_session_id = ?, resume_cursor = ? WHERE session_id = ? AND provider_instance_id = ? AND adapter_session_id = session_id RETURNING session_id`,
          )
          .get(nativeId, nativeId, candidate.session_id, candidate.provider_instance_id);
        if (!bound) throw new Error("Claude native identity changed during startup repair.");
        result.repaired.push(candidate.session_id);
      }
      return result;
    })
    .immediate();
}
