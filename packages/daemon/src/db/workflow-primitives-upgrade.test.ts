import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { appliedMigrationIds, type SchemaDatabase } from "./migrations";
import { initializeDaemonDatabase } from "./schema";
import { upgradeWorkflowPrimitives } from "./workflow-primitives-upgrade";

const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function legacyDatabase() {
  const db = new Database(":memory:");
  databases.push(db);
  initializeDaemonDatabase(db);
  // Schema actually found in the packaged 2026-09-22 acceptance database.
  // Its registry already contains 0080, so expanding that migration cannot help.
  db.exec(`
    DELETE FROM schema_migrations WHERE id = '0081-workflow-primitives-upgrade';
    DROP TABLE workflow_script_log_chunks;
    DROP TABLE workflow_primitive_instances;
    DROP TABLE workflow_primitive_events;
    CREATE TABLE workflow_primitive_instances (
      run_id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, workflow_version INTEGER NOT NULL,
      entity_key TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('planning','executing','paused','succeeded')),
      processed_sequence INTEGER NOT NULL DEFAULT 0, handler_fence TEXT, handler_lease_until TEXT,
      handler_through_sequence INTEGER, snapshot_json TEXT, created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX workflow_primitive_active_key
      ON workflow_primitive_instances(workflow_id, entity_key) WHERE phase <> 'succeeded';
    CREATE TABLE workflow_primitive_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id TEXT NOT NULL, entity_key TEXT NOT NULL,
      event_id TEXT NOT NULL, event_type TEXT NOT NULL, payload_json TEXT NOT NULL, digest TEXT NOT NULL,
      run_id TEXT, accepted_at TEXT NOT NULL, consumed_at TEXT, diagnostic TEXT,
      UNIQUE(workflow_id, entity_key, event_id)
    );
    CREATE INDEX workflow_primitive_events_inbox ON workflow_primitive_events(run_id, consumed_at, sequence);
    INSERT INTO workflow_primitive_instances VALUES
      ('run', 'workflow', 3, 'entity', 'paused', 7, 'fence', 'lease', 9, '{"kept":true}', 'created');
    INSERT INTO workflow_primitive_events VALUES
      (7, 'workflow', 'entity', 'event', 'changed', '{"kept":true}', 'digest', 'run', 'accepted', NULL, 'retained');
    INSERT INTO workflow_primitive_events VALUES
      (90, 'workflow', 'entity', 'removed', 'changed', '{}', 'digest', NULL, 'accepted', NULL, NULL);
    DELETE FROM workflow_primitive_events WHERE sequence = 90;
  `);
  return db;
}

test("upgrades a recorded 0080 installation without losing rows, leases or event sequence", () => {
  const db = legacyDatabase();
  const instance = db.prepare("SELECT * FROM workflow_primitive_instances").get() as object;
  const event = db.prepare("SELECT * FROM workflow_primitive_events").get() as object;
  initializeDaemonDatabase(db);
  expect(db.prepare("SELECT * FROM workflow_primitive_instances").get()).toEqual({
    ...instance,
    diagnostic: null,
  });
  expect(db.prepare("SELECT * FROM workflow_primitive_events").get()).toEqual({
    ...event,
    ingress_id: null,
  });
  expect(appliedMigrationIds(db).has("0081-workflow-primitives-upgrade")).toBe(true);
  db.exec("UPDATE workflow_primitive_instances SET phase = 'closed', diagnostic = 'recovered'");
  db.exec(`INSERT INTO workflow_primitive_instances(run_id, workflow_id, workflow_version, entity_key, phase, created_at)
    VALUES ('next', 'workflow', 3, 'entity', 'planning', 'later')`);
  expect(() =>
    db.exec(`INSERT INTO workflow_primitive_instances(run_id, workflow_id, workflow_version, entity_key, phase, created_at)
    VALUES ('duplicate', 'workflow', 3, 'entity', 'planning', 'later')`),
  ).toThrow();
  db.exec(`UPDATE workflow_primitive_events SET ingress_id = 'ingress';
    INSERT INTO workflow_primitive_events(workflow_id,entity_key,event_id,event_type,payload_json,digest,accepted_at)
    VALUES ('workflow','entity','next','changed','{}','digest','later')`);
  expect(
    db.prepare("SELECT sequence FROM workflow_primitive_events WHERE event_id = 'next'").get(),
  ).toEqual({ sequence: 91 });
  expect(() =>
    db.exec("UPDATE workflow_primitive_events SET ingress_id = 'ingress' WHERE sequence = 91"),
  ).toThrow();
  db.exec("INSERT INTO workflow_script_log_chunks VALUES ('execution','stdout',1,'blob',4,'now')");
  expect(() => db.exec("DELETE FROM workflow_script_log_chunks")).toThrow("immutable");
  expect(() => db.exec("UPDATE workflow_script_log_chunks SET size_bytes = 0")).toThrow(
    "immutable",
  );
  initializeDaemonDatabase(db);
  expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  expect(db.prepare("SELECT count(*) AS n FROM workflow_script_log_chunks").get()).toEqual({
    n: 1,
  });
});

test("failed upgrade restores the original schema and data before retry", () => {
  const db = legacyDatabase();
  const schema = () => db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
  const before = schema();
  const connection: SchemaDatabase = {
    prepare: (sql) => db.prepare(sql),
    exec: (sql) => {
      if (sql.includes("CREATE TABLE IF NOT EXISTS workflow_script_log_chunks"))
        throw new Error("Interrupted journal creation");
      return db.exec(sql);
    },
  };
  expect(() => upgradeWorkflowPrimitives(connection)).toThrow("Interrupted journal creation");
  expect(schema()).toEqual(before);
  expect(
    db.prepare("SELECT snapshot_json, handler_fence FROM workflow_primitive_instances").get(),
  ).toEqual({ snapshot_json: '{"kept":true}', handler_fence: "fence" });
  expect(appliedMigrationIds(db).has("0081-workflow-primitives-upgrade")).toBe(false);
  initializeDaemonDatabase(db);
  expect(appliedMigrationIds(db).has("0081-workflow-primitives-upgrade")).toBe(true);
});

test("retains the event high-water mark even when every old event was removed", () => {
  const db = legacyDatabase();
  db.exec("DELETE FROM workflow_primitive_events");
  initializeDaemonDatabase(db);
  db.exec(`INSERT INTO workflow_primitive_events(workflow_id,entity_key,event_id,event_type,payload_json,digest,accepted_at)
    VALUES ('workflow','entity','new','changed','{}','digest','later')`);
  expect(db.prepare("SELECT sequence FROM workflow_primitive_events").get()).toEqual({
    sequence: 91,
  });
});
