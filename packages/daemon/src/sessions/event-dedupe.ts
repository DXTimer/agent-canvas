/**
 * The dedupe identity of an event.
 *
 * Cross-source dedup asks one question — "has this session already recorded an
 * event with exactly this type, summary and body?" — and it asks it once per
 * ingested transcript line, on the daemon's main thread. Expressed as a literal
 * `WHERE type = ? AND summary = ? AND body = ?` no index can serve it: only
 * `session_id` is selective, so SQLite fetches every event the session has ever
 * recorded and materialises each full body to compare. That is linear in the
 * session's history and therefore quadratic over its lifetime; a session with
 * 59k events was measured at ~60ms per check, which is enough to keep the event
 * loop — and with it every terminal WebSocket — blocked more or less
 * permanently.
 *
 * Storing this hash on the row turns that scan into an index seek on
 * `(session_id, dedupe_hash)`.
 *
 * Hashed over the values as STORED, which are the length-limited ones: the
 * write side hashes after `limitEventRecord`, and the lookup side applies the
 * same limits before asking. Hashing the unlimited values on either side would
 * silently stop matching a truncated row.
 */

import { createHash } from "node:crypto";

/**
 * Length-prefixed rather than delimiter-joined. A delimiter — even NUL — can in
 * principle appear inside a summary or body, and would then let two different
 * field splits produce the same digest input.
 */
function lengthPrefixed(value: string) {
  return `${value.length}:${value}`;
}

/**
 * 128 bits of SHA-256. The collision budget here is one session's events, so
 * half a digest is far more than enough, and the shorter string keeps the index
 * compact on a table that already runs to hundreds of megabytes.
 */
export function eventDedupeHash(type: string, summary: string, body?: string): string {
  return createHash("sha256")
    .update(`${lengthPrefixed(type)}${lengthPrefixed(summary)}${lengthPrefixed(body ?? "")}`)
    .digest("hex")
    .slice(0, 32);
}
