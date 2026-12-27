import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createGraphManager } from "./graph-manager";
import { listCanvasNodes } from "./canvas-store-queries";

test("canvas projection overlays presentation-scoped source and alt metadata", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const timestamp = "2026-07-30T00:00:00.000Z";
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "canvas-1",
    "Canvas",
    timestamp,
    timestamp,
  );
  const graph = createGraphManager(db);
  graph.createObject({
    id: "source-object",
    kind: "source",
    metadata: { sourceRevisionId: "revision-current", imageAltText: "Object description" },
    createdBy: "test",
    timestamp,
  });
  graph.createPresentation({
    id: "source-presentation",
    canvasId: "canvas-1",
    objectId: "source-object",
    kind: "card",
    x: 0,
    y: 0,
    width: 300,
    height: 180,
    metadata: {
      sourceRevisionPolicy: "pinned",
      pinnedSourceRevisionId: "revision-pinned",
      imageAltText: "Presentation description",
    },
    createdBy: "test",
    timestamp,
  });

  expect(listCanvasNodes(db)[0]?.metadata).toEqual({
    sourceRevisionId: "revision-current",
    sourceRevisionPolicy: "pinned",
    pinnedSourceRevisionId: "revision-pinned",
    imageAltText: "Presentation description",
  });
});

test("canvas projection resolves managed image resources using each presentation revision policy", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const timestamp = "2026-07-30T00:00:00.000Z";
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "canvas-1",
    "Canvas",
    timestamp,
    timestamp,
  );
  const insertSourceItem = db.prepare(
    `INSERT INTO source_items (
      id, connection_id, external_id, kind, title, current_revision_id,
      state, first_seen_at, last_seen_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertSourceItem.run(
    "source-item",
    "uploads",
    "photo.png",
    "image",
    "Photo",
    "revision-current",
    "ready_on_main",
    timestamp,
    timestamp,
  );
  insertSourceItem.run(
    "foreign-source-item",
    "uploads",
    "foreign.png",
    "image",
    "Foreign photo",
    "revision-foreign",
    "ready_on_main",
    timestamp,
    timestamp,
  );
  const insertRevision = db.prepare(
    `INSERT INTO source_revisions (
      id, source_item_id, metadata_json, content_manifest_json, content_hash,
      trust_level, sensitivity, captured_at
    ) VALUES (?, ?, '{}', '{}', ?, 'user', 'internal', ?)`,
  );
  insertRevision.run("revision-pinned", "source-item", "hash-pinned", timestamp);
  insertRevision.run("revision-current", "source-item", "hash-current", timestamp);
  insertRevision.run("revision-foreign", "foreign-source-item", "hash-foreign", timestamp);
  const insertResource = db.prepare(
    `INSERT INTO source_revision_resources (
      id, source_revision_id, blob_sha256, role, file_name, declared_media_type,
      detected_media_type, size_bytes, ordinal, availability, created_at
    ) VALUES (?, ?, ?, 'primary', ?, 'image/png', 'image/png', 12, 0, 'managed', ?)`,
  );
  insertResource.run("resource-pinned", "revision-pinned", "sha-pinned", "old.png", timestamp);
  insertResource.run(
    "resource-current",
    "revision-current",
    "sha-current",
    "current.png",
    timestamp,
  );
  insertResource.run(
    "resource-foreign",
    "revision-foreign",
    "sha-foreign",
    "foreign.png",
    timestamp,
  );
  const insertDerivation = db.prepare(
    `INSERT INTO source_derivations (
      id, source_revision_id, processor, processor_version, configuration_hash,
      input_manifest_hash, state, durability, started_at, finished_at, error_code,
      created_at, updated_at
    ) VALUES (?, ?, ?, '1', ?, ?, 'completed', 'cache', ?, ?, NULL, ?, ?)`,
  );
  insertDerivation.run(
    "derivation-current",
    "revision-current",
    "raster-thumbnail",
    "config-current",
    "manifest-current",
    timestamp,
    timestamp,
    timestamp,
    timestamp,
  );
  insertDerivation.run(
    "derivation-foreign",
    "revision-foreign",
    "raster-thumbnail",
    "config-foreign",
    "manifest-foreign",
    timestamp,
    timestamp,
    timestamp,
    timestamp,
  );
  const insertDerivedResource = db.prepare(
    `INSERT INTO source_derived_resources (
      id, source_derivation_id, blob_sha256, role, media_type, file_name,
      size_bytes, ordinal, created_at
    ) VALUES (?, ?, ?, 'preview', 'image/png', ?, 8, 0, ?)`,
  );
  insertDerivedResource.run(
    "thumbnail-current",
    "derivation-current",
    "sha-thumbnail-current",
    "current.thumbnail.png",
    timestamp,
  );
  insertDerivedResource.run(
    "thumbnail-foreign",
    "derivation-foreign",
    "sha-thumbnail-foreign",
    "foreign.thumbnail.png",
    timestamp,
  );

  const graph = createGraphManager(db);
  graph.createObject({
    id: "source-object",
    kind: "source",
    title: "Photo",
    referencedRecordKind: "source_item",
    referencedRecordId: "source-item",
    content: { type: "image", title: "Photo" },
    metadata: { sourceItemId: "source-item" },
    createdBy: "test",
    timestamp,
  });
  graph.createPresentation({
    id: "follow-presentation",
    canvasId: "canvas-1",
    objectId: "source-object",
    kind: "card",
    x: 0,
    y: 0,
    width: 300,
    height: 180,
    metadata: { sourceRevisionPolicy: "follow_current" },
    createdBy: "test",
    timestamp,
  });
  graph.createPresentation({
    id: "pinned-presentation",
    canvasId: "canvas-1",
    objectId: "source-object",
    kind: "card",
    x: 320,
    y: 0,
    width: 300,
    height: 180,
    metadata: {
      sourceRevisionPolicy: "pinned",
      pinnedSourceRevisionId: "revision-pinned",
    },
    createdBy: "test",
    timestamp,
  });
  graph.createPresentation({
    id: "foreign-pinned-presentation",
    canvasId: "canvas-1",
    objectId: "source-object",
    kind: "card",
    x: 640,
    y: 0,
    width: 300,
    height: 180,
    metadata: {
      sourceRevisionPolicy: "pinned",
      pinnedSourceRevisionId: "revision-foreign",
    },
    createdBy: "test",
    timestamp,
  });

  const nodes = new Map(listCanvasNodes(db).map((node) => [node.id, node]));
  expect(nodes.get("follow-presentation")?.metadata).toMatchObject({
    sourceRevisionId: "revision-current",
    sourceKind: "image",
    fileName: "current.png",
    mediaType: "image/png",
    canvasPresentationFamily: "image",
    canvasPrimaryResourceId: "resource-current",
    canvasPrimaryResourceKind: "revision",
    canvasPreviewResourceId: "thumbnail-current",
    canvasPreviewResourceKind: "derived",
    canvasPreviewProcessor: "raster-thumbnail",
    canvasImagePreviewVariants: [
      {
        resourceId: "thumbnail-current",
        resourceKind: "derived",
        mediaType: "image/png",
        maximumDimension: 640,
      },
    ],
  });
  expect(nodes.get("pinned-presentation")?.metadata).toMatchObject({
    sourceRevisionId: "revision-current",
    pinnedSourceRevisionId: "revision-pinned",
    sourceKind: "image",
    fileName: "old.png",
    mediaType: "image/png",
    primaryResourceId: "resource-pinned",
  });
  expect(nodes.get("foreign-pinned-presentation")?.metadata).toMatchObject({
    sourceRevisionId: "revision-current",
    pinnedSourceRevisionId: "revision-foreign",
    sourceKind: "image",
  });
  expect(nodes.get("foreign-pinned-presentation")?.metadata?.primaryResourceId).toBeUndefined();
  expect(
    nodes.get("foreign-pinned-presentation")?.metadata?.canvasPrimaryResourceId,
  ).toBeUndefined();
  expect(
    nodes.get("foreign-pinned-presentation")?.metadata?.canvasPreviewResourceId,
  ).toBeUndefined();
  expect(nodes.get("foreign-pinned-presentation")?.metadata?.fileName).not.toBe("foreign.png");
});

test("canvas projection selects a completed family-specific derivative", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const timestamp = "2026-07-30T00:00:00.000Z";
  db.exec(`
    INSERT INTO canvases (id, title, created_at, updated_at)
      VALUES ('canvas-1', 'Canvas', '${timestamp}', '${timestamp}');
    INSERT INTO source_items (
      id, connection_id, external_id, kind, title, current_revision_id,
      state, first_seen_at, last_seen_at
    ) VALUES (
      'source-item', 'uploads', 'report.pdf', 'document', 'Report', 'revision-1',
      'ready_on_main', '${timestamp}', '${timestamp}'
    );
    INSERT INTO source_revisions (
      id, source_item_id, metadata_json, content_manifest_json, content_hash,
      trust_level, sensitivity, captured_at
    ) VALUES (
      'revision-1', 'source-item', '{}', '{}', 'hash-pdf',
      'user', 'internal', '${timestamp}'
    );
    INSERT INTO source_revision_resources (
      id, source_revision_id, blob_sha256, role, file_name, declared_media_type,
      detected_media_type, size_bytes, ordinal, availability, created_at
    ) VALUES (
      'resource-pdf', 'revision-1', 'sha-pdf', 'primary', 'report.pdf',
      'application/pdf', 'application/pdf', 120, 0, 'managed', '${timestamp}'
    );
    INSERT INTO source_derivations (
      id, source_revision_id, processor, processor_version, configuration_hash,
      input_manifest_hash, state, durability, started_at, finished_at, error_code,
      created_at, updated_at
    ) VALUES (
      'derivation-page', 'revision-1', 'pdf-page-preview', '1', 'config', 'manifest',
      'completed', 'cache', '${timestamp}', '${timestamp}', NULL, '${timestamp}', '${timestamp}'
    );
    INSERT INTO source_derived_resources (
      id, source_derivation_id, blob_sha256, role, media_type, file_name,
      size_bytes, ordinal, created_at
    ) VALUES (
      'resource-page', 'derivation-page', 'sha-page', 'preview', 'image/png',
      'report-page-1.png', 80, 0, '${timestamp}'
    );
  `);
  const graph = createGraphManager(db);
  graph.createObject({
    id: "source-object",
    kind: "source",
    title: "Report",
    referencedRecordKind: "source_item",
    referencedRecordId: "source-item",
    content: { type: "data", title: "Report" },
    metadata: { sourceItemId: "source-item" },
    createdBy: "test",
    timestamp,
  });
  graph.createPresentation({
    id: "presentation",
    canvasId: "canvas-1",
    objectId: "source-object",
    kind: "card",
    x: 0,
    y: 0,
    width: 360,
    height: 480,
    metadata: { sourceRevisionPolicy: "follow_current" },
    createdBy: "test",
    timestamp,
  });

  expect(listCanvasNodes(db)[0]?.metadata).toMatchObject({
    canvasPresentationFamily: "pdf",
    canvasPrimaryResourceId: "resource-pdf",
    canvasPrimaryResourceKind: "revision",
    canvasPrimaryMediaType: "application/pdf",
    canvasPreviewResourceId: "resource-page",
    canvasPreviewResourceKind: "derived",
    canvasPreviewMediaType: "image/png",
    canvasPreviewProcessor: "pdf-page-preview",
  });
});
