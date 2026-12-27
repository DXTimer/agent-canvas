import type { SchemaDatabase } from "./migrations";
import { migrateWorkflowPrimitives } from "./workflow-primitives-migration";

/** Upgrade installations that recorded the first, smaller 0080 schema. */
export function upgradeWorkflowPrimitives(db: SchemaDatabase) {
  db.exec("SAVEPOINT workflow_primitives_upgrade");
  try {
    const instances = db
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'workflow_primitive_instances'")
      .get() as { sql: string };
    const columns = db.prepare("PRAGMA table_info(workflow_primitive_instances)").all() as {
      name: string;
    }[];
    if (!instances.sql.includes("'closed'") || !columns.some(({ name }) => name === "diagnostic")) {
      // SQLite cannot widen a CHECK constraint with ALTER COLUMN. Copy every
      // retained field before replacing the table, within the same transaction.
      const diagnostic = columns.some(({ name }) => name === "diagnostic") ? "diagnostic" : "NULL";
      db.exec(`
        CREATE TABLE workflow_primitive_instances_upgrade (
          run_id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, workflow_version INTEGER NOT NULL,
          entity_key TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('planning','executing','paused','succeeded','closed')),
          processed_sequence INTEGER NOT NULL DEFAULT 0, handler_fence TEXT, handler_lease_until TEXT,
          handler_through_sequence INTEGER, snapshot_json TEXT, diagnostic TEXT, created_at TEXT NOT NULL
        );
        INSERT INTO workflow_primitive_instances_upgrade
          SELECT run_id, workflow_id, workflow_version, entity_key, phase,
            processed_sequence, handler_fence, handler_lease_until,
            handler_through_sequence, snapshot_json, ${diagnostic}, created_at
          FROM workflow_primitive_instances;
        DROP TABLE workflow_primitive_instances;
        ALTER TABLE workflow_primitive_instances_upgrade RENAME TO workflow_primitive_instances;
      `);
    }
    // Recreate the partial index as well: closed instances no longer own a key.
    db.exec(`
      DROP INDEX IF EXISTS workflow_primitive_active_key;
      CREATE UNIQUE INDEX workflow_primitive_active_key
        ON workflow_primitive_instances(workflow_id, entity_key)
        WHERE phase NOT IN ('succeeded','closed');
    `);

    const events = db.prepare("PRAGMA table_info(workflow_primitive_events)").all() as {
      name: string;
    }[];
    if (!events.some(({ name }) => name === "ingress_id")) {
      const sequence = db
        .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'workflow_primitive_events'")
        .get() as { seq: number } | undefined;
      db.exec(`
        CREATE TABLE workflow_primitive_events_upgrade (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id TEXT NOT NULL, entity_key TEXT NOT NULL,
          event_id TEXT NOT NULL, event_type TEXT NOT NULL, payload_json TEXT NOT NULL, digest TEXT NOT NULL,
          run_id TEXT, accepted_at TEXT NOT NULL, consumed_at TEXT, diagnostic TEXT, ingress_id TEXT UNIQUE,
          UNIQUE(workflow_id, entity_key, event_id)
        );
        INSERT INTO workflow_primitive_events_upgrade
          SELECT sequence, workflow_id, entity_key, event_id, event_type, payload_json, digest,
            run_id, accepted_at, consumed_at, diagnostic, NULL FROM workflow_primitive_events;
        DROP TABLE workflow_primitive_events;
        ALTER TABLE workflow_primitive_events_upgrade RENAME TO workflow_primitive_events;
      `);
      // Deleted events must not let AUTOINCREMENT reuse a previously issued id.
      if (sequence) {
        db.prepare(
          "UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'workflow_primitive_events'",
        ).run(sequence.seq);
      }
    }
    // Add the missing log journal and its immutability triggers; CREATE IF NOT
    // EXISTS preserves already-installed primitive tables and their contents.
    migrateWorkflowPrimitives(db);
    db.exec("RELEASE workflow_primitives_upgrade");
  } catch (error) {
    db.exec("ROLLBACK TO workflow_primitives_upgrade; RELEASE workflow_primitives_upgrade");
    throw error;
  }
}
