import type { SchemaDatabase } from "./migrations";

export function migrateRootProgress(db: SchemaDatabase) {
  const columns = db.prepare("PRAGMA table_info(root_requests)").all() as { name: string }[];
  if (columns.some((column) => column.name === "revision")) return;
  db.exec(`
    CREATE TABLE root_progress_clock (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL);
    INSERT INTO root_progress_clock VALUES (1, 1);
    ALTER TABLE root_requests ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
    CREATE INDEX root_requests_host_revision ON root_requests(host_id, revision);
  `);
  for (const event of [
    "INSERT",
    "UPDATE OF text, status, reply, error, sources_json, generation_id, revision",
  ])
    db.exec(`
      CREATE TRIGGER root_request_revision_${event === "INSERT" ? "insert" : "update"}
      AFTER ${event} ON root_requests ${event === "INSERT" ? "" : "WHEN NEW.revision = OLD.revision"} BEGIN
        UPDATE root_progress_clock SET revision = revision + 1;
        UPDATE root_requests SET revision = (SELECT revision FROM root_progress_clock)
          WHERE id = NEW.id;
      END;
    `);
  for (const event of ["INSERT", "UPDATE"])
    db.exec(`
      CREATE TRIGGER root_configuration_revision_${event.toLowerCase()}
      AFTER ${event} ON root_conversations BEGIN
        UPDATE root_progress_clock SET revision = revision + 1;
      END;
    `);
  // Revisions are assigned in the same transaction as the source record. Notifications
  // may be lost; indexed catch-up still sees every affected request's current facts.
  const relations = [
    ["root_delegations", "id = ROW.request_id"],
    ["root_clarifications", "id = ROW.request_id"],
    [
      "session_launch_operations",
      "id IN (SELECT request_id FROM root_delegations WHERE launch_key = ROW.idempotency_key)",
    ],
    ["sessions", "id IN (SELECT request_id FROM root_delegations WHERE session_id = ROW.id)"],
    [
      "supervision_turn_reports",
      "id IN (SELECT request_id FROM root_delegations WHERE initiative_id = ROW.initiative_id)",
    ],
    [
      "supervision_initiatives",
      "id IN (SELECT request_id FROM root_delegations WHERE initiative_id = ROW.id)",
    ],
    [
      "attention_items",
      "id IN (SELECT request_id FROM root_delegations WHERE host_id = ROW.host_id AND (session_id = ROW.session_id OR initiative_id = ROW.node_id))",
    ],
    [
      "filesystem_contexts",
      "id IN (SELECT request_id FROM root_delegations WHERE context_id = ROW.id)",
    ],
  ];
  for (const [table, predicate] of relations)
    for (const event of ["INSERT", "UPDATE", "DELETE"]) {
      const row = event === "DELETE" ? "OLD" : "NEW";
      db.exec(`
        CREATE TRIGGER root_progress_${table}_${event.toLowerCase()}
        AFTER ${event} ON ${table} BEGIN
          UPDATE root_requests SET revision = revision WHERE ${predicate!.replaceAll("ROW", row)};
        END;
      `);
    }
  db.exec("UPDATE root_requests SET revision = revision");
}
