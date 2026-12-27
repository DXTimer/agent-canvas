import { countSqlCompilation, countSqlTime } from "./sql-time-budget";
import { countWrite } from "./write-census";
/**
 * Names the query that stalled the daemon, from data rather than from a theory.
 *
 * Every statement this process runs goes through the one synchronous SQLite
 * connection on the main thread, which is also the thread serving each terminal
 * WebSocket. A statement that takes a second is not slow in the abstract — for
 * that second the daemon accepts no keystroke, forwards no PTY output, and
 * answers no request. Input lag in the browser is the visible end of it.
 *
 * Finding which statement is doing that by reading call sites does not work:
 * the expensive ones are reached through timers and fan-out helpers, several
 * layers from anything named in a profile, and a CPU profile of a JIT-compiled
 * bun process symbolises the SQLite frames but not the JavaScript above them.
 * So the connection times its own statements and reports the offending SQL.
 *
 * Cost is one `performance.now()` pair per execution, against statements that
 * already cross into C. The threshold is deliberately far above any healthy
 * statement, so a quiet daemon logs nothing at all.
 */

const DEFAULT_THRESHOLD_MS = 250;
const SQL_EXCERPT_CHARS = 300;
const CALLER_FRAMES = 4;

/** Structural view of the bun:sqlite surface this wraps, narrowed for tests. */
export type TimedStatement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type TimedDatabase = {
  prepare(sql: string): TimedStatement;
  exec?(sql: string): unknown;
};

export type SlowStatementReport = {
  sql: string;
  method: "all" | "get" | "run" | "prepare" | "exec";
  durationMs: number;
  /** Rows returned by `all`; absent for `get`/`run`. */
  rows?: number;
  /** Daemon frames that led here, nearest first. */
  callers?: string[];
};

function collapse(sql: string) {
  const flat = sql.replace(/\s+/gu, " ").trim();
  return flat.length > SQL_EXCERPT_CHARS ? `${flat.slice(0, SQL_EXCERPT_CHARS)}…` : flat;
}

/**
 * Who ran it. Captured only once a statement is already known to be slow, so
 * the common path never builds a stack.
 *
 * The SQL alone repeatedly proved not to be enough: the same query is reached
 * from several places with completely different needs, and which one is firing
 * decides whether the fix is an index, a bound, or leaving it alone. Frames
 * from this file and from node internals are dropped so the first line is the
 * daemon code that actually asked.
 */
function callersOf(error: Error): string[] {
  return (
    (error.stack ?? "")
      .split("\n")
      .slice(1)
      .map((line) => line.trim())
      .filter(
        (line) =>
          line.includes("/packages/") &&
          !line.includes("slow-statement-log.ts:") &&
          // The census sits between the statement and its caller; naming it in
          // every report would push the frame that matters out of the window.
          !line.includes("write-census.ts:") &&
          !line.includes("node_modules"),
      )
      .slice(0, CALLER_FRAMES)
      // Keep the function name; shorten only the absolute path after it, so a
      // frame reads `theCaller (packages/daemon/src/...)` rather than either an
      // unreadable absolute path or a bare file with no name attached.
      .map((line) => line.replace(/^at\s+/u, "").replace(/\/.*\/packages\//u, "packages/"))
  );
}

/**
 * Wraps `db.prepare` and `db.exec` so explicit statements and transaction
 * acquisition are timed.
 *
 * Returns the same object, mutated: callers hold the connection in many places
 * and a replacement would leave them on the untimed original.
 */
export function installSlowStatementLog<T extends TimedDatabase>(
  db: T,
  options: {
    thresholdMs?: number;
    onSlow?: (report: SlowStatementReport) => void;
    now?: () => number;
  } = {},
): T {
  const thresholdMs = options.thresholdMs ?? DEFAULT_THRESHOLD_MS;
  const now = options.now ?? (() => performance.now());
  const onSlow =
    options.onSlow ??
    ((report: SlowStatementReport) => {
      const rows = report.rows === undefined ? "" : ` rows=${report.rows}`;
      const from = report.callers?.length
        ? `\n           from ${report.callers.join("\n           <- ")}`
        : "";
      console.error(
        `[slow-sql] ${report.durationMs.toFixed(0)}ms ${report.method}${rows} :: ${report.sql}${from}`,
      );
    });

  // Transaction acquisition happens in exec("BEGIN IMMEDIATE"), before any
  // prepared query runs. Timing only get/all/run hid those busy-handler sleeps.
  if (db.exec) {
    const originalExec = db.exec.bind(db) as (sql: string, ...params: unknown[]) => unknown;
    db.exec = ((sql: string, ...params: unknown[]) => {
      const started = now();
      try {
        return originalExec(sql, ...params);
      } finally {
        const durationMs = now() - started;
        countSqlTime(durationMs, now);
        countWrite(sql, durationMs, () => callersOf(new Error()));
        if (durationMs >= thresholdMs) {
          onSlow({
            sql: collapse(sql),
            method: "exec",
            durationMs,
            callers: callersOf(new Error()),
          });
        }
      }
    }) as T["exec"];
  }

  const originalPrepare = db.prepare.bind(db) as (sql: string) => TimedStatement;
  // The wrappers are cached alongside the statements they wrap. `prepare` now
  // resolves to a cached statement (see `openDaemonConnection`), so building a
  // fresh wrapper object per call would reintroduce per-call cost on the path
  // whose per-call cost this whole change exists to remove.
  const wrappers = new Map<string, TimedStatement>();

  db.prepare = ((sql: string) => {
    const cached = wrappers.get(sql);
    if (cached) return cached;

    // Timed, because compiling a statement was the single largest main-thread
    // cost in a profile of a stalling daemon and this log could not see it —
    // it wrapped `all`/`get`/`run` and left `prepare` alone. After warm-up this
    // should fire almost never; if it does not, the statement cache is missing.
    // Counted at compile time, not per execution: with statements cached, this
    // runs once per distinct statement, and what the census needs is which
    // statements execute — recorded below, per run.
    const compileStartedAt = now();
    const statement = originalPrepare(sql);
    const compileMs = now() - compileStartedAt;
    countSqlCompilation(compileMs, now);
    if (compileMs >= thresholdMs) {
      onSlow({ sql: collapse(sql), method: "prepare", durationMs: compileMs });
    }
    const excerpt = collapse(sql);

    // `finally`, not the success path: a statement that throws still held the
    // thread for as long as it ran, and that is the thing being measured.
    const time = <R>(method: SlowStatementReport["method"], run: () => R) => {
      const started = now();
      try {
        return run();
      } finally {
        const durationMs = now() - started;
        countSqlTime(durationMs, now);
        countWrite(sql, durationMs, () => callersOf(new Error()));
        if (durationMs >= thresholdMs) {
          onSlow({ sql: excerpt, method, durationMs, callers: callersOf(new Error()) });
        }
      }
    };

    const wrapper: TimedStatement = {
      all(...params: unknown[]) {
        const started = now();
        const result = statement.all(...params);
        const durationMs = now() - started;
        countSqlTime(durationMs, now);
        countWrite(sql, durationMs, () => callersOf(new Error()));
        if (durationMs >= thresholdMs) {
          onSlow({
            sql: excerpt,
            method: "all",
            durationMs,
            rows: result.length,
            callers: callersOf(new Error()),
          });
        }
        return result;
      },
      get(...params: unknown[]) {
        return time("get", () => statement.get(...params));
      },
      run(...params: unknown[]) {
        return time("run", () => statement.run(...params));
      },
    };
    wrappers.set(sql, wrapper);
    return wrapper;
  }) as T["prepare"];

  return db;
}

export const SLOW_STATEMENT_DEFAULT_THRESHOLD_MS = DEFAULT_THRESHOLD_MS;
