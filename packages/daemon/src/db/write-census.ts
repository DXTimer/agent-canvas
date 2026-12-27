/**
 * Watches for writes issued on the MAIN connection after the server starts
 * serving, and is the enforcement that replaced a migration project.
 *
 * The database moved to a worker cluster by cluster, and the goal was once "no
 * writes on the runtime connection", enforced by opening it `query_only`. That
 * goal was reached for every write that a serving daemon actually performs —
 * per event, per chunk, per request — and abandoned for the roughly hundred
 * administrative statements that remain: backup, workflow, connector plumbing,
 * paths that may not run for days. Migrating those would mean cutting an
 * atomicity envelope for each one without any instrument able to check the
 * result, which is the inverse of how every other change here was made.
 *
 * So the invariant changed shape. Not "no main-connection write after serving",
 * which was aspirational, unenforced, and able to rot silently — but "no
 * UNOBSERVED main-connection write after serving", which this enforces from the
 * moment it is installed: it reports every one, and throws where throwing is
 * safe.
 *
 * Two modes, because the risk profiles differ. A write from new code arriving
 * next year almost certainly arrives with a test, and in a harness that sets
 * `AGENT_CANVAS_STRICT_MAIN_WRITES=1` it fails immediately — enforcement by
 * construction for everything written from here on. The legacy cold paths log
 * instead, which is proportionate: they have been safe for the daemon's whole
 * life, and crashing a backup at 3am to make a point about architecture would
 * be a worse bug than the one being prevented.
 *
 * The log is also the census, promoted to always-on. That matters because a
 * source-level sweep cannot answer this question — the same statement runs on
 * the worker or on main depending on who calls it — and because the runtime
 * signal has twice found writers that reading the code did not: the
 * orchestration-credential touch on every runtime event was invisible until it
 * fired.
 */

const strict = process.env.AGENT_CANVAS_STRICT_MAIN_WRITES === "1";
/** Set to see the full tally on an interval; the guardrail itself is always on. */
const verbose = process.env.AGENT_CANVAS_WRITE_CENSUS === "1";

let serving = false;
const counts = new Map<string, { count: number; totalMs: number }>();
/** One report per statement shape, so a cold path in a loop cannot flood the log. */
const reported = new Set<string>();

/** Called once the server is accepting connections; writes after this count. */
export function markServing() {
  serving = true;
}

function shape(sql: string): string | undefined {
  const match = /^\s*(insert(?:\s+or\s+\w+)?\s+into|update|delete\s+from)\s+([A-Za-z_][\w]*)/i.exec(
    sql,
  );
  if (!match) return undefined;
  return `${match[1]!.split(/\s+/)[0]!.toLowerCase()} ${match[2]!.toLowerCase()}`;
}

/**
 * @param callers Resolved LAZILY, and only when this shape is about to be
 * reported for the first time. Building a stack trace per write would tax every
 * write to describe the handful that are new, which is the cost model this
 * whole program spent its length removing.
 */
export function countWrite(sql: string, durationMs = 0, callers?: () => string[]) {
  if (!serving) return;
  const key = shape(sql);
  if (!key) return;

  const entry = counts.get(key) ?? { count: 0, totalMs: 0 };
  entry.count += 1;
  entry.totalMs += durationMs;
  counts.set(key, entry);

  if (reported.has(key)) return;
  reported.add(key);

  const from = callers?.() ?? [];
  const trace = from.length ? `\n           from ${from.join("\n           <- ")}` : "";

  if (strict) {
    throw new Error(
      `Main-connection write after the server started serving: ${key}.${trace}\n` +
        `Writes belong on the database worker — add an operation in db-ops.ts and call it ` +
        `through the client. Unset AGENT_CANVAS_STRICT_MAIN_WRITES to downgrade this to a warning.`,
    );
  }
  // Once per statement shape, with the call site, so each report is a
  // ready-made backlog item rather than a thing to go hunting for.
  console.warn(`[main-write] ${key} ran on the main connection after serving began.${trace}`);
}

/** Everything counted so far, most expensive first. */
export function writeCensus(): { statement: string; count: number; totalMs: number }[] {
  return [...counts]
    .map(([statement, entry]) => ({ statement, ...entry }))
    .sort((a, b) => b.totalMs - a.totalMs || b.count - a.count);
}

export function reportWriteCensus() {
  if (!verbose) return;
  const rows = writeCensus();
  if (!rows.length) {
    console.error("[write-census] no main-connection writes since the server started serving");
    return;
  }
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  const totalMs = rows.reduce((sum, row) => sum + row.totalMs, 0);
  console.error(
    `[write-census] ${total} main-connection writes holding ${totalMs.toFixed(0)}ms since serving began:\n` +
      rows
        .map(
          (row) =>
            `             ${row.totalMs.toFixed(1).padStart(8)}ms  ${String(row.count).padStart(5)}x  ${row.statement}`,
        )
        .join("\n"),
  );
}

/** For tests. */
export function resetWriteCensus() {
  serving = false;
  counts.clear();
  reported.clear();
}
