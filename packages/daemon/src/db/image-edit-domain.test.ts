import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { runMigrations } from "./migrations";
import { initializeDaemonDatabase } from "./schema";

test("saved image edit migration creates the private versioned lineage table on an existing schema", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.exec(`
    DROP TABLE source_image_edits;
    DELETE FROM canvas_schema_migrations WHERE id = '2026-08-01-saved-image-edits-v1';
    DELETE FROM schema_migrations WHERE id = '0030-saved-image-edits';
  `);
  runMigrations(db);
  const columns = (
    db.prepare("PRAGMA table_info(source_image_edits)").all() as Array<{ name: string }>
  ).map((column) => column.name);
  expect(columns).toEqual([
    "source_revision_id",
    "source_item_id",
    "parent_revision_id",
    "save_mode",
    "document_base_revision_id",
    "base_resource_id",
    "flattened_resource_id",
    "edit_document_blob_sha256",
    "edit_document_media_type",
    "edit_document_schema_version",
    "editor_version",
    "actor_kind",
    "actor_id",
    "correlation_id",
    "created_at",
  ]);
  expect(
    db
      .prepare(
        "SELECT id FROM canvas_schema_migrations WHERE id = '2026-08-01-saved-image-edits-v1'",
      )
      .get(),
  ).toBeTruthy();
});
