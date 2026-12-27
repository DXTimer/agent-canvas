/**
 * The thread that owns the database.
 *
 * Opens its own connection to the same WAL file, registers the operation table,
 * and answers one message at a time. The writer keeps FIFO admission ordering.
 * A separate read-only instance serves bounded history/recovery snapshots so
 * those reads cannot occupy the writer queue. Each snapshot uses a read
 * transaction and its durable sequence head; replay only publishes deltas up
 * to that head.
 *
 * It does not migrate. Migrations run once at boot on the main thread before
 * this worker exists, so there is exactly one writer of schema and no window in
 * which two connections disagree about it.
 */

import { Database } from "bun:sqlite";
import { openDaemonConnection } from "../busy-timeout";
import { assertSchemaMigrated } from "../migrations";
import { installSlowStatementLog } from "../slow-statement-log";
import { runDbOp } from "./db-ops";
import {
  serializeError,
  type DbRequest,
  type DbResponse,
  type DbWorkerInit,
  type DbWorkerReady,
} from "./db-protocol";

declare const self: Worker;

let db: Database | undefined;
let readonly = false;

function post(message: DbResponse | DbWorkerReady) {
  self.postMessage(message);
}

function open(init: DbWorkerInit) {
  const opened = openDaemonConnection(init.databasePath, { readonly: init.readonly });
  readonly = !!init.readonly;
  // Asserted, never migrated. Exactly one connection migrates — the boot-scope
  // one on the main thread, before this worker exists — so there is no window
  // in which two connections disagree about the schema, and a stale file fails
  // at open rather than at the first query that misses a column.
  assertSchemaMigrated(opened, init.expectedMigrationId);
  if (init.slowStatementThresholdMs > 0) {
    installSlowStatementLog(opened, {
      thresholdMs: init.slowStatementThresholdMs,
      onSlow: (report) => {
        const rows = report.rows === undefined ? "" : ` rows=${report.rows}`;
        const from = report.callers?.length
          ? `\n           from ${report.callers.join("\n           <- ")}`
          : "";
        // Tagged, because a statement's thread is now part of its diagnosis:
        // anything still reported as `main` after the migration is a leak.
        console.error(
          `[slow-sql worker] ${report.durationMs.toFixed(0)}ms ${report.method}${rows} :: ${report.sql}${from}`,
        );
      },
    });
  }
  return opened;
}

self.onmessage = (event: MessageEvent) => {
  const message = event.data as DbWorkerInit | DbRequest;

  if ((message as DbWorkerInit).kind === "init") {
    try {
      db = open(message as DbWorkerInit);
      post({ kind: "ready" });
    } catch (error) {
      post({ kind: "failed", error: serializeError(error) });
    }
    return;
  }

  const request = message as DbRequest;
  const startedAt = performance.now();
  if (!db) {
    post({
      id: request.id,
      ok: false,
      error: { name: "Error", message: "Database worker received a request before init." },
      execMs: 0,
    });
    return;
  }
  try {
    if (
      readonly &&
      ![
        "health",
        "read_retained_runtime_events",
        "read_runtime_snapshot",
        "read_usage_events",
        "read_conversation_history",
        "read_tool_output",
        "read_runtime_jsonl_page",
        "read_runtime_jsonl_last",
        "find_codex_rollout_path",
        "discover_codex_session_id",
      ].includes(request.op)
    )
      throw new Error(`Read worker refuses mutation operation ${request.op}.`);
    const result = runDbOp(db, request.op, request.payload);
    post({ id: request.id, ok: true, result, execMs: performance.now() - startedAt });
  } catch (error) {
    post({
      id: request.id,
      ok: false,
      error: serializeError(error),
      execMs: performance.now() - startedAt,
    });
  }
};
