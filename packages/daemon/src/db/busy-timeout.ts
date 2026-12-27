/**
 * How long a connection waits for a lock before giving up.
 *
 * EVERY connection the daemon opens on the database file must set this, and
 * this module exists so that "every" is enforced by a function rather than
 * asserted by a comment. While the migration to the worker is in flight, the
 * main thread and the worker are both open on the same WAL file, so a statement
 * on one can find the other mid-transaction. Without the pragma the loser does
 * not wait — it fails instantly with SQLITE_BUSY, which surfaces as a daemon
 * that dies on a routine write.
 *
 * That is not hypothetical: it took down a boot. The worker set the pragma, the
 * main connection did not, and the gap survived review because the test that
 * covers contention set the pragma on its own test connection instead of
 * opening the connection the way production does. Tests now go through
 * `openDaemonConnection` for exactly that reason.
 */

import { Database } from "bun:sqlite";

export const BUSY_TIMEOUT_MS = 5000;

/** Applies the pragma to a connection someone else opened. */
export function applyBusyTimeout(db: { exec(sql: string): unknown }) {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
}

/**
 * Compiles each distinct statement once per connection.
 *
 * There are ~874 `prepare` call sites and every one passes a literal string, so
 * every one recompiled its SQL on every call. A CPU profile of a stalling
 * daemon put statement COMPILATION at 20% of main-thread self time — twice what
 * executing the statements cost — and it was invisible to the slow-statement
 * log, which times `all`/`get`/`run` but not `prepare`.
 *
 * Applied here rather than at the call sites for the same reason busy_timeout
 * is: 874 sites cannot be fixed by remembering to.
 *
 * NOT bun's `query`, which is its caching variant: `query` calls `prepare`
 * internally, so routing `prepare` to it recurses until the stack is exhausted.
 * This caches over the original.
 *
 * Sharing one cached statement across call sites is safe because every use runs
 * to completion synchronously — `get`, `all` and `run` bind their parameters
 * and materialise before returning, so two uses cannot interleave on one
 * thread. `iterate` would break that: a lazy cursor can escape across an await
 * and resume after another caller has rebound the same statement. It is used
 * nowhere in this codebase, and must not start being used on a cached one.
 *
 * Bounded, because one call site builds `IN (?, ?, …)` lists whose arity varies
 * with the request, and an unbounded map keyed by SQL text would grow with it.
 * The cap is far above the number of distinct literal statements the daemon
 * has, so in practice only that site's variants are ever evicted.
 */
const STATEMENT_CACHE_LIMIT = 2_000;

function cachePreparedStatements(db: Database) {
  const compile = db.prepare.bind(db) as (sql: string) => unknown;
  const cache = new Map<string, unknown>();

  db.prepare = ((sql: string) => {
    const cached = cache.get(sql);
    if (cached) return cached;
    const statement = compile(sql);
    // Simple bound: once full, start over rather than track recency. Evicted
    // statements are finalized by the driver when collected, and the daemon's
    // real working set is a few hundred distinct statements.
    if (cache.size >= STATEMENT_CACHE_LIMIT) cache.clear();
    cache.set(sql, statement);
    return statement;
  }) as typeof db.prepare;
}

/** Opens a connection on the daemon database, configured the way every one must be. */
export function openDaemonConnection(
  databasePath: string,
  options?: { create?: boolean; readonly?: boolean },
) {
  const db = options?.readonly
    ? new Database(databasePath, { readonly: true })
    : options?.create
      ? new Database(databasePath, { create: true })
      : new Database(databasePath);
  applyBusyTimeout(db);
  cachePreparedStatements(db);
  return db;
}
