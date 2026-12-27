/**
 * How far the usage reconciliation has already read each session's events.
 *
 * The reconciliation exists to catch usage that the live ingest path missed —
 * events persisted while the daemon was down, or predating the path entirely.
 * Without a mark it re-read every retained event on every start to discover
 * that there was nothing to do: on a real database, 76,000 rows decoded to find
 * 151, reporting no change, seconds of blocked thread, growing with history.
 *
 * A mark makes the steady state read approximately nothing. It is per session
 * because `runtime_events.seq` is per session (see `insertRuntimeEvent`), and it
 * is safe against the ring buffer's pruning because sequences only ascend:
 * anything pruned sits below a mark that already passed it.
 *
 * Stored in `runtime_file_cursors`, which is already the generic
 * "how far has this reader got" table rather than anything specific to files.
 * The rows are excluded from backups, so a restored database simply reconciles
 * once from zero — which is correct, not a loss.
 */

const SOURCE = "usage-reconciliation";

import type { DbClient } from "../db/worker/db-client";

type CursorStatement = {
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
};

export type ReconciliationCursorDatabase = {
  prepare(sql: string): CursorStatement;
};

export function readUsageReconciliationCursors(
  db: ReconciliationCursorDatabase,
): Map<string, number> {
  const rows = db
    .prepare("SELECT state_key, cursor_json FROM runtime_file_cursors WHERE source = ?")
    .all(SOURCE) as Array<{ state_key: string; cursor_json: string }>;
  const cursors = new Map<string, number>();
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.cursor_json) as { sequence?: unknown };
      // A malformed row must not wedge reconciliation forever; treating it as
      // absent costs one re-read and then overwrites it.
      if (typeof parsed.sequence === "number" && Number.isFinite(parsed.sequence)) {
        cursors.set(row.state_key, parsed.sequence);
      }
    } catch {
      continue;
    }
  }
  return cursors;
}

/**
 * Written on the worker, and awaited, for the same reason the ingest cursors
 * are: a mark that outruns the writes it covers is unrecoverable, and one that
 * lags them merely repeats work the id pre-check discards. A from-scratch
 * repair writes one of these per session, which a census of a serving daemon
 * found to be the largest remaining group of main-connection writes.
 */
export async function writeUsageReconciliationCursor(
  client: DbClient,
  sessionId: string,
  sequence: number,
  updatedAt: string,
) {
  await client.call("persist_jsonl_cursor", {
    source: SOURCE,
    stateKey: sessionId,
    sessionId,
    cursorJson: JSON.stringify({ sequence }),
    updatedAt,
  });
}

/** Forget every mark, so the next run re-reads all retained history. */
export async function clearUsageReconciliationCursors(client: DbClient) {
  await client.call("clear_jsonl_cursor_source", { source: SOURCE });
}
