import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../../db/schema";
import { createExternalDataAudit } from "../audit";
import { createContentStore } from "../content-store";
import { createBlobGarbageCollector } from "./gc";
import { createMainConnectionContentHolds } from "./holds";
import { createSourceOrigins } from "./origins";
import { createSourceLifecycle } from "./sources";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("relinking and checking an origin never changes managed bytes, while refresh advances only changed revisions", async () => {
  const fixture = await makeFixture();
  const origins = createSourceOrigins(fixture);
  const binding = origins.relink({
    sourceItemId: fixture.itemId,
    kind: "filesystem_path",
    hostId: "host-1",
    locatorRef: "opaque-bookmark",
    displayHint: "report.pdf",
  });
  await origins.markChecked({ originBindingId: binding.id, availability: "unavailable" });
  expect(
    fixture.db.prepare("SELECT state FROM source_items WHERE id = ?").get(fixture.itemId),
  ).toEqual({ state: "ready_on_main" });

  await origins.markChecked({ originBindingId: binding.id, availability: "ready" });
  expect(
    await origins.applyRefresh({
      sourceItemId: fixture.itemId,
      originBindingId: binding.id,
      sourceRevisionId: fixture.revisionId,
    }),
  ).toMatchObject({ changed: false });
  const duplicate = "revision-duplicate";
  insertRevision(fixture.db, fixture.itemId, duplicate, "same-content", fixture.now());
  fixture.db
    .prepare(
      "INSERT INTO source_revision_resources (id, source_revision_id, blob_sha256, role, file_name, relative_path, declared_media_type, detected_media_type, size_bytes, ordinal, availability, created_at) VALUES ('resource-duplicate', ?, ?, 'primary', 'report.pdf', NULL, 'application/pdf', 'application/pdf', ?, 0, 'managed', ?)",
    )
    .run(duplicate, fixture.blob!.sha256, fixture.blob!.sizeBytes, fixture.now());
  expect(
    await origins.applyRefresh({
      sourceItemId: fixture.itemId,
      originBindingId: binding.id,
      sourceRevisionId: duplicate,
    }),
  ).toMatchObject({ changed: false, revision: { id: fixture.revisionId } });
  expect(fixture.db.prepare("SELECT COUNT(*) AS count FROM source_revisions").get()).toEqual({
    count: 1,
  });

  const changed = "revision-2";
  const changedBlob = await fixture.contentStore.putBytes(
    new TextEncoder().encode("changed"),
    "application/octet-stream",
  );
  insertRevision(fixture.db, fixture.itemId, changed, "different-content", fixture.now());
  fixture.db
    .prepare(
      "INSERT INTO source_revision_resources (id, source_revision_id, blob_sha256, role, file_name, relative_path, declared_media_type, detected_media_type, size_bytes, ordinal, availability, created_at) VALUES ('resource-2', ?, ?, 'primary', 'report.pdf', NULL, 'application/pdf', 'application/pdf', ?, 0, 'managed', ?)",
    )
    .run(changed, changedBlob.sha256, changedBlob.sizeBytes, fixture.now());
  expect(
    await origins.applyRefresh({
      sourceItemId: fixture.itemId,
      originBindingId: binding.id,
      sourceRevisionId: changed,
    }),
  ).toMatchObject({ changed: true });
  expect(
    fixture.db
      .prepare("SELECT current_revision_id FROM source_items WHERE id = ?")
      .get(fixture.itemId),
  ).toEqual({ current_revision_id: changed });
});

test("reference-only source becomes missing with an unavailable origin and returns host-bound on recovery", async () => {
  const fixture = await makeFixture({ withResource: false, state: "host_bound" });
  const origins = createSourceOrigins(fixture);
  const binding = origins.relink({
    sourceItemId: fixture.itemId,
    kind: "filesystem_path",
    hostId: "host-1",
    locatorRef: "opaque",
  });
  await origins.markChecked({ originBindingId: binding.id, availability: "unavailable" });
  expect(
    fixture.db.prepare("SELECT state FROM source_items WHERE id = ?").get(fixture.itemId),
  ).toEqual({ state: "missing" });
  await origins.markChecked({ originBindingId: binding.id, availability: "ready" });
  expect(
    fixture.db.prepare("SELECT state FROM source_items WHERE id = ?").get(fixture.itemId),
  ).toEqual({ state: "host_bound" });
});

test("origin refresh rejects managed resources whose physical CAS bytes are missing or corrupt", async () => {
  const fixture = await makeFixture();
  const origins = createSourceOrigins(fixture);
  const binding = origins.relink({
    sourceItemId: fixture.itemId,
    kind: "filesystem_path",
    hostId: "host-1",
    locatorRef: "opaque-refresh",
  });
  await origins.markChecked({ originBindingId: binding.id, availability: "ready" });

  const missingRevision = "revision-missing";
  const missingBlob = await fixture.contentStore.putBytes(
    new TextEncoder().encode("missing-refresh"),
    "application/octet-stream",
  );
  insertRevision(fixture.db, fixture.itemId, missingRevision, "missing-content", fixture.now());
  insertManagedResource(fixture, missingRevision, "resource-missing", missingBlob);
  await rm(fixture.contentStore.blobPath(missingBlob.sha256), { force: true });
  await expect(
    origins.applyRefresh({
      sourceItemId: fixture.itemId,
      originBindingId: binding.id,
      sourceRevisionId: missingRevision,
    }),
  ).rejects.toThrow("missing or corrupt");

  const corruptRevision = "revision-corrupt";
  const corruptBlob = await fixture.contentStore.putBytes(
    new TextEncoder().encode("corrupt-refresh"),
    "application/octet-stream",
  );
  insertRevision(fixture.db, fixture.itemId, corruptRevision, "corrupt-content", fixture.now());
  insertManagedResource(fixture, corruptRevision, "resource-corrupt", corruptBlob);
  const corruptPath = fixture.contentStore.blobPath(corruptBlob.sha256);
  await chmod(corruptPath, 0o600);
  await writeFile(corruptPath, Buffer.alloc(corruptBlob.sizeBytes, 0x78));
  await expect(
    origins.applyRefresh({
      sourceItemId: fixture.itemId,
      originBindingId: binding.id,
      sourceRevisionId: corruptRevision,
    }),
  ).rejects.toThrow("missing or corrupt");

  expect(
    fixture.db
      .prepare("SELECT current_revision_id FROM source_items WHERE id = ?")
      .get(fixture.itemId),
  ).toEqual({ current_revision_id: fixture.revisionId });
});

test("soft delete is restart-safe, context pins block purge, and GC keeps durable holds", async () => {
  const fixture = await makeFixture();
  const lifecycle = createSourceLifecycle({ ...fixture, graceDays: 30 });
  expect(lifecycle.softDelete(fixture.itemId)).toMatchObject({ alreadyDeleted: false });
  const restarted = createSourceLifecycle({ ...fixture, graceDays: 30 });
  expect(restarted.softDelete(fixture.itemId)).toMatchObject({ alreadyDeleted: true });

  fixture.advanceDays(31);
  fixture.db
    .prepare(
      "INSERT INTO context_package_resources (id, context_package_id, source_item_id, source_revision_id, blob_sha256, role, path_hint, required, delivery, trust_level, sensitivity, inclusion_reason) VALUES ('context-pin', 'package-1', ?, ?, ?, 'primary', NULL, 1, 'materialized_file', 'user', 'internal', 'test')",
    )
    .run(fixture.itemId, fixture.revisionId, fixture.blob!.sha256);
  expect(restarted.previewPurge(fixture.itemId)).toMatchObject({ canPurge: false });
  fixture.db.prepare("DELETE FROM context_package_resources WHERE id = 'context-pin'").run();
  expect(restarted.purge(fixture.itemId)).toMatchObject({ canPurge: true });
  expect(
    fixture.db.prepare("SELECT 1 FROM source_items WHERE id = ?").get(fixture.itemId),
  ).toBeNull();

  const holds = createMainConnectionContentHolds(fixture);
  holds.acquire({
    blobSha256: fixture.blob!.sha256,
    holderKind: "user",
    holderId: "retention",
    reason: "legal",
    durability: "durable",
  });
  fixture.advanceDays(1);
  const collector = createBlobGarbageCollector({
    ...fixture,
    quarantineRoot: join(fixture.root, "gc"),
    blobGraceDays: 0,
  });
  expect(await collector.collect()).toMatchObject({ collectedCount: 0 });
  holds.release(holds.list()[0]!.id);
  expect(await collector.collect()).toMatchObject({ collectedCount: 1 });
  expect(
    fixture.db.prepare("SELECT 1 FROM content_blobs WHERE sha256 = ?").get(fixture.blob!.sha256),
  ).toBeNull();
});

test("a copied image edit blocks purging both its external document base and parent sources", async () => {
  const fixture = await makeFixture({ suffix: "edit-lineage-a" });
  const parentItemId = "item-edit-lineage-b";
  const parentRevisionId = "revision-edit-lineage-b";
  const copyItemId = "item-edit-lineage-copy";
  const copyRevisionId = "revision-edit-lineage-copy";
  for (const [itemId, revisionId] of [
    [parentItemId, parentRevisionId],
    [copyItemId, copyRevisionId],
  ] as const) {
    fixture.db
      .prepare(
        "INSERT INTO source_items (id, connection_id, external_id, kind, title, current_revision_id, state, first_seen_at, last_seen_at, deleted_at) VALUES (?, 'uploads', ?, 'file', 'image', ?, 'ready_on_main', ?, ?, NULL)",
      )
      .run(itemId, itemId, revisionId, fixture.now(), fixture.now());
    insertRevision(fixture.db, itemId, revisionId, `content-${revisionId}`, fixture.now());
    insertManagedResource(fixture, revisionId, `resource-${revisionId}`, fixture.blob!);
  }
  fixture.db
    .prepare(
      `INSERT INTO source_image_edits (
         source_revision_id, source_item_id, parent_revision_id, save_mode,
         document_base_revision_id, base_resource_id, flattened_resource_id,
         edit_document_blob_sha256, edit_document_media_type,
         edit_document_schema_version, editor_version, actor_kind, actor_id,
         correlation_id, created_at
       ) VALUES (?, ?, ?, 'create_copy', ?, ?, ?, ?,
         'application/vnd.agent-canvas.image-edit+json', 1, 'editor-test/1',
         'user', 'editor', 'correlation-copy', ?)`,
    )
    .run(
      copyRevisionId,
      copyItemId,
      parentRevisionId,
      fixture.revisionId,
      "resource-edit-lineage-a",
      `resource-${copyRevisionId}`,
      fixture.blob!.sha256,
      fixture.now(),
    );

  const lifecycle = createSourceLifecycle({ ...fixture, graceDays: 1 });
  lifecycle.softDelete(fixture.itemId);
  lifecycle.softDelete(parentItemId);
  fixture.advanceDays(2);

  for (const sourceItemId of [fixture.itemId, parentItemId]) {
    const preview = lifecycle.previewPurge(sourceItemId);
    expect(preview.canPurge).toBe(false);
    expect(preview.blockers).toContainEqual({
      kind: "image_edit_lineage",
      id: copyRevisionId,
    });
    expect(() => lifecycle.purge(sourceItemId)).toThrow("image_edit_lineage");
  }
});

test("deletion deadline survives policy changes and purge preview names retained bytes and hold owners", async () => {
  const fixture = await makeFixture({ suffix: "detailed-preview" });
  const recordAudit = createExternalDataAudit({
    db: fixture.db,
    hostId: "main",
    now: fixture.now,
  }).record;
  const lifecycle = createSourceLifecycle({
    ...fixture,
    graceDays: 30,
    recordAudit,
  });
  const deleted = lifecycle.softDelete(fixture.itemId, { actorId: "user-42" });
  const originalDeadline = deleted.eligibleAt;
  const hold = createMainConnectionContentHolds(fixture).acquire({
    blobSha256: fixture.blob!.sha256,
    holderKind: "user",
    holderId: "legal-owner",
    reason: "legal retention",
    durability: "durable",
  });

  const restartedWithDifferentPolicy = createSourceLifecycle({
    ...fixture,
    graceDays: 1,
    recordAudit,
  });
  fixture.advanceDays(31);
  const blocked = restartedWithDifferentPolicy.previewPurge(fixture.itemId);
  expect(blocked).toMatchObject({
    deletedBy: "user-42",
    eligibleAt: originalDeadline,
    eligibleRevisionIds: [],
    retainedRevisionIds: [fixture.revisionId],
    activeHolds: [
      {
        id: hold.id,
        blobSha256: fixture.blob!.sha256,
        holderKind: "user",
        holderId: "legal-owner",
        reason: "legal retention",
        durability: "durable",
      },
    ],
    immediatelyReclaimableBytes: 0,
    eventuallyReclaimableBytes: 0,
    canPurge: false,
  });

  createMainConnectionContentHolds(fixture).release(hold.id);
  const reclaimable = restartedWithDifferentPolicy.previewPurge(fixture.itemId);
  expect(reclaimable).toMatchObject({
    eligibleRevisionIds: [fixture.revisionId],
    retainedRevisionIds: [],
    originalBlobsBecomingUnreferenced: [
      { sha256: fixture.blob!.sha256, sizeBytes: fixture.blob!.sizeBytes },
    ],
    immediatelyReclaimableBytes: fixture.blob!.sizeBytes,
    eventuallyReclaimableBytes: fixture.blob!.sizeBytes,
    canPurge: true,
  });
});

test("restore does not claim managed readiness for missing or corrupt CAS bytes", async () => {
  for (const damage of ["missing", "corrupt"] as const) {
    const fixture = await makeFixture({ suffix: `restore-${damage}` });
    const lifecycle = createSourceLifecycle(fixture);
    lifecycle.softDelete(fixture.itemId);
    const path = fixture.contentStore.blobPath(fixture.blob!.sha256);
    if (damage === "missing") {
      await rm(path, { force: true });
    } else {
      await chmod(path, 0o600);
      await writeFile(path, Buffer.alloc(fixture.blob!.sizeBytes, 0x78));
    }

    expect(await lifecycle.restore(fixture.itemId)).toMatchObject({
      restored: true,
      item: { state: "missing" },
    });
  }
});

test("soft delete tombstones graph placement and restore reactivates only selected presentations", async () => {
  const fixture = await makeFixture();
  fixture.db
    .prepare(
      "INSERT INTO canvases (id, title, created_at, updated_at, revision) VALUES ('canvas-1', 'One', ?, ?, 0), ('canvas-2', 'Two', ?, ?, 0)",
    )
    .run(fixture.now(), fixture.now(), fixture.now(), fixture.now());
  fixture.db
    .prepare(
      "INSERT INTO objects (id, kind, title, referenced_record_kind, referenced_record_id, content_json, metadata_json, status, created_by, created_at, updated_at, archived_at) VALUES ('source-object', 'source', 'Report', 'source_item', ?, '{}', '{}', 'active', 'user', ?, ?, NULL)",
    )
    .run(fixture.itemId, fixture.now(), fixture.now());
  for (const [id, canvasId] of [
    ["presentation-1", "canvas-1"],
    ["presentation-2", "canvas-2"],
  ]) {
    fixture.db
      .prepare(
        "INSERT INTO presentations (id, canvas_id, object_id, kind, x, y, width, height, rotation, status, created_by, created_at, updated_at) VALUES (?, ?, 'source-object', 'card', 0, 0, 100, 100, 0, 'visible', 'user', ?, ?)",
      )
      .run(id, canvasId, fixture.now(), fixture.now());
  }
  fixture.db
    .prepare(
      "INSERT INTO presentations (id, canvas_id, object_id, kind, x, y, width, height, rotation, status, created_by, created_at, updated_at) VALUES ('presentation-old', 'canvas-1', 'source-object', 'card', 0, 0, 100, 100, 0, 'archived', 'user', ?, ?)",
    )
    .run(fixture.now(), fixture.now());
  const emitted: string[] = [];
  const lifecycle = createSourceLifecycle({
    ...fixture,
    emitCanvasDelta: (canvasId) => emitted.push(canvasId),
  });

  const deleted = lifecycle.softDelete(fixture.itemId, { actorId: "user-1" });

  expect(deleted.preview).toMatchObject({
    objectIds: ["source-object"],
    presentationIds: ["presentation-1", "presentation-2"],
  });
  expect(fixture.db.prepare("SELECT status FROM objects WHERE id = 'source-object'").get()).toEqual(
    { status: "archived" },
  );
  expect(
    fixture.db.prepare("SELECT DISTINCT status FROM presentations ORDER BY status").all(),
  ).toEqual([{ status: "archived" }]);
  expect(emitted.sort()).toEqual(["canvas-1", "canvas-2"]);
  expect(lifecycle.previewRestore(fixture.itemId)).toMatchObject({
    objectIds: ["source-object"],
    presentationIds: ["presentation-1", "presentation-2"],
  });

  const restored = await lifecycle.restore(fixture.itemId, {
    actorId: "user-1",
    presentationIds: ["presentation-2"],
  });

  expect(restored).toMatchObject({
    restored: true,
    presentationIds: ["presentation-2"],
  });
  expect(fixture.db.prepare("SELECT status FROM objects WHERE id = 'source-object'").get()).toEqual(
    { status: "active" },
  );
  expect(fixture.db.prepare("SELECT id, status FROM presentations ORDER BY id").all()).toEqual([
    { id: "presentation-1", status: "archived" },
    { id: "presentation-2", status: "visible" },
    { id: "presentation-old", status: "archived" },
  ]);
  expect(
    fixture.db.prepare("SELECT COUNT(*) AS count FROM source_presentation_tombstones").get(),
  ).toEqual({ count: 0 });
});

test("soft delete durably preserves each relation status and restores only lifecycle tombstones", async () => {
  const fixture = await makeFixture({ persistent: true });
  fixture.db
    .prepare(
      "INSERT INTO objects (id, kind, title, referenced_record_kind, referenced_record_id, content_json, metadata_json, status, created_by, created_at, updated_at, archived_at) VALUES ('source-object', 'source', 'Report', 'source_item', ?, '{}', '{}', 'active', 'user', ?, ?, NULL), ('peer-object', 'note', 'Peer', NULL, NULL, '{}', '{}', 'active', 'user', ?, ?, NULL)",
    )
    .run(fixture.itemId, fixture.now(), fixture.now(), fixture.now(), fixture.now());
  const insertRelation = fixture.db.prepare(
    "INSERT INTO relations (id, source_object_id, target_object_id, kind, status, origin, created_by, created_at, updated_at, rationale, metadata_json) VALUES (?, 'source-object', 'peer-object', 'references', ?, 'user', 'user', ?, ?, NULL, NULL)",
  );
  for (const status of ["proposed", "confirmed", "rejected", "archived"]) {
    insertRelation.run(`relation-${status}`, status, fixture.now(), fixture.now());
  }

  createSourceLifecycle(fixture).softDelete(fixture.itemId);
  expect(
    fixture.db
      .prepare(
        "SELECT relation_id, prior_status FROM source_relation_tombstones ORDER BY relation_id",
      )
      .all(),
  ).toEqual([
    { relation_id: "relation-confirmed", prior_status: "confirmed" },
    { relation_id: "relation-proposed", prior_status: "proposed" },
    { relation_id: "relation-rejected", prior_status: "rejected" },
  ]);

  fixture.db.close();
  const restartedDb = new Database(fixture.databasePath!);
  initializeDaemonDatabase(restartedDb);
  const restartedContentStore = createContentStore({
    db: restartedDb,
    rootDir: join(fixture.root, "content"),
    locationId: "main",
    now: fixture.now,
  });
  const restarted = createSourceLifecycle({
    ...fixture,
    db: restartedDb,
    contentStore: restartedContentStore,
  });
  expect(restarted.previewRestore(fixture.itemId).relationIds).toEqual([
    "relation-confirmed",
    "relation-proposed",
    "relation-rejected",
  ]);
  expect(await restarted.restore(fixture.itemId)).toMatchObject({
    restored: true,
    relations: [
      { id: "relation-confirmed", status: "confirmed" },
      { id: "relation-proposed", status: "proposed" },
      { id: "relation-rejected", status: "rejected" },
    ],
  });
  expect(restartedDb.prepare("SELECT id, status FROM relations ORDER BY id").all()).toEqual([
    { id: "relation-archived", status: "archived" },
    { id: "relation-confirmed", status: "confirmed" },
    { id: "relation-proposed", status: "proposed" },
    { id: "relation-rejected", status: "rejected" },
  ]);
  expect(
    restartedDb.prepare("SELECT COUNT(*) AS count FROM source_relation_tombstones").get(),
  ).toEqual({ count: 0 });
  restartedDb.close();
});

test("concurrent collectors claim once and restart reconciliation restores a byte left in quarantine", async () => {
  const fixture = await makeFixture({ withResource: false });
  fixture.advanceDays(1);
  const gcRoot = join(fixture.root, "gc");
  const first = createBlobGarbageCollector({
    ...fixture,
    quarantineRoot: gcRoot,
    blobGraceDays: 0,
  });
  const second = createBlobGarbageCollector({
    ...fixture,
    quarantineRoot: gcRoot,
    blobGraceDays: 0,
  });
  expect(first.eligible(fixture.now())).toHaveLength(1);
  const [a, b] = await Promise.all([first.collect(), second.collect()]);
  expect(a.collectedCount + b.collectedCount, JSON.stringify([a, b])).toBe(1);

  const fresh = await makeFixture({ withResource: false, suffix: "restart" });
  const restartRoot = join(fresh.root, "gc");
  const quarantine = join(
    restartRoot,
    fresh.blob!.sha256.slice(0, 2),
    fresh.blob!.sha256.slice(2, 4),
    fresh.blob!.sha256,
  );
  await mkdir(dirname(quarantine), { recursive: true });
  await rename(fresh.contentStore.blobPath(fresh.blob!.sha256), quarantine);
  fresh.db
    .prepare(
      "INSERT INTO content_holds (id, blob_sha256, holder_kind, holder_id, reason, durability, expires_at, created_at) VALUES ('crash-hold', ?, 'gc_quarantine', 'crash-run', 'two-phase-collection', 'durable', NULL, ?)",
    )
    .run(fresh.blob!.sha256, fresh.now());
  const recovered = await createBlobGarbageCollector({
    ...fresh,
    quarantineRoot: restartRoot,
    blobGraceDays: 0,
  }).reconcile();
  expect(recovered).toMatchObject({ restored: 1, released: 1 });
  expect(await Bun.file(fresh.contentStore.blobPath(fresh.blob!.sha256)).exists()).toBe(true);

  const reinstalled = await makeFixture({ withResource: false, suffix: "reinstalled" });
  const reinstalledRoot = join(reinstalled.root, "gc");
  const staleQuarantine = join(
    reinstalledRoot,
    reinstalled.blob!.sha256.slice(0, 2),
    reinstalled.blob!.sha256.slice(2, 4),
    reinstalled.blob!.sha256,
  );
  await mkdir(dirname(staleQuarantine), { recursive: true });
  await rename(reinstalled.contentStore.blobPath(reinstalled.blob!.sha256), staleQuarantine);
  await reinstalled.contentStore.putBytes(
    new TextEncoder().encode("payload-reinstalled"),
    "application/octet-stream",
  );
  reinstalled.db
    .prepare(
      "INSERT INTO content_holds (id, blob_sha256, holder_kind, holder_id, reason, durability, expires_at, created_at) VALUES ('stale-hold', ?, 'gc_quarantine', 'stale-run', 'two-phase-collection', 'durable', NULL, ?)",
    )
    .run(reinstalled.blob!.sha256, reinstalled.now());
  const cleaned = await createBlobGarbageCollector({
    ...reinstalled,
    quarantineRoot: reinstalledRoot,
    blobGraceDays: 0,
  }).reconcile();
  expect(cleaned).toMatchObject({ removed: 1, released: 1 });
  expect(await Bun.file(staleQuarantine).exists()).toBe(false);
  expect(await Bun.file(reinstalled.contentStore.blobPath(reinstalled.blob!.sha256)).exists()).toBe(
    true,
  );
});

test("a concurrent CAS reuse refreshes a restart-safe installation claim before collection", async () => {
  const fixture = await makeFixture({ withResource: false, suffix: "install-claim" });
  fixture.advanceDays(8);
  let reinstalled = false;
  const collector = createBlobGarbageCollector({
    ...fixture,
    quarantineRoot: join(fixture.root, "gc-install-claim"),
    blobGraceDays: 7,
    onCandidateQuarantined: async () => {
      const reused = await fixture.contentStore.putBytes(
        new TextEncoder().encode("payload-install-claim"),
        "application/octet-stream",
      );
      expect(reused.sha256).toBe(fixture.blob!.sha256);
      reinstalled = true;
    },
  });
  expect(collector.eligible(fixture.now())).toHaveLength(1);

  expect(await collector.collect()).toMatchObject({
    candidateCount: 1,
    collectedCount: 0,
    skipped: [{ sha256: fixture.blob!.sha256, reason: "became_referenced" }],
  });
  expect(reinstalled).toBe(true);
  expect(await fixture.contentStore.verify(fixture.blob!.sha256)).toBe(true);
  expect(
    fixture.db
      .prepare("SELECT COUNT(*) AS count FROM content_holds WHERE holder_kind = 'gc_quarantine'")
      .get(),
  ).toEqual({ count: 0 });

  const restarted = createBlobGarbageCollector({
    ...fixture,
    quarantineRoot: join(fixture.root, "gc-install-claim"),
    blobGraceDays: 7,
  });
  expect(restarted.eligible(fixture.now())).toEqual([]);
  fixture.advanceDays(8);
  expect(restarted.eligible(fixture.now()).map((blob) => blob.sha256)).toEqual([
    fixture.blob!.sha256,
  ]);
});

test("malformed historical manifests do not disable collection", async () => {
  const fixture = await makeFixture({ withResource: false, suffix: "malformed-history" });
  fixture.db
    .prepare(
      "INSERT INTO source_revisions (id, source_item_id, external_revision, source_updated_at, metadata_json, content_manifest_json, content_hash, trust_level, sensitivity, captured_at) VALUES ('malformed-old', ?, 'old', NULL, '{}', '{broken', 'old-content', 'user', 'internal', ?)",
    )
    .run(fixture.itemId, fixture.now());
  fixture.advanceDays(1);
  const collector = createBlobGarbageCollector({
    ...fixture,
    quarantineRoot: join(fixture.root, "gc-malformed"),
    blobGraceDays: 0,
  });

  expect(collector.eligible(fixture.now())).toHaveLength(1);
  expect(await collector.collect()).toMatchObject({ collectedCount: 1 });
});

async function makeFixture({
  withResource = true,
  state = "ready_on_main",
  suffix = "",
  persistent = false,
}: {
  withResource?: boolean;
  state?: string;
  suffix?: string;
  persistent?: boolean;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), `agent-canvas-lifecycle-${suffix}`));
  roots.push(root);
  const databasePath = persistent ? join(root, "daemon.sqlite") : undefined;
  const db = new Database(databasePath ?? ":memory:");
  initializeDaemonDatabase(db);
  let timestamp = new Date("2026-07-29T00:00:00.000Z");
  const now = () => timestamp.toISOString();
  const advanceDays = (days: number) => {
    timestamp = new Date(timestamp.getTime() + days * 86_400_000);
  };
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "main",
    now,
  });
  const blob = await contentStore.putBytes(
    new TextEncoder().encode(`payload-${suffix}`),
    "application/octet-stream",
  );
  const itemId = `item-${suffix || "one"}`;
  const revisionId = `revision-${suffix || "one"}`;
  db.prepare(
    "INSERT INTO source_items (id, connection_id, external_id, kind, title, current_revision_id, state, first_seen_at, last_seen_at, deleted_at) VALUES (?, 'uploads', ?, 'file', 'report', ?, ?, ?, ?, NULL)",
  ).run(itemId, itemId, revisionId, state, now(), now());
  insertRevision(db, itemId, revisionId, "same-content", now());
  if (withResource)
    db.prepare(
      "INSERT INTO source_revision_resources (id, source_revision_id, blob_sha256, role, file_name, relative_path, declared_media_type, detected_media_type, size_bytes, ordinal, availability, created_at) VALUES (?, ?, ?, 'primary', 'report.bin', NULL, 'application/octet-stream', 'application/octet-stream', ?, 0, 'managed', ?)",
    ).run(`resource-${suffix || "one"}`, revisionId, blob.sha256, blob.sizeBytes, now());
  return { root, db, databasePath, now, advanceDays, contentStore, itemId, revisionId, blob };
}

function insertRevision(
  db: Database,
  itemId: string,
  id: string,
  contentHash: string,
  timestamp: string,
) {
  db.prepare(
    "INSERT INTO source_revisions (id, source_item_id, external_revision, source_updated_at, metadata_json, content_manifest_json, content_hash, trust_level, sensitivity, captured_at) VALUES (?, ?, ?, NULL, '{}', '[]', ?, 'user', 'internal', ?)",
  ).run(id, itemId, id, contentHash, timestamp);
}

function insertManagedResource(
  fixture: Awaited<ReturnType<typeof makeFixture>>,
  revisionId: string,
  resourceId: string,
  blob: { sha256: string; sizeBytes: number },
) {
  fixture.db
    .prepare(
      "INSERT INTO source_revision_resources (id, source_revision_id, blob_sha256, role, file_name, relative_path, declared_media_type, detected_media_type, size_bytes, ordinal, availability, created_at) VALUES (?, ?, ?, 'primary', 'report.bin', NULL, 'application/octet-stream', 'application/octet-stream', ?, 0, 'managed', ?)",
    )
    .run(resourceId, revisionId, blob.sha256, blob.sizeBytes, fixture.now());
}
