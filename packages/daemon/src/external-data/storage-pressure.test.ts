import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataAudit } from "./audit";
import { createContentStore } from "./content-store";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { createMainConnectionContentHolds } from "./lifecycle/holds";
import { createStoragePressureController } from "./storage-pressure";

test("storage pressure dry-runs then evicts only unheld cache bytes with correlated audit", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-pressure-"));
  try {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const now = () => "2026-07-29T12:00:00.000Z";
    const store = createContentStore({
      db,
      rootDir: join(root, "content"),
      locationId: "worker-host",
      storageClass: "cache",
      evictable: true,
      now,
    });
    const evictable = await store.putBytes(
      new TextEncoder().encode("reproducible cache"),
      "text/plain",
    );
    const held = await store.putBytes(new TextEncoder().encode("held cache"), "text/plain");
    createMainConnectionContentHolds({ db, now }).acquire({
      blobSha256: held.sha256,
      holderKind: "materialization",
      holderId: "materialization-1",
      reason: "active runtime",
      durability: "lease",
      expiresAt: "2026-07-30T12:00:00.000Z",
    });
    const audit = createExternalDataAudit({ db, hostId: "worker-host", now });
    const pressure = createStoragePressureController({
      db,
      client: createLoopbackDbClient(db as never),
      contentStore: store,
      storagePath: root,
      quarantineRoot: join(root, "pressure-quarantine"),
      locationId: "worker-host",
      now,
      recordAudit: audit.record,
      minimumFreeBytes: 0,
      targetFreeBytes: 0,
    });
    const before = pressure.status();
    expect(before.evictableCacheBytes).toBe(evictable.sizeBytes);

    const dryRun = await pressure.relieve({
      dryRun: true,
      targetFreeBytes: before.availableBytes + evictable.sizeBytes,
      correlationId: "pressure-correlation",
    });
    expect(dryRun).toMatchObject({
      candidateCount: 1,
      evictedCount: 0,
      reclaimedBytes: evictable.sizeBytes,
    });
    expect(await store.has(evictable.sha256)).toBe(true);

    const relieved = await pressure.relieve({
      targetFreeBytes: before.availableBytes + evictable.sizeBytes,
      correlationId: "pressure-correlation",
    });
    expect(relieved).toMatchObject({
      candidateCount: 1,
      evictedCount: 1,
      reclaimedBytes: evictable.sizeBytes,
    });
    expect(await store.has(evictable.sha256)).toBe(false);
    expect(await store.has(held.sha256)).toBe(true);
    expect(
      db
        .prepare(
          "SELECT state FROM content_replicas WHERE blob_sha256 = ? AND location_id = 'worker-host'",
        )
        .get(evictable.sha256),
    ).toEqual({ state: "missing" });
    expect(audit.list({ correlationId: "pressure-correlation" })).toHaveLength(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("storage pressure reconciliation restores an interrupted quarantined cache replica", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-pressure-recovery-"));
  try {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const now = () => "2026-07-29T12:00:00.000Z";
    const store = createContentStore({
      db,
      rootDir: join(root, "content"),
      locationId: "worker-host",
      storageClass: "cache",
      evictable: true,
      now,
    });
    const blob = await store.putBytes(new TextEncoder().encode("recover me"), "text/plain");
    const quarantineRoot = join(root, "pressure-quarantine");
    const quarantined = join(
      quarantineRoot,
      blob.sha256.slice(0, 2),
      blob.sha256.slice(2, 4),
      blob.sha256,
    );
    await mkdir(dirname(quarantined), { recursive: true });
    await rename(store.blobPath(blob.sha256), quarantined);
    db.prepare(
      `UPDATE content_replicas
       SET state = 'pending', error = 'storage-pressure:claimed:run:correlation'
       WHERE blob_sha256 = ? AND location_id = 'worker-host'`,
    ).run(blob.sha256);
    const pressure = createStoragePressureController({
      db,
      client: createLoopbackDbClient(db as never),
      contentStore: store,
      storagePath: root,
      quarantineRoot,
      locationId: "worker-host",
      now,
      minimumFreeBytes: 0,
      targetFreeBytes: 0,
    });

    expect(await pressure.reconcile()).toEqual({ restored: 1, removed: 0, markedMissing: 0 });
    expect(await store.verify(blob.sha256)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
