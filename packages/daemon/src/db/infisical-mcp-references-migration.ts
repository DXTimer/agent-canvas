import type { SchemaDatabase } from "./migrations";

export function migrateInfisicalMcpReferences(db: SchemaDatabase) {
  const columns = db.prepare("PRAGMA table_info(library_mcp_definitions)").all() as Array<{
    name: string;
  }>;
  if (!columns.some((column) => column.name === "secret_references_json")) {
    db.exec(
      "ALTER TABLE library_mcp_definitions ADD COLUMN secret_references_json TEXT NOT NULL DEFAULT '{}'",
    );
  }
}
