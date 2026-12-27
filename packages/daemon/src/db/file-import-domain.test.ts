import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "./schema";

const timestamp = "2026-07-29T00:00:00.000Z";

function insertConnection(db: Database) {
  db.prepare(
    `
      INSERT INTO data_connections (
        id, kind, label, connector_host_id, non_secret_config_json,
        credential_binding_ref, sync_policy_json, status, last_checked_at,
        created_at, updated_at
      ) VALUES ('connection-1', 'local-files', 'Files', 'host-1', '{}', NULL, '{}',
        'active', NULL, ?, ?)
    `,
  ).run(timestamp, timestamp);
}

function insertSourceItem(db: Database, id: string, externalId: string) {
  db.prepare(
    `
      INSERT INTO source_items (
        id, connection_id, external_id, external_url, kind, title,
        current_revision_id, state, first_seen_at, last_seen_at, deleted_at
      ) VALUES (?, 'connection-1', ?, NULL, 'file', ?, NULL, 'ready_on_main', ?, ?, NULL)
    `,
  ).run(id, externalId, externalId, timestamp, timestamp);
}

test("installs the complete file import domain and enforces import invariants", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  initializeDaemonDatabase(db);

  const expectedTables = [
    "content_holds",
    "file_import_parts",
    "file_imports",
    "source_derivations",
    "source_derived_resources",
    "source_origin_bindings",
    "source_relation_tombstones",
    "source_revision_resources",
  ];
  const tables = (
    db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name IN (${expectedTables.map(() => "?").join(", ")})
         ORDER BY name`,
      )
      .all(...expectedTables) as Array<{ name: string }>
  ).map((row) => row.name);
  expect(tables).toEqual(expectedTables);
  expect(
    db
      .prepare(
        "SELECT id FROM canvas_schema_migrations WHERE id = '2026-07-29-file-import-domain-v1'",
      )
      .get(),
  ).toBeTruthy();
  expect(
    db
      .prepare(
        "SELECT id FROM canvas_schema_migrations WHERE id = '2026-07-29-source-relation-tombstones-v1'",
      )
      .get(),
  ).toBeTruthy();

  insertConnection(db);
  insertSourceItem(db, "source-1", "upload-1");
  expect(() =>
    db.prepare("UPDATE source_items SET state = 'invented' WHERE id = 'source-1'").run(),
  ).toThrow("invalid source item state");
  expect(() =>
    db
      .prepare(
        `
          INSERT INTO source_revisions (
            id, source_item_id, external_revision, source_updated_at, metadata_json,
            content_manifest_json, content_hash, trust_level, sensitivity, captured_at
          ) VALUES ('invalid-classification', 'source-1', '1', ?, '{}', '[]',
            'hash', 'unknown', 'internal', ?)
        `,
      )
      .run(timestamp, timestamp),
  ).toThrow("invalid source revision classification");
  const insertImport = db.prepare(`
    INSERT INTO file_imports (
      id, idempotency_key_digest, actor_kind, actor_id, correlation_id, connection_id,
      acquisition_channel, mode, state, trust_level, sensitivity, part_count, total_bytes,
      received_bytes, verified_bytes, reserved_bytes, progress_json, source_ready,
      created_at, updated_at
    ) VALUES (?, 'digest-1', 'user', 'user-1', 'correlation-1', 'connection-1',
      'picker', 'managed_copy', ?, 'user', 'internal', 1, 10, 0, 0, 10, '{}', 0, ?, ?)
  `);
  insertImport.run("import-1", "created", timestamp, timestamp);
  expect(() => insertImport.run("import-2", "created", timestamp, timestamp)).toThrow();
  expect(() =>
    db
      .prepare(
        `
          INSERT INTO file_imports (
            id, idempotency_key_digest, actor_kind, actor_id, correlation_id, connection_id,
            acquisition_channel, mode, state, trust_level, sensitivity, part_count, total_bytes,
            received_bytes, verified_bytes, reserved_bytes, progress_json, source_ready,
            created_at, updated_at
          ) VALUES ('invalid-import', 'digest-2', 'user', 'user-1', 'correlation-2',
            'connection-1', 'picker', 'managed_copy', 'unknown', 'user', 'internal',
            0, 0, 0, 0, 0, '{}', 0, ?, ?)
        `,
      )
      .run(timestamp, timestamp),
  ).toThrow();
});

test("backfills legacy manifests, quarantines malformed rows, and repairs its projection trigger", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.exec(`
    DROP TRIGGER trg_source_revision_resources_insert;
    DELETE FROM canvas_schema_migrations WHERE id = '2026-07-29-file-import-domain-v1';
    DELETE FROM schema_migrations WHERE id = '0029-file-import-domain';
  `);
  insertConnection(db);
  insertSourceItem(db, "source-valid", "/tmp/report.txt");
  insertSourceItem(db, "source-invalid", "/tmp/broken.txt");
  insertSourceItem(db, "source-corrupt", "/tmp/corrupt.txt");
  const sha256 = "a".repeat(64);
  db.prepare(
    `
      INSERT INTO content_blobs (
        sha256, size_bytes, media_type, storage_class, created_at, verified_at
      ) VALUES (?, 12, 'application/octet-stream', 'managed', ?, ?)
    `,
  ).run(sha256, timestamp, timestamp);
  db.prepare(
    `
      INSERT INTO source_revisions (
        id, source_item_id, external_revision, source_updated_at, metadata_json,
        content_manifest_json, content_hash, trust_level, sensitivity, captured_at
      ) VALUES (
        'revision-valid', 'source-valid', 'v1', ?, ?,
        ?, 'content-hash-1', 'user', 'internal', ?
      )
    `,
  ).run(
    timestamp,
    JSON.stringify({ sourcePath: "/tmp/report.txt", fileName: "report.txt" }),
    JSON.stringify([
      {
        blobSha256: sha256,
        role: "primary",
        mediaType: "text/plain",
        fileName: "report.txt",
        sizeBytes: 12,
      },
    ]),
    timestamp,
  );
  db.prepare(
    `
      INSERT INTO source_revisions (
        id, source_item_id, external_revision, source_updated_at, metadata_json,
        content_manifest_json, content_hash, trust_level, sensitivity, captured_at
      ) VALUES ('revision-invalid', 'source-invalid', 'v1', ?, '{}', '{broken',
        'content-hash-2', 'user', 'internal', ?)
    `,
  ).run(timestamp, timestamp);
  db.prepare(
    `
      INSERT INTO source_revisions (
        id, source_item_id, external_revision, source_updated_at, metadata_json,
        content_manifest_json, content_hash, trust_level, sensitivity, captured_at
      ) VALUES ('revision-valid-historical-broken', 'source-valid', 'old', ?, '{}', '{broken',
        'historical-bad-content', 'user', 'internal', ?)
    `,
  ).run(timestamp, timestamp);
  db.prepare(
    `
      INSERT INTO source_revisions (
        id, source_item_id, external_revision, source_updated_at, metadata_json,
        content_manifest_json, content_hash, trust_level, sensitivity, captured_at
      ) VALUES ('revision-corrupt', 'source-corrupt', 'v1', ?, '{}', ?,
        'content-hash-corrupt', 'user', 'internal', ?)
    `,
  ).run(
    timestamp,
    JSON.stringify([
      {
        blobSha256: "not-a-sha256",
        role: "primary",
        mediaType: "text/plain",
        fileName: "corrupt.txt",
        sizeBytes: 12,
      },
    ]),
    timestamp,
  );
  db.prepare("UPDATE source_items SET current_revision_id = ? WHERE id = ?").run(
    "revision-valid",
    "source-valid",
  );
  db.prepare("UPDATE source_items SET current_revision_id = ? WHERE id = ?").run(
    "revision-invalid",
    "source-invalid",
  );
  db.prepare("UPDATE source_items SET current_revision_id = ? WHERE id = ?").run(
    "revision-corrupt",
    "source-corrupt",
  );

  initializeDaemonDatabase(db);

  expect(
    db
      .prepare(
        `
          SELECT blob_sha256, declared_media_type, detected_media_type, availability
          FROM source_revision_resources WHERE source_revision_id = 'revision-valid'
        `,
      )
      .get(),
  ).toEqual({
    blob_sha256: sha256,
    declared_media_type: "text/plain",
    detected_media_type: "application/octet-stream",
    availability: "managed",
  });
  expect(
    db
      .prepare("SELECT locator_ref FROM source_origin_bindings WHERE source_item_id = ?")
      .get("source-valid"),
  ).toEqual({ locator_ref: "/tmp/report.txt" });
  expect(db.prepare("SELECT state FROM source_items WHERE id = 'source-invalid'").get()).toEqual({
    state: "blocked",
  });
  expect(db.prepare("SELECT state FROM source_items WHERE id = 'source-corrupt'").get()).toEqual({
    state: "blocked",
  });
  expect(db.prepare("SELECT state FROM source_items WHERE id = 'source-valid'").get()).toEqual({
    state: "ready_on_main",
  });
  expect(
    db
      .prepare(
        "SELECT availability FROM source_revision_resources WHERE source_revision_id = 'revision-corrupt'",
      )
      .get(),
  ).toEqual({ availability: "missing" });

  db.exec(`
    DROP TRIGGER trg_source_revision_resources_insert;
    DELETE FROM schema_migrations WHERE id = '0029-file-import-domain';
  `);
  initializeDaemonDatabase(db);
  expect(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_source_revision_resources_insert'",
      )
      .get(),
  ).toEqual({ name: "trg_source_revision_resources_insert" });

  db.prepare(
    `
      INSERT INTO source_revisions (
        id, source_item_id, external_revision, source_updated_at, metadata_json,
        content_manifest_json, content_hash, trust_level, sensitivity, captured_at
      ) VALUES ('revision-next', 'source-valid', 'v2', ?, '{}', ?,
        'content-hash-3', 'user', 'internal', ?)
    `,
  ).run(
    timestamp,
    JSON.stringify([
      {
        blobSha256: sha256,
        role: "preview",
        mediaType: "text/markdown",
        fileName: "preview.md",
        sizeBytes: 12,
      },
    ]),
    timestamp,
  );
  expect(
    db
      .prepare(
        "SELECT role, declared_media_type FROM source_revision_resources WHERE source_revision_id = 'revision-next'",
      )
      .get(),
  ).toEqual({ role: "preview", declared_media_type: "text/markdown" });
});
