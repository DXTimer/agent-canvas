import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "./schema";
import { MIGRATIONS, appliedMigrationIds, runMigrations } from "./migrations";

const TABLES = [
  "workflow_execution_runs",
  "workflow_execution_steps",
  "workflow_execution_attempts",
  "workflow_execution_decisions",
  "workflow_execution_evidence",
  "workflow_execution_artifacts",
] as const;

function tableExists(db: Database, name: string): boolean {
  return Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function tableColumns(db: Database, name: string): string[] {
  return (db.prepare(`PRAGMA table_info(${name})`).all() as Array<{ name: string }>).map(
    (column) => column.name,
  );
}

test("fresh schema includes generic workflow execution projections", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  for (const table of TABLES) expect(tableExists(db, table)).toBe(true);
  const applied = appliedMigrationIds(db);
  expect(applied.has("0043-workflow-execution-runs")).toBe(true);
  expect(applied.has("0046-workflow-execution-cancellation-actor")).toBe(true);
  expect(tableColumns(db, "workflow_execution_runs")).toContain("cancelled_by_json");
  db.close();
});

test("0043 upgrades a database whose baseline predates generic execution", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  for (const table of [...TABLES].reverse()) db.exec(`DROP TABLE ${table}`);
  db.prepare("DELETE FROM schema_migrations WHERE id IN (?, ?)").run(
    "0043-workflow-execution-runs",
    "0046-workflow-execution-cancellation-actor",
  );

  runMigrations(db);

  for (const table of TABLES) expect(tableExists(db, table)).toBe(true);
  expect(appliedMigrationIds(db).has("0043-workflow-execution-runs")).toBe(true);
  db.prepare(
    `INSERT INTO workflow_execution_runs
     (id, workflow_id, workflow_version, workflow_digest, status, version_snapshot_json,
      resolved_executions_json, inputs_json, outputs_json, started_by_json, created_at, updated_at)
     VALUES ('run-1', 'workflow-1', 1, 'digest-1', 'running', '{}', '{}', '{}', '{}', '{}',
      '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z')`,
  ).run();
  expect(
    db.prepare("SELECT workflow_digest FROM workflow_execution_runs WHERE id = 'run-1'").get(),
  ).toEqual({ workflow_digest: "digest-1" });
  db.close();
});

test("the cancellation actor migration upgrades an already-applied original 0043 without losing data", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  for (const migration of MIGRATIONS) {
    if (migration.id === "0044-workflow-improvement-records") break;
    migration.up(db);
    db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
      migration.id,
      "2026-09-08T00:00:00.000Z",
    );
  }
  db.prepare(
    `INSERT INTO workflow_execution_runs
     (id, workflow_id, workflow_version, workflow_digest, status, version_snapshot_json,
      resolved_executions_json, inputs_json, outputs_json, started_by_json, created_at, updated_at,
      cancelled_at, cancellation_reason)
     VALUES ('existing-run', 'workflow-1', 1, 'digest-1', 'cancelled', '{}', '{}', '{}', '{}',
      '{"kind":"human","id":"author"}', '2026-09-08T00:00:00.000Z',
      '2026-09-08T00:01:00.000Z', '2026-09-08T00:01:00.000Z', 'operator request')`,
  ).run();

  expect(tableColumns(db, "workflow_execution_runs")).not.toContain("cancelled_by_json");

  runMigrations(db);
  runMigrations(db);

  expect(tableColumns(db, "workflow_execution_runs")).toContain("cancelled_by_json");
  expect(appliedMigrationIds(db).has("0046-workflow-execution-cancellation-actor")).toBe(true);
  expect(
    db
      .prepare(
        `SELECT id, workflow_digest, status, cancellation_reason, cancelled_by_json
         FROM workflow_execution_runs WHERE id = 'existing-run'`,
      )
      .get(),
  ).toEqual({
    id: "existing-run",
    workflow_digest: "digest-1",
    status: "cancelled",
    cancellation_reason: "operator request",
    cancelled_by_json: null,
  });
  db.close();
});
