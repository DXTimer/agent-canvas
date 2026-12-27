import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../../db/schema";
import { resolveResourceContent } from "./resource-content";

test("resolves only managed source resources and completed derivative outputs", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const sha256 = "a".repeat(64);
  const timestamp = "2026-07-29T00:00:00.000Z";
  db.exec(`
    INSERT INTO source_revision_resources (
      id, source_revision_id, blob_sha256, role, file_name, relative_path,
      declared_media_type, detected_media_type, size_bytes, ordinal,
      availability, created_at
    ) VALUES
      ('source-resource', 'revision-1', '${sha256}', 'primary', 'photo.png', NULL,
       'image/png', 'image/png', 12, 0, 'managed', '${timestamp}'),
      ('missing-resource', 'revision-1', '${"b".repeat(64)}', 'attachment', 'missing.bin',
       NULL, NULL, NULL, 5, 1, 'missing', '${timestamp}');

    INSERT INTO source_derivations (
      id, source_revision_id, processor, processor_version, configuration_hash,
      input_manifest_hash, state, durability, started_at, finished_at,
      error_code, created_at, updated_at
    ) VALUES
      ('derivation-complete', 'revision-1', 'preview', '1', 'config', 'manifest',
       'completed', 'cache', '${timestamp}', '${timestamp}', NULL, '${timestamp}', '${timestamp}'),
      ('derivation-failed', 'revision-1', 'preview', '1', 'config-2', 'manifest',
       'failed', 'cache', '${timestamp}', '${timestamp}', 'failed', '${timestamp}', '${timestamp}');

    INSERT INTO source_derived_resources (
      id, source_derivation_id, blob_sha256, role, media_type, file_name,
      size_bytes, ordinal, created_at
    ) VALUES
      ('derived-ready', 'derivation-complete', '${sha256}', 'preview', 'image/png',
       'preview.png', 12, 0, '${timestamp}'),
      ('derived-failed', 'derivation-failed', '${sha256}', 'preview', 'image/png',
       'failed.png', 12, 0, '${timestamp}');
  `);

  expect(
    resolveResourceContent(db, "/api/source-revision-resources/source-resource/content"),
  ).toMatchObject({
    resourceKind: "source_revision_resource",
    blobSha256: sha256,
    detectedMediaType: "image/png",
  });
  expect(
    resolveResourceContent(db, "/api/source-revision-resources/missing-resource/content"),
  ).toBeUndefined();
  expect(
    resolveResourceContent(db, "/api/source-derived-resources/derived-ready/content"),
  ).toMatchObject({
    resourceKind: "source_derived_resource",
    sourceRevisionId: "revision-1",
  });
  expect(
    resolveResourceContent(db, "/api/source-derived-resources/derived-failed/content"),
  ).toBeUndefined();
  expect(
    resolveResourceContent(db, "/api/source-revision-resources/%E0%A4/content"),
  ).toBeUndefined();
});
