/**
 * Total main-thread time spent inside SQLite, per wall-clock second.
 *
 * The slow-statement log reports any single statement over a threshold. That
 * instrument is structurally blind to the failure it was built to catch: a
 * thousand statements of half a millisecond block the loop for half a second
 * and every one of them is under every threshold. A profile of a stalling
 * daemon found exactly that — long stalls with nothing in any log — and the
 * largest single cost was statement COMPILATION, which the slow-statement log
 * did not even wrap.
 *
 * So this counts instead of thresholding. It fires on a thousand fast
 * statements exactly as loudly as on one slow one, which is the direction the
 * other instrument could not fail in.
 *
 * The budget is a fraction of a second of database work per second of wall
 * clock. Above it, the thread is spending a visible share of its time in SQLite
 * rather than serving terminals, whatever the shape of the statements.
 */

const WINDOW_MS = 1_000;
/** Report above this share of a window spent inside SQLite on this thread. */
const DEFAULT_BUDGET_RATIO = 0.2;

export type SqlTimeWindow = {
  /** Milliseconds inside SQLite during the window. */
  sqlMs: number;
  /** Statements executed, so a thousand fast ones can be told from one slow one. */
  statements: number;
  /** Statements compiled — nonzero here after warm-up means the cache is missing. */
  compilations: number;
};

let windowStartedAt: number | undefined;
let sqlMs = 0;
let statements = 0;
let compilations = 0;
let budgetRatio = DEFAULT_BUDGET_RATIO;
const defaultReport = (window: SqlTimeWindow, windowMs: number) => {
  const share = ((window.sqlMs / windowMs) * 100).toFixed(0);
  const compiled = window.compilations ? ` compiled=${window.compilations}` : "";
  console.error(
    `[sql-budget] ${window.sqlMs.toFixed(0)}ms of SQL in ${windowMs.toFixed(0)}ms (${share}% of the thread) ` +
      `across ${window.statements} statements${compiled}`,
  );
};
let report = defaultReport;

export function configureSqlTimeBudget(options: {
  budgetRatio?: number;
  onOverBudget?: (window: SqlTimeWindow, windowMs: number) => void;
}) {
  if (options.budgetRatio !== undefined) budgetRatio = options.budgetRatio;
  if (options.onOverBudget) report = options.onOverBudget;
}

/** Called by the statement wrapper for every execution. */
function accumulateSqlTime(durationMs: number, compilation: boolean, now: () => number) {
  const at = now();
  windowStartedAt ??= at - durationMs;
  // A statement can cross the window boundary by seconds. Account for it
  // before closing that window, rather than charging the following one for
  // SQL that happened before that window began (which produced shares >100%).
  sqlMs += durationMs;
  if (compilation) compilations += 1;
  else statements += 1;
  const elapsed = at - windowStartedAt;
  if (elapsed >= WINDOW_MS) {
    if (sqlMs / elapsed >= budgetRatio) report({ sqlMs, statements, compilations }, elapsed);
    windowStartedAt = at;
    sqlMs = 0;
    statements = 0;
    compilations = 0;
  }
}

export function countSqlTime(durationMs: number, now: () => number = () => performance.now()) {
  accumulateSqlTime(durationMs, false, now);
}

/** Called when a statement is actually compiled, as opposed to served from cache. */
export function countSqlCompilation(
  durationMs: number,
  now: () => number = () => performance.now(),
) {
  accumulateSqlTime(durationMs, true, now);
}

/** For tests. */
export function resetSqlTimeBudget() {
  windowStartedAt = undefined;
  sqlMs = 0;
  statements = 0;
  compilations = 0;
  budgetRatio = DEFAULT_BUDGET_RATIO;
  report = defaultReport;
}
