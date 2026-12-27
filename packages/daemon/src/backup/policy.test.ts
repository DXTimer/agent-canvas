import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import {
  migrateGitHubWorkflowTriggerReconciliation,
  migrateWorkflowEvaluationComparisons,
  migrateWorkflowExtraction,
} from "../db/schema-migrations";
import { backupIncludedTableNames } from "./actions";
import {
  AGENT_CANVAS_BACKUP_POLICY,
  BACKUP_INCLUDED_DATABASE_TABLES,
  BACKUP_INCLUDED_MANAGED_ASSET_RECORDS,
  backupPolicyDatabaseTables,
} from "./policy";

test("the Maestro and workflow backup has a new policy version", () => {
  expect(AGENT_CANVAS_BACKUP_POLICY.version).toBeGreaterThan(35);
  expect(backupPolicyDatabaseTables()).not.toContain("root_requests");
  expect(backupPolicyDatabaseTables()).not.toContain("root_results");
  expect(BACKUP_INCLUDED_DATABASE_TABLES).toContain("workflow_invocations");
});

test("every daemon database table is deliberately included or excluded", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  migrateGitHubWorkflowTriggerReconciliation(db);
  migrateWorkflowEvaluationComparisons(db);
  migrateWorkflowExtraction(db);
  const actual = (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name);

  const classified: string[] = [...backupPolicyDatabaseTables()].sort();
  expect(classified).toEqual(actual);
  expect(backupIncludedTableNames()).toEqual([...BACKUP_INCLUDED_DATABASE_TABLES]);
});

test("the embedded policy names every serialized record type exactly once", () => {
  const included = AGENT_CANVAS_BACKUP_POLICY.included.flatMap((entry) => entry.recordTypes);

  expect(included.sort()).toEqual(
    [...BACKUP_INCLUDED_DATABASE_TABLES, ...BACKUP_INCLUDED_MANAGED_ASSET_RECORDS].sort(),
  );
  expect(new Set(included).size).toBe(included.length);
  const excluded = AGENT_CANVAS_BACKUP_POLICY.excluded.flatMap((entry) => entry.recordTypes);
  expect(included.filter((name) => excluded.includes(name))).toEqual([]);
  expect(AGENT_CANVAS_BACKUP_POLICY.excluded.length).toBeGreaterThan(0);
});
