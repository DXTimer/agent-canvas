import { expect, test } from "bun:test";
import type { SourceRevisionResourceRecord } from "@agent-canvas/shared";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../../db/schema";
import { createDefaultDerivativeScheduler, defaultDerivativeRequests } from "./default-scheduler";

test("selects bounded default processors for every core file family", () => {
  expect(processors(resource("diagram.svg", "image/svg+xml"))).toEqual([
    "generic-metadata",
    "svg-safe-preview",
    "svg-safe-preview",
    "svg-safe-preview",
  ]);
  expect(processors(resource("photo.png", "image/png"))).toEqual([
    "generic-metadata",
    "raster-metadata",
    "raster-thumbnail",
    "raster-thumbnail",
    "raster-thumbnail",
  ]);
  expect(processors(resource("paper.pdf", "application/pdf"))).toEqual([
    "generic-metadata",
    "pdf-safe-preview",
    "pdf-page-preview",
  ]);
  expect(processors(resource("report.docx", "application/zip"))).toEqual([
    "generic-metadata",
    "office-safe-preview",
  ]);
  expect(processors(resource("clip.mp4", "video/mp4"))).toEqual([
    "generic-metadata",
    "media-metadata",
    "media-poster",
  ]);
  expect(processors(resource("voice.wav", "audio/wav"))).toEqual([
    "generic-metadata",
    "media-metadata",
    "media-waveform",
  ]);
  expect(processors(resource("table.csv", "text/csv"))).toEqual([
    "generic-metadata",
    "bounded-text-preview",
    "structured-table-sample",
  ]);
  expect(processors(resource("bundle.zip", "application/zip"))).toEqual([
    "generic-metadata",
    "archive-inventory",
  ]);
  expect(processors(resource("bundle.rar", "application/vnd.rar"))).toEqual(["generic-metadata"]);
  expect(processors(resource("payload.gz", "application/gzip"))).toEqual(["generic-metadata"]);
});

test("selects a directory manifest when normalized resources contain paths", () => {
  const resources = [
    resource("directory-manifest.json", "application/vnd.agent-canvas.directory+json"),
    {
      ...resource("file.txt", "text/plain"),
      id: "attachment",
      role: "attachment" as const,
      relativePath: "root/file.txt",
    },
  ];
  expect(processors(resources)).toEqual(["generic-metadata", "directory-manifest"]);
});

test("adds a contact sheet for image-bearing directories", () => {
  const resources = [
    resource("directory-manifest.json", "application/vnd.agent-canvas.directory+json"),
    {
      ...resource("icon.png", "image/png"),
      id: "attachment",
      role: "attachment" as const,
      relativePath: "icon/icon.png",
    },
  ];
  expect(processors(resources)).toEqual([
    "generic-metadata",
    "directory-manifest",
    "directory-contact-sheet",
  ]);
});

test("propagates the import correlation id through automatic derivative requests", async () => {
  const inputs: Array<{ correlationId?: string; processor: string }> = [];
  const scheduler = createDefaultDerivativeScheduler({
    db: new Database(":memory:"),
    derivatives: {
      request: async (input: { correlationId?: string; processor: string }) => {
        inputs.push(input);
        return {};
      },
    } as never,
  });

  scheduler.enqueueRevision(
    "revision",
    [resource("photo.png", "image/png")],
    "import-correlation-123",
  );
  await scheduler.idle();

  expect(inputs).toHaveLength(5);
  expect(inputs.map((input) => input.correlationId)).toEqual([
    "import-correlation-123",
    "import-correlation-123",
    "import-correlation-123",
    "import-correlation-123",
    "import-correlation-123",
  ]);
});

test("reconciliation recovers the original import correlation id from durable revision metadata", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const timestamp = "2026-07-29T00:00:00.000Z";
  db.prepare(
    "INSERT INTO source_items (id, connection_id, external_id, kind, title, current_revision_id, state, first_seen_at, last_seen_at, deleted_at) VALUES ('item', 'system:uploads', 'upload:item', 'image', 'photo.png', NULL, 'ready_on_main', ?, ?, NULL)",
  ).run(timestamp, timestamp);
  db.prepare(
    "INSERT INTO source_revisions (id, source_item_id, external_revision, source_updated_at, metadata_json, content_manifest_json, content_hash, trust_level, sensitivity, captured_at) VALUES ('revision', 'item', NULL, NULL, ?, '[]', 'hash', 'user', 'internal', ?)",
  ).run(JSON.stringify({ correlationId: "durable-import-correlation" }), timestamp);
  db.prepare(
    "INSERT INTO source_revision_resources (id, source_revision_id, blob_sha256, role, file_name, relative_path, declared_media_type, detected_media_type, size_bytes, ordinal, availability, created_at) VALUES ('resource', 'revision', ?, 'primary', 'photo.png', NULL, 'image/png', 'image/png', 1, 0, 'managed', ?)",
  ).run("a".repeat(64), timestamp);
  db.prepare("UPDATE source_items SET current_revision_id = 'revision' WHERE id = 'item'").run();
  const inputs: Array<{ correlationId?: string }> = [];
  const scheduler = createDefaultDerivativeScheduler({
    db,
    derivatives: {
      request: async (input: { correlationId?: string }) => {
        inputs.push(input);
        return {};
      },
    } as never,
  });

  expect(scheduler.reconcile()).toBe(1);
  await scheduler.idle();
  expect(inputs).toHaveLength(5);
  expect(new Set(inputs.map((input) => input.correlationId))).toEqual(
    new Set(["durable-import-correlation"]),
  );
});

test("configures image preview requests at every adaptive resolution tier", () => {
  const raster = defaultDerivativeRequests([resource("photo.png", "image/png")]).filter(
    (request) => request.processor === "raster-thumbnail",
  );
  const svg = defaultDerivativeRequests([resource("diagram.svg", "image/svg+xml")]).filter(
    (request) => request.processor === "svg-safe-preview",
  );

  expect(raster.map((request) => request.configuration)).toEqual([
    { maximumDimension: 640 },
    { maximumDimension: 1280 },
    { maximumDimension: 2560 },
  ]);
  expect(svg.map((request) => request.configuration)).toEqual([
    { maximumDimension: 640 },
    { maximumDimension: 1280 },
    { maximumDimension: 2560 },
  ]);
});

function processors(value: SourceRevisionResourceRecord | SourceRevisionResourceRecord[]) {
  return defaultDerivativeRequests(Array.isArray(value) ? value : [value]).map(
    (request) => request.processor,
  );
}

function resource(fileName: string, detectedMediaType: string): SourceRevisionResourceRecord {
  return {
    id: "primary",
    sourceRevisionId: "revision",
    blobSha256: "a".repeat(64),
    role: "primary",
    fileName,
    detectedMediaType,
    sizeBytes: 1,
    ordinal: 0,
    availability: "managed",
    createdAt: "2026-07-29T00:00:00.000Z",
  };
}
