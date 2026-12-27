import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "./schema";

test("0044 and 0045 create and harden immutable workflow improvement records", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);

  expect(
    db
      .prepare("SELECT id FROM schema_migrations WHERE id = '0044-workflow-improvement-records'")
      .get(),
  ).toEqual({ id: "0044-workflow-improvement-records" });
  expect(
    db
      .prepare(
        "SELECT id FROM schema_migrations WHERE id = '0045-workflow-improvement-record-hardening'",
      )
      .get(),
  ).toEqual({ id: "0045-workflow-improvement-record-hardening" });
  const tables = db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name LIKE 'workflow_%' ORDER BY name`,
    )
    .all() as Array<{ name: string }>;
  const names = new Set(tables.map((row) => row.name));
  for (const name of [
    "workflow_improvement_source_snapshots",
    "workflow_improvement_proposals",
    "workflow_evaluation_cases",
    "workflow_evaluation_attempts",
  ]) {
    expect(names.has(name)).toBe(true);
  }
  db.exec(`
    INSERT INTO workflow_improvement_source_snapshots
      (id, digest, sources_json, facts_json, summary, created_by_json, created_at)
    VALUES ('legacy-source', 'legacy-digest', '[]', '[]', 'legacy', '{}', '2026-09-09T00:00:00Z');
  `);
  expect(
    db
      .prepare(
        "SELECT provenance_state FROM workflow_improvement_source_snapshots WHERE id = 'legacy-source'",
      )
      .get(),
  ).toEqual({ provenance_state: "unverified_legacy" });
});
