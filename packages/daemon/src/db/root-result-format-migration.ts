import type { SchemaDatabase } from "./migrations";

export function migrateRootResultFormatting(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS root_result_formats (
      result_id TEXT PRIMARY KEY REFERENCES root_results(id),
      operation_id TEXT NOT NULL UNIQUE,
      host_id TEXT NOT NULL,
      provider_instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      requested_model TEXT NOT NULL,
      state TEXT NOT NULL,
      limits_json TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      text TEXT,
      usage_json TEXT,
      error TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS root_result_format_active
      ON root_result_formats(host_id) WHERE state = 'running';
  `);
}
