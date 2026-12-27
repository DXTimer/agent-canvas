import { expect, test } from "bun:test";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataActions } from "./actions";
import { createExternalDataAudit } from "./audit";
import { createCaptureStore } from "./capture-store";
import { createContentStore } from "./content-store";
import { createExternalDataRetention } from "./retention";
import { createExternalDataStats } from "./stats";
import { createContextMaterializations } from "./materializations";

test("capture quotas fail closed and audit records redact secret-shaped details", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-policy-"));
  try {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const now = () => "2026-07-17T00:00:00.000Z";
    const contentStore = createContentStore({
      db,
      rootDir: join(root, "content"),
      locationId: "main-host",
      now,
    });
    const audit = createExternalDataAudit({ db, hostId: "main-host", now });
    const actions = createExternalDataActions({
      db,
      contentStore,
      hostId: "main-host",
      now,
      assertLocalWritable: () => undefined,
      assertLocalPathApproved: () => undefined,
      recordAudit: audit.record,
    });
    expect(() =>
      actions.createConnection({
        kind: "notion",
        label: "Forged staging marker",
        syncPolicy: { _canonicalHostId: "attacker-host" },
      }),
    ).toThrow("reserved for daemon state");
    const connection = actions.createConnection({
      kind: "notion",
      label: "Quota",
      syncPolicy: { maxItemCount: 1, maxItemBytes: 4, maxTotalBytes: 4 },
    });
    const captures = createCaptureStore({ db, contentStore, now, recordAudit: audit.record });
    await captures.persist({
      connectionId: connection.id,
      externalId: "one",
      externalRevision: "provider-1",
      kind: "test",
      title: "One",
      metadata: {},
      representations: [
        {
          bytes: new TextEncoder().encode("four"),
          mediaType: "text/plain",
          fileName: "one.txt",
          role: "primary",
        },
      ],
    });
    const metadataOnlyRevision = await captures.persist({
      connectionId: connection.id,
      externalId: "one",
      externalRevision: "provider-2",
      kind: "test",
      title: "One",
      metadata: { providerChanged: true },
      representations: [
        {
          bytes: new TextEncoder().encode("four"),
          mediaType: "text/plain",
          fileName: "one.txt",
          role: "primary",
        },
      ],
    });
    expect(actions.getSourceRevision(metadataOnlyRevision.revision.id)).toBeDefined();
    expect(actions.listSourceRevisions(metadataOnlyRevision.item.id)).toHaveLength(2);
    expect(
      captures.persist({
        connectionId: connection.id,
        externalId: "two",
        kind: "test",
        title: "Two",
        metadata: {},
        representations: [
          {
            bytes: new TextEncoder().encode("same"),
            mediaType: "text/plain",
            fileName: "two.txt",
            role: "primary",
          },
        ],
      }),
    ).rejects.toThrow("item quota");
    expect(
      captures.persist({
        connectionId: connection.id,
        externalId: "one",
        kind: "test",
        title: "One",
        metadata: {},
        representations: [
          {
            bytes: new TextEncoder().encode("oversized"),
            mediaType: "text/plain",
            fileName: "one.txt",
            role: "primary",
          },
        ],
      }),
    ).rejects.toThrow("per-item quota");
    audit.record({
      action: "test.redaction",
      outcome: "failed",
      detail: {
        token: "do-not-store",
        endpoint: "https://example.com/path?secret=value",
      },
    });
    const redacted = audit.list({ action: "test.redaction" })[0];
    expect(redacted.detail).toEqual({ token: "[redacted]", endpoint: "[url]" });
    expect(audit.list({ action: "source.capture" })).toHaveLength(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("retention removes only unpinned historical revisions and reports storage metrics", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-retention-"));
  try {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    let timestamp = "2026-07-01T00:00:00.000Z";
    const now = () => timestamp;
    const contentStore = createContentStore({
      db,
      rootDir: join(root, "content"),
      locationId: "main-host",
      now,
    });
    const audit = createExternalDataAudit({ db, hostId: "main-host", now });
    const actions = createExternalDataActions({
      db,
      contentStore,
      hostId: "main-host",
      now,
      assertLocalWritable: () => undefined,
      assertLocalPathApproved: () => undefined,
    });
    const connection = actions.createConnection({
      kind: "notion",
      label: "Retention",
      syncPolicy: { retentionDays: 5 },
    });
    const captures = createCaptureStore({ db, contentStore, now });
    const first = await captures.persist({
      connectionId: connection.id,
      externalId: "page",
      externalRevision: "1",
      kind: "page",
      title: "Page",
      metadata: {},
      representations: [
        {
          bytes: new TextEncoder().encode("old revision"),
          mediaType: "text/plain",
          fileName: "page.txt",
          role: "primary",
        },
      ],
    });
    timestamp = "2026-07-10T00:00:00.000Z";
    const current = await captures.persist({
      connectionId: connection.id,
      externalId: "page",
      externalRevision: "2",
      kind: "page",
      title: "Page",
      metadata: {},
      representations: [
        {
          bytes: new TextEncoder().encode("current revision"),
          mediaType: "text/plain",
          fileName: "page.txt",
          role: "primary",
        },
      ],
    });
    timestamp = "2026-07-17T00:00:00.000Z";
    const retention = createExternalDataRetention({
      db,
      contentStore,
      now,
      recordAudit: audit.record,
      blobGraceDays: 0,
    });
    const result = await retention.run();
    expect(result).toMatchObject({ revisionCount: 1, blobCount: 1 });
    expect(actions.getSourceRevision(first.revision.id)).toBeUndefined();
    expect(actions.getSourceRevision(current.revision.id)).toBeDefined();
    expect(await contentStore.has(first.blobs[0].sha256)).toBe(false);
    expect(await contentStore.has(current.blobs[0].sha256)).toBe(true);
    const stats = createExternalDataStats(db).snapshot();
    expect(stats.revisions).toBe(1);
    expect(stats.blobs.count).toBe(1);
    expect(stats.auditOutcomes).toMatchObject({ succeeded: 1 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("retention protects only cache blobs leased by ready materializations", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-cache-retention-"));
  try {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    let timestamp = "2026-07-01T00:00:00.000Z";
    const now = () => timestamp;
    const contentStore = createContentStore({
      db,
      rootDir: join(root, "content"),
      locationId: "worker-host",
      storageClass: "cache",
      evictable: true,
      now,
    });
    const leased = await contentStore.putBytes(
      new TextEncoder().encode("leased cache"),
      "text/plain",
    );
    const orphan = await contentStore.putBytes(
      new TextEncoder().encode("orphan cache"),
      "text/plain",
    );
    const materializations = createContextMaterializations({
      db,
      client: createLoopbackDbClient(db as never),
      contentStore,
      rootDir: join(root, "materializations"),
      hostId: "worker-host",
      now,
    });
    await materializations.materializeProvided(
      "remote-package",
      [
        {
          id: "remote-resource",
          contextPackageId: "remote-package",
          blobSha256: leased.sha256,
          role: "primary",
          required: true,
          delivery: "materialized_file",
          trustLevel: "trusted_source",
          sensitivity: "internal",
          inclusionReason: "test lease",
        },
      ],
      { hostId: "worker-host" },
    );
    timestamp = "2026-07-17T00:00:00.000Z";
    const result = await createExternalDataRetention({
      db,
      contentStore,
      now,
      blobGraceDays: 1,
    }).run();
    expect(result.blobCount).toBe(1);
    expect(await contentStore.has(leased.sha256)).toBe(true);
    expect(await contentStore.has(orphan.sha256)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("retention preserves durable derivatives and active holds while evicting cache outputs", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-derivative-retention-"));
  try {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    let timestamp = "2026-07-01T00:00:00.000Z";
    const now = () => timestamp;
    const contentStore = createContentStore({
      db,
      rootDir: join(root, "content"),
      locationId: "main-host",
      now,
    });
    const original = await contentStore.putBytes(
      new TextEncoder().encode("original"),
      "text/plain",
    );
    const cache = await contentStore.putBytes(new TextEncoder().encode("cache"), "text/plain");
    const durable = await contentStore.putBytes(new TextEncoder().encode("durable"), "text/plain");
    const held = await contentStore.putBytes(new TextEncoder().encode("held"), "text/plain");
    const expired = await contentStore.putBytes(new TextEncoder().encode("expired"), "text/plain");
    db.exec(`
      INSERT INTO data_connections (
        id, kind, label, connector_host_id, non_secret_config_json,
        credential_binding_ref, sync_policy_json, status, last_checked_at,
        created_at, updated_at
      ) VALUES ('uploads', 'uploads', 'Uploads', 'main-host', '{}', NULL, '{}',
        'active', NULL, '${timestamp}', '${timestamp}');
      INSERT INTO source_items (
        id, connection_id, external_id, external_url, kind, title,
        current_revision_id, state, first_seen_at, last_seen_at, deleted_at
      ) VALUES ('source', 'uploads', 'upload', NULL, 'file', 'File', 'revision',
        'ready_on_main', '${timestamp}', '${timestamp}', NULL);
      INSERT INTO source_revisions (
        id, source_item_id, external_revision, source_updated_at, metadata_json,
        content_manifest_json, content_hash, trust_level, sensitivity, captured_at
      ) VALUES (
        'revision', 'source', '1', '${timestamp}', '{}',
        '[{"blobSha256":"${original.sha256}","role":"primary","mediaType":"text/plain","fileName":"file.txt","sizeBytes":8}]',
        'manifest', 'user', 'internal', '${timestamp}'
      );
      INSERT INTO source_derivations (
        id, source_revision_id, processor, processor_version, configuration_hash,
        input_manifest_hash, state, durability, started_at, finished_at, error_code,
        created_at, updated_at
      ) VALUES
        ('cache-derivation', 'revision', 'preview', '1', 'cache-config', 'manifest',
         'completed', 'cache', '${timestamp}', '${timestamp}', NULL, '${timestamp}', '${timestamp}'),
        ('durable-derivation', 'revision', 'preview', '1', 'durable-config', 'manifest',
         'completed', 'durable', '${timestamp}', '${timestamp}', NULL, '${timestamp}', '${timestamp}');
      INSERT INTO source_derived_resources (
        id, source_derivation_id, blob_sha256, role, media_type, file_name,
        size_bytes, ordinal, created_at
      ) VALUES
        ('cache-resource', 'cache-derivation', '${cache.sha256}', 'preview', 'text/plain',
         'cache.txt', 5, 0, '${timestamp}'),
        ('durable-resource', 'durable-derivation', '${durable.sha256}', 'extracted_text',
         'text/plain', 'durable.txt', 7, 0, '${timestamp}');
      INSERT INTO content_holds (
        id, blob_sha256, holder_kind, holder_id, reason, durability, expires_at, created_at
      ) VALUES
        ('durable-hold', '${held.sha256}', 'user', 'user-1', 'retain', 'durable', NULL,
         '${timestamp}'),
        ('expired-hold', '${expired.sha256}', 'derivation', 'old-job', 'expired',
         'lease', '2026-07-02T00:00:00.000Z', '${timestamp}');
    `);
    timestamp = "2026-07-17T00:00:00.000Z";

    const result = await createExternalDataRetention({
      db,
      contentStore,
      now,
      blobGraceDays: 1,
    }).run();

    expect(result.blobCount).toBe(2);
    expect(await contentStore.has(original.sha256)).toBe(true);
    expect(await contentStore.has(cache.sha256)).toBe(false);
    expect(await contentStore.has(durable.sha256)).toBe(true);
    expect(await contentStore.has(held.sha256)).toBe(true);
    expect(await contentStore.has(expired.sha256)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
