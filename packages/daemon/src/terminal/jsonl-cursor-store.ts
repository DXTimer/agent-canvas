import type { DbClient } from "../db/worker/db-client";
import type { JsonlTailCursor } from "./jsonl-tail";

/**
 * Where each file reader has got to, cached in memory and persisted off-thread.
 *
 * This used to be a `Map` subclass that wrote to SQLite inside `set`. That shape
 * could not survive the database moving to a worker: `Map.set` must return
 * synchronously, so the write could only be fire-and-forget, and this is
 * precisely the write whose ordering carries the durability guarantee — an
 * offset that lands before the work derived from those bytes strands them
 * permanently, because nothing re-reads a file below its recorded offset.
 *
 * So persistence is explicit and awaited instead of hidden in a mutation. Reads
 * stay synchronous and in memory, where they are cheap and where the hot path
 * needs them.
 */

export type JsonlCursorSource = "claude-hooks" | "claude-transcripts" | (string & {});

export type JsonlCursorStore = {
  get(stateKey: string): JsonlTailCursor | undefined;
  has(stateKey: string): boolean;
  /** Awaited: this must land after the writes derived from the bytes it covers. */
  persist(stateKey: string, cursor: JsonlTailCursor): Promise<void>;
  forget(stateKey: string): Promise<void>;
  /** Forget every position belonging to a session, on delete or reset. */
  forgetSession(sessionId: string): Promise<void>;
};

type CursorStatement = {
  all(...params: unknown[]): unknown[];
};

export type JsonlCursorDatabase = {
  prepare(sql: string): CursorStatement;
};

function sessionIdFromStateKey(stateKey: string) {
  const separator = stateKey.indexOf(":");
  return separator === -1 ? stateKey : stateKey.slice(0, separator);
}

function parseCursor(value: string): JsonlTailCursor | undefined {
  try {
    const cursor = JSON.parse(value) as Partial<JsonlTailCursor>;
    if (typeof cursor === "number") return cursor as JsonlTailCursor;
    if (cursor && typeof cursor === "object" && typeof cursor.offset === "number") {
      return cursor as JsonlTailCursor;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Hydrates once from the connection it is given, then writes through the worker.
 *
 * The split matches the rest of the migration: the read is a single bounded
 * query at construction, on the main connection, before anything is served; the
 * writes are per-pass and frequent, so they go where writes go.
 */
export function createPersistentJsonlCursorStore(
  db: JsonlCursorDatabase,
  client: DbClient,
  source: JsonlCursorSource,
  now: () => string = () => new Date().toISOString(),
): JsonlCursorStore {
  const cursors = new Map<string, JsonlTailCursor>();
  const rows = db
    .prepare(`SELECT state_key, cursor_json FROM runtime_file_cursors WHERE source = ?`)
    .all(source) as Array<{ state_key: string; cursor_json: string }>;
  for (const row of rows) {
    const cursor = parseCursor(row.cursor_json);
    if (cursor !== undefined) cursors.set(row.state_key, cursor);
  }

  return {
    get: (stateKey) => cursors.get(stateKey),
    has: (stateKey) => cursors.has(stateKey),
    async persist(stateKey, cursor) {
      cursors.set(stateKey, cursor);
      await client.call("persist_jsonl_cursor", {
        source,
        stateKey,
        sessionId: sessionIdFromStateKey(stateKey),
        cursorJson: JSON.stringify(cursor),
        updatedAt: now(),
      });
    },
    async forget(stateKey) {
      cursors.delete(stateKey);
      await client.call("delete_jsonl_cursor", { source, stateKey });
    },
    async forgetSession(sessionId) {
      forgetSessionKeys(cursors, sessionId);
      await client.call("delete_session_jsonl_cursors", { source, sessionId });
    },
  };
}

/** A state key is either the session id itself or `sessionId:path`. */
function forgetSessionKeys(cursors: Map<string, JsonlTailCursor>, sessionId: string) {
  const prefix = `${sessionId}:`;
  for (const key of [...cursors.keys()]) {
    if (key === sessionId || key.startsWith(prefix)) cursors.delete(key);
  }
}

/** Non-persistent, for tests and for readers whose position need not survive. */
export function createMemoryJsonlCursorStore(): JsonlCursorStore {
  const cursors = new Map<string, JsonlTailCursor>();
  return {
    get: (stateKey) => cursors.get(stateKey),
    has: (stateKey) => cursors.has(stateKey),
    async persist(stateKey, cursor) {
      cursors.set(stateKey, cursor);
    },
    async forget(stateKey) {
      cursors.delete(stateKey);
    },
    async forgetSession(sessionId) {
      forgetSessionKeys(cursors, sessionId);
    },
  };
}
