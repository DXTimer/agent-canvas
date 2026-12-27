import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "./schema";
import { appliedMigrationIds, runMigrations } from "./migrations";

function tableExists(db: Database, name: string): boolean {
  return Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

test("fresh schema includes durable workflow agent executions", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  expect(tableExists(db, "workflow_agent_executions")).toBe(true);
  expect(appliedMigrationIds(db).has("0042-workflow-agent-executions")).toBe(true);
  db.close();
});

test("0042 upgrades a database whose baseline predates agent executions", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.exec(`
    DROP TABLE workflow_agent_executions;
    DELETE FROM schema_migrations WHERE id = '0042-workflow-agent-executions';
  `);

  runMigrations(db);

  expect(tableExists(db, "workflow_agent_executions")).toBe(true);
  expect(appliedMigrationIds(db).has("0042-workflow-agent-executions")).toBe(true);
  db.prepare(
    `INSERT INTO workflow_agent_executions
     (id, effect_id, run_id, step_id, attempt, attempt_fence, state, request_json,
      resolved_execution_json, created_at, updated_at)
     VALUES ('execution-1', 'effect-1', 'run-1', 'step-1', 1, 'fence-1', 'prepared',
      '{}', '{}', '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z')`,
  ).run();
  expect(
    db
      .prepare("SELECT attempt_fence FROM workflow_agent_executions WHERE id = 'execution-1'")
      .get(),
  ).toEqual({ attempt_fence: "fence-1" });
  db.close();
});
