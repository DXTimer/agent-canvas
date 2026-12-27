import type { SchemaDatabase } from "./migrations";

export function migrateRootQueue(db: SchemaDatabase) {
  for (const [table, column, type] of [
    ["root_conversations", "processing_generation_id", "TEXT"],
    ["root_conversations", "completed_attempts", "INTEGER NOT NULL DEFAULT 0"],
    ["root_generations", "processing_generation_id", "TEXT"],
  ]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!columns.some((item) => item.name === column))
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}
