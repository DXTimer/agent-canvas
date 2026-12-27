import { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema.ts";

const outputPath = resolve("packages/daemon/src/db/schema-baseline.fixture.json");

// Create an in-memory database and initialize it
const db = new Database(":memory:");
initializeDaemonDatabase(db);

// Helper function to normalize SQL: collapse whitespace and trim
function normalizeSql(sql) {
  if (!sql) return sql;
  return sql.replace(/\s+/g, " ").trim();
}

// `schema_migrations` is the migration registry's own bookkeeping. It did not
// exist when this fixture was first captured, and `migrations.test.ts` excludes
// it from the comparison on both sides — so the dump must exclude it too, or a
// regenerated fixture makes "the registry table is the only schema object the
// migration path adds" vacuously true.
const REGISTRY_OBJECTS = new Set(["schema_migrations", "sqlite_autoindex_schema_migrations_1"]);

// Get all objects from sqlite_master, sorted deterministically
const masterRows = db
  .prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name")
  .all()
  .filter((row) => !REGISTRY_OBJECTS.has(row.name));

// Build the fixture object
const fixture = {
  schema_objects: masterRows.map((row) => ({
    type: row.type,
    name: row.name,
    sql: row.sql ? normalizeSql(row.sql) : null,
  })),
  table_columns: {},
};

// For each table, get column information via PRAGMA table_info
const tableNames = masterRows
  .filter((row) => row.type === "table")
  .map((row) => row.name)
  .sort();

for (const tableName of tableNames) {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
  fixture.table_columns[tableName] = columns.map((col) => ({
    cid: col.cid,
    name: col.name,
    type: col.type,
    notnull: col.notnull,
    dflt_value: col.dflt_value,
    pk: col.pk,
  }));
}

// Write the fixture to file as JSON
const jsonOutput = JSON.stringify(fixture, null, 2);
writeFileSync(outputPath, jsonOutput);

console.log(`Schema fixture written to ${outputPath}`);
console.log(`Objects: ${fixture.schema_objects.length}`);
console.log(`Tables: ${tableNames.length}`);
