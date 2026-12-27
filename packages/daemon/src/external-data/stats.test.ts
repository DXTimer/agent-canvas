import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataAudit } from "./audit";
import { createContentStore } from "./content-store";
import { createExternalDataStats } from "./stats";

test("reports restart-stable import, dedup, integrity, derivative, lifecycle, and disk metrics", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-stats-"));
  try {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const now = () => "2026-07-29T12:00:00.000Z";
    const store = createContentStore({
      db,
      rootDir: join(root, "content"),
      locationId: "main-host",
      now,
    });
    const shared = await store.putBytes(new TextEncoder().encode("same bytes"), "text/plain");
    insertSource(db, {
      itemId: "source-a",
      revisionId: "revision-a",
      resourceId: "resource-a",
      blobSha256: shared.sha256,
      sizeBytes: shared.sizeBytes,
      state: "ready_on_main",
    });
    insertSource(db, {
      itemId: "source-b",
      revisionId: "revision-b",
      resourceId: "resource-b",
      blobSha256: shared.sha256,
      sizeBytes: shared.sizeBytes,
      state: "deleted",
    });
    insertSource(db, {
      itemId: "source-missing",
      revisionId: "revision-missing",
      resourceId: "resource-missing",
      blobSha256: "f".repeat(64),
      sizeBytes: 50,
      state: "ready_on_main",
    });
    db.prepare(
      `INSERT INTO file_imports (
         id, idempotency_key_digest, actor_kind, actor_id, correlation_id,
         connection_id, acquisition_channel, mode, state, trust_level,
         sensitivity, destination_canvas_id, destination_x, destination_y,
         batch_layout, target_source_item_id, part_count, total_bytes,
         received_bytes, verified_bytes, reserved_bytes, progress_json,
         staging_directory_id, source_ready, result_json, failure_code,
         failure_detail, started_at, finished_at, created_at, updated_at
       ) VALUES (
         'import-active', 'digest', 'user', 'user-1', 'correlation-1',
         'system:uploads', 'picker', 'managed_copy', 'receiving', 'user',
         'internal', NULL, NULL, NULL, 'grid', NULL, 1, 100,
         40, 0, 100, '{}', 'staging', 0, NULL, NULL, NULL,
         '2026-07-29T11:59:00.000Z', NULL,
         '2026-07-29T11:59:00.000Z', '2026-07-29T11:59:30.000Z'
       )`,
    ).run();
    db.prepare(
      `INSERT INTO source_derivations (
         id, source_revision_id, processor, processor_version,
         configuration_hash, input_manifest_hash, state, durability,
         started_at, finished_at, error_code, created_at, updated_at
       ) VALUES (
         'derivation-queued', 'revision-a', 'preview', '1',
         'config', 'manifest', 'queued', 'cache',
         NULL, NULL, NULL, ?, ?
       )`,
    ).run(now(), now());
    const audit = createExternalDataAudit({ db, hostId: "main-host", now });
    audit.record({
      action: "file-import.create",
      actorKind: "user",
      actorId: "user-1",
      bytes: 100,
      outcome: "succeeded",
      detail: { importId: "import-active", correlationId: "correlation-1" },
    });

    const stats = createExternalDataStats(db, {
      now,
      storagePath: root,
      hostId: "main-host",
      minimumFreeBytes: 0,
    }).snapshot();

    expect(stats.imports).toMatchObject({
      active: 1,
      totalBytes: 100,
      receivedBytes: 40,
      reservedBytes: 100,
      oldestAgeMs: 60_000,
    });
    expect(stats.deduplication).toEqual({
      logicalManagedBytes: shared.sizeBytes * 2 + 50,
      physicalManagedBytes: shared.sizeBytes + 50,
      savingsBytes: shared.sizeBytes,
    });
    expect(stats.storage.logical.originalBytes).toBe(shared.sizeBytes * 2 + 50);
    expect(stats.storage.physical.originalBytes).toBe(shared.sizeBytes);
    expect(stats.storage.durableHealth.missing).toBe(1);
    expect(stats.storage.disk).toMatchObject({ available: true, pressure: false });
    expect(stats.derivatives.byState).toMatchObject({ queued: 1 });
    expect(stats.lifecycle).toMatchObject({
      softDeletedSources: 1,
      pendingPurgeBytes: shared.sizeBytes,
    });
    expect(stats.auditCorrelation).toEqual({
      correlated: 1,
      uncorrelatedImportActions: 0,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("audit queries select one import correlation without leaking unrelated events", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const audit = createExternalDataAudit({
    db,
    hostId: "main-host",
    now: () => "2026-07-29T12:00:00.000Z",
  });
  for (const correlationId of ["correlation-a", "correlation-b"]) {
    audit.record({
      action: "file-import.complete",
      outcome: "succeeded",
      detail: { importId: `import-${correlationId}`, correlationId },
    });
  }
  expect(audit.list({ correlationId: "correlation-a" })).toHaveLength(1);
  expect(audit.list({ correlationId: "correlation-a" })[0].detail.correlationId).toBe(
    "correlation-a",
  );
  expect(() => audit.list({ correlationId: "bad\ncorrelation" })).toThrow("Invalid correlation id");
});

function insertSource(
  db: Database,
  input: {
    itemId: string;
    revisionId: string;
    resourceId: string;
    blobSha256: string;
    sizeBytes: number;
    state: "ready_on_main" | "deleted";
  },
) {
  const timestamp = "2026-07-29T12:00:00.000Z";
  db.prepare(
    `INSERT INTO source_items (
       id, connection_id, external_id, external_url, kind, title,
       current_revision_id, state, first_seen_at, last_seen_at, deleted_at
     ) VALUES (?, 'system:uploads', ?, NULL, 'text', ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.itemId,
    input.itemId,
    input.itemId,
    input.revisionId,
    input.state,
    timestamp,
    timestamp,
    input.state === "deleted" ? timestamp : null,
  );
  db.prepare(
    `INSERT INTO source_revisions (
       id, source_item_id, external_revision, source_updated_at, metadata_json,
       content_manifest_json, content_hash, trust_level, sensitivity, captured_at
     ) VALUES (?, ?, NULL, NULL, '{}', '[]', ?, 'user', 'internal', ?)`,
  ).run(input.revisionId, input.itemId, input.blobSha256, timestamp);
  db.prepare(
    `INSERT INTO source_revision_resources (
       id, source_revision_id, blob_sha256, role, file_name, relative_path,
       declared_media_type, detected_media_type, size_bytes, ordinal,
       availability, created_at
     ) VALUES (?, ?, ?, 'primary', ?, NULL, 'text/plain', 'text/plain', ?, 0, 'managed', ?)`,
  ).run(
    input.resourceId,
    input.revisionId,
    input.blobSha256,
    `${input.itemId}.txt`,
    input.sizeBytes,
    timestamp,
  );
}
