import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import type {
  AgentCanvasBackupBundle,
  ContentBearingBackupManifest,
  ContentBearingBackupResult,
  ContentBearingRestoreMode,
  ContentBearingRestoreResult,
  ImportBackupResponse,
} from "@agent-canvas/shared";
import type { ExternalDataDatabase } from "../external-data/database";
import type { createContentStore } from "../external-data/content-store";
import { createMainConnectionContentHolds } from "../external-data/lifecycle/holds";
import { AGENT_CANVAS_BACKUP_POLICY } from "./policy";

const MAGIC = Buffer.from("ACBKP2\0", "binary");
const TAG_BYTES = 16;
const MAX_HEADER_BYTES = 8 * 1024;
const MAX_ENTRY_HEADER_BYTES = 64 * 1024;
const MAX_METADATA_BYTES = 256 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_BLOBS = 1_000_000;
// A single AES-GCM nonce has a practical plaintext ceiling below 64 GiB. This
// v1 envelope deliberately caps encrypted archives at 2 GiB rather than
// approaching that limit; larger portable backups require a future chunked
// nonce format, never nonce reuse.
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024;

type ArchiveHeader = {
  format: "agent-canvas-content-backup-envelope";
  version: 1;
  cipher: "aes-256-gcm";
  kdf: { name: "scrypt"; N: 16_384; r: 8; p: 1; salt: string };
  iv: string;
};

type RequiredBlob = {
  sha256: string;
  sizeBytes: number;
  storageClass: "managed" | "cache";
  sensitivity: ContentBearingBackupManifest["blobs"][number]["sensitivity"];
  owningReferences: ContentBearingBackupManifest["blobs"][number]["owningReferences"];
  requiredBy: ContentBearingBackupManifest["blobs"][number]["requiredBy"];
  mediaType: string;
  referenceCount: number;
};

type StagedArchive = {
  manifest: ContentBearingBackupManifest;
  bundle: AgentCanvasBackupBundle;
  blobPaths: Map<string, string>;
};

type ArchiveByteCounter = { value: number };

/**
 * Versioned encrypted archive for durable managed bytes. Metadata export/import
 * remains injected so legacy v1 JSON backups are neither replaced nor changed.
 */
export function createContentBearingBackup({
  db,
  contentStore,
  now,
  stagingRoot,
  exportMetadata,
  importMetadata,
  replaceMetadata,
}: {
  db: ExternalDataDatabase;
  contentStore: ReturnType<typeof createContentStore>;
  now: () => string;
  stagingRoot: string;
  exportMetadata: () => AgentCanvasBackupBundle;
  importMetadata: (
    bundle: AgentCanvasBackupBundle,
    mode: "merge",
    beforeCommit: () => void,
  ) => ImportBackupResponse;
  replaceMetadata?: (
    bundle: AgentCanvasBackupBundle,
    beforeCommit: () => void,
  ) => ImportBackupResponse;
}) {
  const exportArchive = async ({
    archivePath,
    passphrase,
  }: {
    archivePath: string;
    passphrase: string;
  }): Promise<ContentBearingBackupResult> => {
    validatePassphrase(passphrase);
    const metadata = structuredClone(exportMetadata());
    assertPortableMetadata(metadata);
    const archiveId = randomBytes(16).toString("hex");
    const portableHolds = portableHoldsFromDatabase(db);
    const omittedCacheDerivatives = omitReconstructibleCacheMetadata(metadata);
    const required = requiredBlobsFromBundle(metadata, portableHolds);
    const requiredHashes = new Set(required.map((blob) => blob.sha256));
    metadata.tables.content_blobs = metadata.tables.content_blobs.filter((row) =>
      requiredHashes.has(String(row.sha256)),
    );
    const expectedBytes = required.reduce((total, blob) => total + blob.sizeBytes, 0);
    if (expectedBytes > MAX_ARCHIVE_BYTES - MAX_MANIFEST_BYTES - MAX_METADATA_BYTES) {
      throw new Error(
        "Content backup exceeds the v1 2 GiB AES-GCM archive cap; use a future chunked backup format.",
      );
    }
    const manifest = makeManifest({
      archiveId,
      required,
      metadata,
      portableHolds,
      omittedCacheDerivatives,
      createdAt: now(),
    });
    const holds = createMainConnectionContentHolds({ db, now });
    const expiry = new Date(Date.parse(now()) + 6 * 60 * 60 * 1_000).toISOString();
    const leases = [] as ReturnType<typeof holds.acquire>[];
    try {
      for (const blob of required) {
        leases.push(
          holds.acquire({
            blobSha256: blob.sha256,
            holderKind: "backup",
            holderId: archiveId,
            reason: "content-bearing-export",
            durability: "lease",
            expiresAt: expiry,
          }),
        );
      }
      for (const blob of required) {
        if (!(await contentStore.verify(blob.sha256))) {
          throw new Error(
            `Backup is incomplete: required blob is missing or corrupt (${blob.sha256}).`,
          );
        }
      }
      await writeEncryptedArchive({
        archivePath,
        passphrase,
        manifest,
        metadata,
        blobs: required,
        contentStore,
      });
    } finally {
      for (const lease of leases) holds.release(lease.id);
    }
    const encryptedBytes = (await stat(archivePath)).size;
    return { archivePath, manifest, encryptedBytes };
  };

  const restoreArchive = async ({
    archivePath,
    passphrase,
    mode = "merge",
  }: {
    archivePath: string;
    passphrase: string;
    mode?: ContentBearingRestoreMode;
  }): Promise<ContentBearingRestoreResult> => {
    validatePassphrase(passphrase);
    if (mode === "clean" && !replaceMetadata)
      throw new Error("Clean content restore requires an explicit metadata replacement operation.");
    const workRoot = join(stagingRoot, `restore-${randomBytes(12).toString("hex")}`);
    await mkdir(workRoot, { recursive: true, mode: 0o700 });
    const created: Array<{ sha256: string; path: string }> = [];
    const restoredHoldIds: string[] = [];
    let preexistingPortableHoldIds = new Set<string>();
    let metadataVisible = false;
    try {
      const staged = await decryptAndStage({ archivePath, passphrase, workRoot });
      const required = requiredBlobsFromBundle(staged.bundle, staged.manifest.portableHolds);
      const requiredBySha256 = new Map(required.map((blob) => [blob.sha256, blob]));
      assertManifestClosure(staged.manifest, required);
      const localLocationId = exportMetadata().source.hostId;
      let restoredBlobCount = 0;
      let reusedBlobCount = 0;
      // Authenticate, stage, hash, and install every required byte before clean
      // mode mutates visible metadata. This keeps ENOSPC and CAS failures
      // non-destructive.
      for (const blob of staged.manifest.blobs) {
        const path = staged.blobPaths.get(blob.sha256);
        if (!path) throw new Error(`Archive omitted staged blob ${blob.sha256}.`);
        const requiredBlob = requiredBySha256.get(blob.sha256);
        if (!requiredBlob) throw new Error(`Archive manifest has no metadata for ${blob.sha256}.`);
        const installed = await contentStore.installPrivateFileWithOutcome({
          sourcePath: path,
          mediaType: requiredBlob.mediaType,
          expectedSha256: blob.sha256,
          expectedSizeBytes: blob.sizeBytes,
          replicaKind: "main",
          writeStorageClass: blob.storageClass,
          writeEvictable: blob.storageClass === "cache",
        });
        if (installed.outcome === "created") {
          created.push({ sha256: blob.sha256, path: contentStore.blobPath(blob.sha256) });
          restoredBlobCount += 1;
        } else reusedBlobCount += 1;
      }
      const holds = createMainConnectionContentHolds({ db, now });
      preexistingPortableHoldIds = new Set(
        staged.manifest.portableHolds
          .map((hold) =>
            db
              .prepare(
                `SELECT id FROM content_holds
                 WHERE blob_sha256 = ? AND holder_kind = ? AND holder_id = ? AND reason = ?`,
              )
              .get(hold.blobSha256, hold.holderKind, hold.holderId, hold.reason),
          )
          .filter((row): row is { id: unknown } => Boolean(row))
          .map((row) => String(row.id)),
      );
      const restorePortableHolds = () => {
        for (const hold of staged.manifest.portableHolds) {
          const restored = holds.acquire({
            blobSha256: hold.blobSha256,
            holderKind: hold.holderKind,
            holderId: hold.holderId,
            reason: hold.reason,
            durability: "durable",
          });
          if (!preexistingPortableHoldIds.has(restored.id)) restoredHoldIds.push(restored.id);
        }
      };
      const restoreInventoryAndAvailability = () => {
        restoreReplicaInventory({
          db,
          manifest: staged.manifest,
          locationId: localLocationId,
          timestamp: now(),
        });
        restoreOmittedCacheRequirements(db, staged.manifest, now());
        reconcileRestoredSourceAvailability(db, staged.bundle);
      };
      let metadata: ImportBackupResponse;
      if (mode === "clean") {
        metadata = replaceMetadata!(staged.bundle, () => {
          restorePortableHolds();
          restoreInventoryAndAvailability();
        });
        metadataVisible = true;
      } else {
        // Metadata and its restored holds/availability become visible in the
        // same commit. A post-import collision cannot leave a partial merge.
        metadata = importMetadata(staged.bundle, "merge", () => {
          restorePortableHolds();
          restoreInventoryAndAvailability();
        });
        metadataVisible = true;
      }
      return {
        mode,
        archiveId: staged.manifest.archiveId,
        restoredBlobCount,
        reusedBlobCount,
        metadata,
      };
    } catch (error) {
      // Do not leave newly installed unreferenced bytes after a metadata import
      // rejection. Existing deduplicated content is never touched.
      if (!metadataVisible) {
        for (const blob of created) {
          if (removeCreatedBlobMetadataIfUnreferenced(db, blob.sha256)) {
            await unlink(blob.path).catch(() => undefined);
          }
        }
      }
      const holds = createMainConnectionContentHolds({ db, now });
      for (const id of restoredHoldIds) holds.release(id);
      throw error;
    } finally {
      await rm(workRoot, { recursive: true, force: true });
    }
  };

  const reconcileStaging = async () => {
    await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
    const rootStat = await lstat(stagingRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new Error("Backup restore staging root must be a private directory.");
    }
    let removed = 0;
    let removedSymlinks = 0;
    for (const entry of await readdir(stagingRoot, { withFileTypes: true })) {
      if (!/^restore-[a-f0-9]{24}$/.test(entry.name)) continue;
      const target = join(stagingRoot, entry.name);
      const metadata = await lstat(target);
      if (metadata.isSymbolicLink()) {
        await unlink(target);
        removedSymlinks += 1;
      } else if (metadata.isDirectory()) {
        await rm(target, { recursive: true, force: true });
        removed += 1;
      }
    }
    return { removed, removedSymlinks };
  };

  return { exportArchive, restoreArchive, reconcileStaging };
}

function removeCreatedBlobMetadataIfUnreferenced(db: ExternalDataDatabase, sha256: string) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const referenced = db
      .prepare(
        `SELECT 1
         WHERE EXISTS (
           SELECT 1 FROM source_revision_resources WHERE blob_sha256 = ?
         ) OR EXISTS (
           SELECT 1 FROM source_image_edits WHERE edit_document_blob_sha256 = ?
         ) OR EXISTS (
           SELECT 1 FROM source_derived_resources WHERE blob_sha256 = ?
         ) OR EXISTS (
           SELECT 1 FROM context_package_resources WHERE blob_sha256 = ?
         ) OR EXISTS (
           SELECT 1 FROM content_holds WHERE blob_sha256 = ?
         ) OR EXISTS (
           SELECT 1 FROM file_import_parts WHERE blob_sha256 = ?
         ) OR EXISTS (
           SELECT 1 FROM workflow_script_assets WHERE blob_digest = ?
         ) OR EXISTS (
           SELECT 1 FROM workflow_script_log_chunks WHERE blob_digest = ?
         ) OR EXISTS (
           SELECT 1 FROM workflow_primitive_artifacts WHERE json_extract(record_json, '$.blobDigest') = ?
         ) OR EXISTS (
           SELECT 1 FROM objects
           WHERE content_json LIKE ? OR metadata_json LIKE ?
         ) OR (
           SELECT COUNT(*) FROM content_replicas WHERE blob_sha256 = ?
         ) > 1`,
      )
      .get(
        sha256,
        sha256,
        sha256,
        sha256,
        sha256,
        sha256,
        sha256,
        sha256,
        sha256,
        `%${sha256}%`,
        `%${sha256}%`,
        sha256,
      );
    if (referenced) {
      db.exec("COMMIT");
      return false;
    }
    db.prepare("DELETE FROM content_replicas WHERE blob_sha256 = ?").run(sha256);
    db.prepare("DELETE FROM content_blobs WHERE sha256 = ?").run(sha256);
    const deleted = Number(
      (db.prepare("SELECT changes() AS count").get() as { count?: unknown } | undefined)?.count ??
        0,
    );
    db.exec("COMMIT");
    return deleted === 1;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function restoreReplicaInventory({
  db,
  manifest,
  locationId,
  timestamp,
}: {
  db: ExternalDataDatabase;
  manifest: ContentBearingBackupManifest;
  locationId: string;
  timestamp: string;
}) {
  const statement = db.prepare(
    `INSERT INTO content_replicas (
       blob_sha256, location_kind, location_id, state,
       last_verified_at, last_accessed_at, evictable, error
     ) VALUES (?, 'main', ?, 'ready', ?, ?, ?, NULL)
     ON CONFLICT(blob_sha256, location_kind, location_id) DO UPDATE SET
       state = 'ready',
       last_verified_at = excluded.last_verified_at,
       last_accessed_at = excluded.last_accessed_at,
       evictable = excluded.evictable,
       error = NULL`,
  );
  for (const blob of manifest.blobs) {
    statement.run(
      blob.sha256,
      locationId,
      timestamp,
      timestamp,
      blob.storageClass === "cache" ? 1 : 0,
    );
  }
}

function restoreOmittedCacheRequirements(
  db: ExternalDataDatabase,
  manifest: ContentBearingBackupManifest,
  timestamp: string,
) {
  const insert = db.prepare(
    `INSERT INTO source_derivations (
       id, source_revision_id, processor, processor_version,
       configuration_hash, input_manifest_hash, state, durability,
       started_at, finished_at, error_code, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'queued', 'cache', NULL, NULL, NULL, ?, ?)`,
  );
  for (const requirement of manifest.omittedCacheDerivatives) {
    const existing = db
      .prepare("SELECT * FROM source_derivations WHERE id = ?")
      .get(requirement.derivationId) as Record<string, unknown> | undefined;
    if (existing) {
      if (
        existing.source_revision_id !== requirement.sourceRevisionId ||
        existing.processor !== requirement.processor ||
        existing.processor_version !== requirement.processorVersion ||
        existing.configuration_hash !== requirement.configurationHash ||
        existing.input_manifest_hash !== requirement.inputManifestHash ||
        existing.durability !== "cache"
      ) {
        throw new Error(`Backup cache derivation identity collision: ${requirement.derivationId}.`);
      }
      continue;
    }
    insert.run(
      requirement.derivationId,
      requirement.sourceRevisionId,
      requirement.processor,
      requirement.processorVersion,
      requirement.configurationHash,
      requirement.inputManifestHash,
      timestamp,
      timestamp,
    );
  }
}

function reconcileRestoredSourceAvailability(
  db: ExternalDataDatabase,
  bundle: AgentCanvasBackupBundle,
) {
  const resources = db.prepare(
    `SELECT resource.blob_sha256, resource.role, resource.availability
     FROM source_items item
     JOIN source_revision_resources resource
       ON resource.source_revision_id = item.current_revision_id
     WHERE item.id = ?
     ORDER BY resource.ordinal`,
  );
  const update = db.prepare(
    "UPDATE source_items SET state = ? WHERE id = ? AND state != 'deleted'",
  );
  for (const source of bundle.tables.source_items ?? []) {
    const sourceItemId = String(source.id);
    const rows = resources.all(sourceItemId) as Array<{
      blob_sha256: unknown;
      role: unknown;
      availability: unknown;
    }>;
    if (!rows.length) {
      if (source.current_revision_id !== null) update.run("missing", sourceItemId);
      continue;
    }
    const managed = rows.filter((row) => row.availability === "managed");
    const managedPrimary = managed.some((row) => row.role === "primary");
    const managedReady =
      managedPrimary &&
      managed.every(
        (row) =>
          typeof row.blob_sha256 === "string" &&
          Boolean(
            db
              .prepare(
                "SELECT 1 FROM content_replicas WHERE blob_sha256 = ? AND state = 'ready' LIMIT 1",
              )
              .get(row.blob_sha256),
          ),
      );
    update.run(managedReady ? "ready_on_main" : "missing", sourceItemId);
  }
}

function requiredBlobsFromBundle(
  bundle: AgentCanvasBackupBundle,
  portableHolds: ContentBearingBackupManifest["portableHolds"] = [],
): RequiredBlob[] {
  const primary = bundle.tables.source_revision_resources ?? [];
  const derivations = new Map(
    (bundle.tables.source_derivations ?? []).map((row) => [String(row.id), row]),
  );
  const revisionSensitivity = new Map(
    (bundle.tables.source_revisions ?? []).map((row) => [
      String(row.id),
      sensitivityClass(row.sensitivity),
    ]),
  );
  const blobs = new Map(
    (bundle.tables.content_blobs ?? []).map((row) => [String(row.sha256), row]),
  );
  const raw: Array<RequiredBlob & { reason: RequiredBlob["requiredBy"][number] }> = [];
  const primitiveReferences = [
    ...(bundle.tables.workflow_script_log_chunks ?? []).map((row) => ({
      sha256: String(row.blob_digest),
      kind: "workflow_script_log" as const,
      id: `${row.execution_id}:${row.stream}:${row.ordinal}`,
    })),
    ...(bundle.tables.workflow_script_assets ?? []).map((row) => ({
      sha256: String(row.blob_digest),
      kind: "workflow_script" as const,
      id: `${row.id}:${row.digest}`,
    })),
    ...(bundle.tables.workflow_primitive_artifacts ?? []).map((row) => {
      const record = JSON.parse(String(row.record_json)) as { blobDigest: string };
      return {
        sha256: record.blobDigest,
        kind: "workflow_artifact" as const,
        id: `${row.run_id}:${row.name}:${row.revision}`,
      };
    }),
  ];
  for (const reference of primitiveReferences) {
    const blob = blobs.get(reference.sha256);
    if (!blob) throw new Error(`Portable metadata has no workflow blob ${reference.sha256}.`);
    raw.push({
      sha256: reference.sha256,
      sizeBytes: numberField(blob.size_bytes, "workflow blob size"),
      storageClass: storageClass(blob.storage_class),
      mediaType: String(blob.media_type ?? "application/octet-stream"),
      sensitivity: "restricted",
      owningReferences: [{ kind: reference.kind, id: reference.id }],
      requiredBy: ["editable_document"],
      reason: "editable_document",
      referenceCount: 1,
    });
  }
  for (const resource of primary) {
    const sha256 = resource.blob_sha256;
    if (typeof sha256 !== "string" || resource.availability !== "managed") continue;
    const blob = blobs.get(sha256);
    if (!blob) throw new Error(`Portable metadata has no content blob record for ${sha256}.`);
    raw.push({
      sha256,
      sizeBytes: numberField(blob.size_bytes, "content blob size"),
      storageClass: storageClass(blob.storage_class),
      mediaType: String(blob.media_type ?? "application/octet-stream"),
      sensitivity: revisionSensitivity.get(String(resource.source_revision_id)) ?? "restricted",
      owningReferences: [{ kind: "source_revision_resource", id: String(resource.id) }],
      requiredBy: ["primary_resource"],
      reason: "primary_resource",
      referenceCount: 1,
    });
  }
  for (const edit of bundle.tables.source_image_edits ?? []) {
    const sha256 = edit.edit_document_blob_sha256;
    if (typeof sha256 !== "string") throw new Error("Saved image edit has no document blob hash.");
    const blob = blobs.get(sha256);
    if (!blob) throw new Error(`Portable metadata has no image edit document blob ${sha256}.`);
    raw.push({
      sha256,
      sizeBytes: numberField(blob.size_bytes, "image edit document size"),
      storageClass: storageClass(blob.storage_class),
      mediaType: String(blob.media_type ?? "application/octet-stream"),
      sensitivity: revisionSensitivity.get(String(edit.source_revision_id)) ?? "restricted",
      owningReferences: [{ kind: "image_edit_document", id: String(edit.source_revision_id) }],
      requiredBy: ["editable_document"],
      reason: "editable_document",
      referenceCount: 1,
    });
  }
  for (const resource of bundle.tables.source_derived_resources ?? []) {
    const derivation = derivations.get(String(resource.source_derivation_id));
    if (!derivation) throw new Error("Derived resource has no derivation metadata.");
    const requiredBy =
      derivation.durability === "durable" ? "durable_derivative" : "cache_derivative";
    const sha256 = resource.blob_sha256;
    if (typeof sha256 !== "string") throw new Error("Durable derivative has no blob hash.");
    const blob = blobs.get(sha256);
    if (!blob) throw new Error(`Portable metadata has no content blob record for ${sha256}.`);
    raw.push({
      sha256,
      sizeBytes: numberField(blob.size_bytes, "content blob size"),
      storageClass: storageClass(blob.storage_class),
      mediaType: String(blob.media_type ?? "application/octet-stream"),
      sensitivity: revisionSensitivity.get(String(derivation.source_revision_id)) ?? "restricted",
      owningReferences: [{ kind: "source_derived_resource", id: String(resource.id) }],
      requiredBy: [requiredBy],
      reason: requiredBy,
      referenceCount: 1,
    });
  }
  for (const resource of bundle.tables.context_package_resources ?? []) {
    const sha256 = resource.blob_sha256;
    if (typeof sha256 !== "string") continue;
    const blob = blobs.get(sha256);
    if (!blob) throw new Error(`Portable metadata has no content blob record for ${sha256}.`);
    raw.push({
      sha256,
      sizeBytes: numberField(blob.size_bytes, "content blob size"),
      storageClass: storageClass(blob.storage_class),
      mediaType: String(blob.media_type ?? "application/octet-stream"),
      sensitivity: sensitivityClass(resource.sensitivity),
      owningReferences: [{ kind: "context_package_resource", id: String(resource.id) }],
      requiredBy: ["context_resource"],
      reason: "context_resource",
      referenceCount: 1,
    });
  }
  for (const hold of portableHolds) {
    const blob = blobs.get(hold.blobSha256);
    if (!blob) throw new Error(`Portable hold has no content blob record for ${hold.blobSha256}.`);
    raw.push({
      sha256: hold.blobSha256,
      sizeBytes: numberField(blob.size_bytes, "content blob size"),
      storageClass: storageClass(blob.storage_class),
      mediaType: String(blob.media_type ?? "application/octet-stream"),
      sensitivity: "restricted",
      owningReferences: [
        {
          kind: "content_hold",
          id: `${hold.holderKind}:${hold.holderId}:${hold.reason}`,
        },
      ],
      requiredBy: ["portable_hold"],
      reason: "portable_hold",
      referenceCount: 1,
    });
  }
  for (const row of bundle.tables.objects ?? []) {
    const serialized = `${String(row.content_json ?? "")}\n${String(row.metadata_json ?? "")}`;
    for (const sha256 of serialized.match(/[a-f0-9]{64}/g) ?? []) {
      const blob = blobs.get(sha256);
      if (!blob) continue;
      raw.push({
        sha256,
        sizeBytes: numberField(blob.size_bytes, "content blob size"),
        storageClass: storageClass(blob.storage_class),
        mediaType: String(blob.media_type ?? "application/octet-stream"),
        sensitivity: "restricted",
        owningReferences: [{ kind: "graph_object", id: String(row.id) }],
        requiredBy: ["graph"],
        reason: "graph",
        referenceCount: 1,
      });
    }
  }
  return collapseRequired(raw);
}

function omitReconstructibleCacheMetadata(
  bundle: AgentCanvasBackupBundle,
): ContentBearingBackupManifest["omittedCacheDerivatives"] {
  const managedOriginals = new Map(
    (bundle.tables.source_revision_resources ?? [])
      .filter(
        (row) =>
          row.role === "primary" &&
          row.availability === "managed" &&
          typeof row.blob_sha256 === "string",
      )
      .map((row) => [String(row.source_revision_id), String(row.blob_sha256)]),
  );
  const omitted = (bundle.tables.source_derivations ?? [])
    .filter(
      (row) => row.durability === "cache" && managedOriginals.has(String(row.source_revision_id)),
    )
    .map((row) => ({
      derivationId: String(row.id),
      sourceRevisionId: String(row.source_revision_id),
      processor: String(row.processor),
      processorVersion: String(row.processor_version),
      configurationHash: String(row.configuration_hash),
      inputManifestHash: String(row.input_manifest_hash),
      originalBlobSha256: managedOriginals.get(String(row.source_revision_id))!,
    }))
    .sort((left, right) => left.derivationId.localeCompare(right.derivationId));
  const cacheIds = new Set(omitted.map((requirement) => requirement.derivationId));
  bundle.tables.source_derivations = (bundle.tables.source_derivations ?? []).filter(
    (row) => !cacheIds.has(String(row.id)),
  );
  bundle.tables.source_derived_resources = (bundle.tables.source_derived_resources ?? []).filter(
    (row) => !cacheIds.has(String(row.source_derivation_id)),
  );
  return omitted;
}

function collapseRequired(
  raw: Array<RequiredBlob & { reason?: RequiredBlob["requiredBy"][number] }>,
) {
  const result = new Map<string, RequiredBlob>();
  for (const entry of raw) {
    assertSha(entry.sha256);
    const existing = result.get(entry.sha256);
    const requiredBy = entry.reason ?? entry.requiredBy[0]!;
    if (existing) {
      if (existing.sizeBytes !== entry.sizeBytes)
        throw new Error(`Inconsistent blob size for ${entry.sha256}.`);
      if (!existing.requiredBy.includes(requiredBy)) existing.requiredBy.push(requiredBy);
      existing.sensitivity = moreSensitive(existing.sensitivity, entry.sensitivity);
      for (const owner of entry.owningReferences) {
        if (
          !existing.owningReferences.some(
            (candidate) => candidate.kind === owner.kind && candidate.id === owner.id,
          )
        ) {
          existing.owningReferences.push(owner);
        }
      }
      existing.referenceCount += entry.referenceCount ?? 1;
      continue;
    }
    result.set(entry.sha256, {
      ...entry,
      requiredBy: [requiredBy],
      referenceCount: entry.referenceCount ?? 1,
    });
  }
  for (const blob of result.values()) {
    blob.requiredBy.sort();
    blob.owningReferences.sort((left, right) =>
      `${left.kind}\0${left.id}`.localeCompare(`${right.kind}\0${right.id}`),
    );
  }
  return [...result.values()].sort((left, right) => left.sha256.localeCompare(right.sha256));
}

function makeManifest({
  archiveId,
  required,
  metadata,
  portableHolds,
  omittedCacheDerivatives,
  createdAt,
}: {
  archiveId: string;
  required: RequiredBlob[];
  metadata: AgentCanvasBackupBundle;
  portableHolds: ContentBearingBackupManifest["portableHolds"];
  omittedCacheDerivatives: ContentBearingBackupManifest["omittedCacheDerivatives"];
  createdAt: string;
}): ContentBearingBackupManifest {
  const physicalBytes = required.reduce((total, blob) => total + blob.sizeBytes, 0);
  const logicalBytes = required.reduce(
    (total, blob) => total + blob.sizeBytes * blob.referenceCount,
    0,
  );
  return {
    format: "agent-canvas-content-backup",
    version: 1,
    archiveId,
    createdAt,
    policyVersion: metadata.policy.version,
    complete: true,
    metadataSha256: createHash("sha256").update(JSON.stringify(metadata)).digest("hex"),
    blobs: required.map(
      ({ sha256, sizeBytes, storageClass, sensitivity, owningReferences, requiredBy }) => ({
        sha256,
        sizeBytes,
        storageClass,
        sensitivity,
        owningReferences,
        requiredBy,
      }),
    ),
    omittedCacheDerivatives,
    logicalBytes,
    physicalBytes,
    dedupSavingsBytes: logicalBytes - physicalBytes,
    portableHolds,
    exclusions: [
      "credentials",
      "host trust",
      "raw source origin locators",
      "staging and transient leases",
      "cache replicas and materializations",
    ],
  };
}

function portableHoldsFromDatabase(
  db: ExternalDataDatabase,
): ContentBearingBackupManifest["portableHolds"] {
  const rows = db
    .prepare(
      `SELECT blob_sha256, holder_kind, holder_id, reason, created_at
       FROM content_holds
       WHERE durability = 'durable'
         AND holder_kind IN ('user', 'agent_run')
       ORDER BY blob_sha256, holder_kind, holder_id, reason`,
    )
    .all() as Array<{
    blob_sha256: unknown;
    holder_kind: unknown;
    holder_id: unknown;
    reason: unknown;
    created_at: unknown;
  }>;
  return rows.map((row) => ({
    blobSha256: checkedSha(String(row.blob_sha256)),
    holderKind: portableHoldKind(row.holder_kind),
    holderId: boundedPortableString(row.holder_id, "portable hold holder", 300),
    reason: boundedPortableString(row.reason, "portable hold reason", 500),
    createdAt: String(row.created_at),
  }));
}

async function writeEncryptedArchive({
  archivePath,
  passphrase,
  manifest,
  metadata,
  blobs,
  contentStore,
}: {
  archivePath: string;
  passphrase: string;
  manifest: ContentBearingBackupManifest;
  metadata: AgentCanvasBackupBundle;
  blobs: RequiredBlob[];
  contentStore: ReturnType<typeof createContentStore>;
}) {
  await mkdir(dirname(archivePath), { recursive: true, mode: 0o700 });
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const header: ArchiveHeader = {
    format: "agent-canvas-content-backup-envelope",
    version: 1,
    cipher: "aes-256-gcm",
    kdf: { name: "scrypt", N: 16_384, r: 8, p: 1, salt: salt.toString("base64") },
    iv: iv.toString("base64"),
  };
  const headerBytes = Buffer.from(JSON.stringify(header));
  if (headerBytes.byteLength > MAX_HEADER_BYTES)
    throw new Error("Encrypted archive header exceeds its bound.");
  const key = await keyFor(passphrase, header);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(headerBytes);
  const temporary = `${archivePath}.partial-${randomBytes(8).toString("hex")}`;
  await writeFile(temporary, Buffer.concat([MAGIC, uint32(headerBytes.byteLength), headerBytes]), {
    mode: 0o600,
    flag: "wx",
  });
  // AES-GCM preserves plaintext length and appends a fixed tag. Count the
  // exact serialized payload as it is emitted rather than relying only on a
  // blob-size estimate: many tiny entries can otherwise exceed the v1 cap
  // through path/header overhead alone.
  const archiveBytes: ArchiveByteCounter = {
    value: MAGIC.byteLength + 4 + headerBytes.byteLength + TAG_BYTES,
  };
  const source = new PassThrough();
  const writing = pipeline(
    source,
    cipher,
    createWriteStream(temporary, { flags: "a", mode: 0o600 }),
  );
  try {
    await writeEntry(source, "manifest.json", Buffer.from(JSON.stringify(manifest)), archiveBytes);
    await writeEntry(source, "metadata.json", Buffer.from(JSON.stringify(metadata)), archiveBytes);
    for (const blob of blobs) {
      await writeEntry(
        source,
        blobPath(blob.sha256),
        {
          stream: createReadStream(contentStore.blobPath(blob.sha256)),
          size: blob.sizeBytes,
        },
        archiveBytes,
      );
    }
    await writeEntry(source, "end.json", Buffer.from('{"end":true}'), archiveBytes);
    source.end();
    await writing;
    await writeFile(temporary, cipher.getAuthTag(), { flag: "a" });
    await chmod(temporary, 0o600);
    await publishNoOverwrite(temporary, archivePath);
  } catch (error) {
    source.destroy();
    await writing.catch(() => undefined);
    await rm(temporary, { force: true });
    throw error;
  }
}

async function decryptAndStage({
  archivePath,
  passphrase,
  workRoot,
}: {
  archivePath: string;
  passphrase: string;
  workRoot: string;
}): Promise<StagedArchive> {
  const archive = await stat(archivePath);
  if (
    !archive.isFile() ||
    archive.size > MAX_ARCHIVE_BYTES ||
    archive.size < MAGIC.byteLength + 4 + TAG_BYTES
  )
    throw new Error("Encrypted backup archive is invalid or exceeds its size bound.");
  const file = await open(archivePath, "r");
  let header: ArchiveHeader;
  let headerBytes: Buffer;
  let bodyStart: number;
  try {
    const prefix = await readExact(file, 0, MAGIC.byteLength + 4);
    if (!prefix.subarray(0, MAGIC.byteLength).equals(MAGIC))
      throw new Error("Unsupported content backup archive format.");
    const length = prefix.readUInt32BE(MAGIC.byteLength);
    if (!length || length > MAX_HEADER_BYTES)
      throw new Error("Invalid encrypted archive header length.");
    headerBytes = await readExact(file, MAGIC.byteLength + 4, length);
    header = parseHeader(headerBytes);
    bodyStart = MAGIC.byteLength + 4 + length;
  } finally {
    await file.close();
  }
  const tagFile = await open(archivePath, "r");
  let tag: Buffer;
  try {
    tag = await readExact(tagFile, archive.size - TAG_BYTES, TAG_BYTES);
  } finally {
    await tagFile.close();
  }
  const key = await keyFor(passphrase, header!);
  const decipher = createDecipheriv("aes-256-gcm", key, decodeBase64(header!.iv, 12, "iv"));
  decipher.setAAD(headerBytes!);
  decipher.setAuthTag(tag);
  const plainPath = join(workRoot, "payload.bin");
  try {
    await pipeline(
      createReadStream(archivePath, { start: bodyStart, end: archive.size - TAG_BYTES - 1 }),
      decipher,
      createWriteStream(plainPath, { mode: 0o600, flags: "wx" }),
    );
  } catch {
    throw new Error(
      "Backup authentication failed: wrong passphrase or modified/truncated archive.",
    );
  }
  return parsePlainArchive(plainPath, join(workRoot, "blobs"));
}

async function parsePlainArchive(plainPath: string, blobRoot: string): Promise<StagedArchive> {
  const file = await open(plainPath, "r");
  const total = (await file.stat()).size;
  let offset = 0;
  let manifest: ContentBearingBackupManifest | undefined;
  let bundle: AgentCanvasBackupBundle | undefined;
  const paths = new Set<string>();
  const blobPaths = new Map<string, string>();
  let ended = false;
  try {
    while (offset < total) {
      const line = await readLine(file, offset, MAX_ENTRY_HEADER_BYTES);
      offset = line.next;
      const entry = parseEntry(line.value);
      if (paths.has(entry.path)) throw new Error("Backup archive contains duplicate paths.");
      paths.add(entry.path);
      if (
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0 ||
        entry.size > MAX_ARCHIVE_BYTES ||
        offset + entry.size + 1 > total
      )
        throw new Error("Backup archive entry size is invalid.");
      if (entry.path === "end.json") {
        if (entry.size > 64 || ended) throw new Error("Backup archive terminator is invalid.");
        const end = await readExact(file, offset, entry.size);
        offset += entry.size;
        await requireSeparator(file, offset++);
        if (end.toString() !== '{"end":true}' || offset !== total)
          throw new Error("Backup archive terminator is invalid.");
        ended = true;
        break;
      }
      if (entry.path === "manifest.json") {
        if (manifest || entry.size > MAX_MANIFEST_BYTES)
          throw new Error("Backup archive manifest is invalid.");
        manifest = validateManifest(
          JSON.parse((await readExact(file, offset, entry.size)).toString("utf8")),
        );
        offset += entry.size;
        await requireSeparator(file, offset++);
        continue;
      }
      if (entry.path === "metadata.json") {
        if (!manifest || bundle || entry.size > MAX_METADATA_BYTES)
          throw new Error("Backup archive metadata ordering or size is invalid.");
        const bytes = await readExact(file, offset, entry.size);
        if (createHash("sha256").update(bytes).digest("hex") !== manifest.metadataSha256) {
          throw new Error("Backup metadata SHA-256 verification failed.");
        }
        bundle = validateMetadata(JSON.parse(bytes.toString("utf8")));
        offset += entry.size;
        await requireSeparator(file, offset++);
        continue;
      }
      if (!manifest || !bundle) throw new Error("Backup blobs must follow manifest and metadata.");
      const hash = hashFromBlobPath(entry.path);
      if (!hash || entry.sha256 !== hash) throw new Error("Backup archive blob path is invalid.");
      const expected = manifest.blobs[blobPaths.size];
      if (
        !expected ||
        expected.sha256 !== hash ||
        expected.sizeBytes !== entry.size ||
        blobPaths.has(hash)
      )
        throw new Error("Backup archive blob does not match its manifest.");
      const destination = join(blobRoot, hash);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await copyAndHash(file, offset, entry.size, destination, hash);
      offset += entry.size;
      await requireSeparator(file, offset++);
      blobPaths.set(hash, destination);
      if (blobPaths.size > MAX_BLOBS)
        throw new Error("Backup archive exceeds the blob-count limit.");
    }
  } finally {
    await file.close();
  }
  if (!ended || !manifest || !bundle || blobPaths.size !== manifest.blobs.length)
    throw new Error("Backup archive is incomplete.");
  return { manifest, bundle, blobPaths };
}

async function writeEntry(
  target: PassThrough,
  path: string,
  content: Buffer | { stream: NodeJS.ReadableStream; size: number },
  archiveBytes: ArchiveByteCounter,
) {
  const size = Buffer.isBuffer(content) ? content.byteLength : content.size;
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("Backup entry has an invalid size.");
  await writeChunk(
    target,
    Buffer.from(
      `${JSON.stringify({ path, size, sha256: path.startsWith("blobs/") ? basename(path) : undefined })}\n`,
    ),
    archiveBytes,
  );
  if (Buffer.isBuffer(content)) await writeChunk(target, content, archiveBytes);
  else {
    let written = 0;
    const hash = createHash("sha256");
    for await (const chunk of content.stream) {
      const bytes = Buffer.from(chunk);
      written += bytes.byteLength;
      if (written > size) throw new Error("Backup blob changed while being exported.");
      hash.update(bytes);
      await writeChunk(target, bytes, archiveBytes);
    }
    if (written !== size) throw new Error("Backup blob changed while being exported.");
    if (path.startsWith("blobs/") && hash.digest("hex") !== basename(path)) {
      throw new Error("Backup blob changed while being exported.");
    }
  }
  await writeChunk(target, Buffer.from("\n"), archiveBytes);
}
async function writeChunk(target: PassThrough, value: Buffer, archiveBytes: ArchiveByteCounter) {
  if (archiveBytes.value + value.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error(
      "Content backup exceeds the v1 2 GiB AES-GCM archive cap; use a future chunked backup format.",
    );
  }
  archiveBytes.value += value.byteLength;
  if (!target.write(value))
    await new Promise<void>((resolve, reject) => {
      target.once("drain", resolve);
      target.once("error", reject);
    });
}
function blobPath(sha256: string) {
  return `blobs/sha256/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`;
}
function uint32(value: number) {
  const output = Buffer.alloc(4);
  output.writeUInt32BE(value);
  return output;
}
async function publishNoOverwrite(source: string, target: string) {
  try {
    await link(source, target);
  } catch (error) {
    if (
      typeof error === "object" &&
      error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "EEXIST"
    )
      throw new Error("Backup destination already exists.", { cause: error });
    throw error;
  } finally {
    await unlink(source).catch(() => undefined);
  }
}
async function readExact(file: Awaited<ReturnType<typeof open>>, position: number, size: number) {
  const output = Buffer.alloc(size);
  for (let offset = 0; offset < size; ) {
    const { bytesRead } = await file.read(output, offset, size - offset, position + offset);
    if (!bytesRead) throw new Error("Backup archive is truncated.");
    offset += bytesRead;
  }
  return output;
}
async function readLine(file: Awaited<ReturnType<typeof open>>, position: number, maximum: number) {
  const bytes: number[] = [];
  for (let index = 0; index < maximum; index += 1) {
    const byte = await readExact(file, position + index, 1);
    if (byte[0] === 10)
      return { value: Buffer.from(bytes).toString("utf8"), next: position + index + 1 };
    bytes.push(byte[0]!);
  }
  throw new Error("Backup archive entry header exceeds its bound.");
}
async function requireSeparator(file: Awaited<ReturnType<typeof open>>, position: number) {
  if ((await readExact(file, position, 1))[0] !== 10)
    throw new Error("Backup archive entry is malformed.");
}
async function copyAndHash(
  file: Awaited<ReturnType<typeof open>>,
  position: number,
  size: number,
  destination: string,
  expected: string,
) {
  const output = await open(destination, "wx", 0o600);
  const hash = createHash("sha256");
  try {
    const buffer = Buffer.alloc(Math.min(64 * 1024, size));
    for (let written = 0; written < size; ) {
      const count = Math.min(buffer.byteLength, size - written);
      const { bytesRead } = await file.read(buffer, 0, count, position + written);
      if (!bytesRead) throw new Error("Backup archive is truncated.");
      hash.update(buffer.subarray(0, bytesRead));
      await output.write(buffer, 0, bytesRead, written);
      written += bytesRead;
    }
  } finally {
    await output.close();
  }
  if (hash.digest("hex") !== expected) throw new Error("Backup blob SHA-256 verification failed.");
}
function parseEntry(value: string): { path: string; size: number; sha256?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("Backup archive entry header is invalid JSON.");
  }
  if (!parsed || typeof parsed !== "object")
    throw new Error("Backup archive entry header is invalid.");
  const entry = parsed as Record<string, unknown>;
  if (
    typeof entry.path !== "string" ||
    !entry.path ||
    entry.path.includes("\\") ||
    entry.path.startsWith("/") ||
    entry.path.split("/").includes("..") ||
    /[\0\r\n]/.test(entry.path) ||
    typeof entry.size !== "number"
  )
    throw new Error("Backup archive entry path is invalid.");
  return {
    path: entry.path,
    size: entry.size,
    sha256: typeof entry.sha256 === "string" ? entry.sha256 : undefined,
  };
}
function parseHeader(bytes: Buffer): ArchiveHeader {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Encrypted backup header is invalid.");
  }
  const header = parsed as Partial<ArchiveHeader>;
  if (
    header?.format !== "agent-canvas-content-backup-envelope" ||
    header.version !== 1 ||
    header.cipher !== "aes-256-gcm" ||
    header.kdf?.name !== "scrypt" ||
    header.kdf.N !== 16_384 ||
    header.kdf.r !== 8 ||
    header.kdf.p !== 1 ||
    typeof header.kdf.salt !== "string" ||
    typeof header.iv !== "string"
  )
    throw new Error("Encrypted backup header is unsupported.");
  decodeBase64(header.kdf.salt, 16, "salt");
  decodeBase64(header.iv, 12, "iv");
  return header as ArchiveHeader;
}
function validateManifest(value: unknown): ContentBearingBackupManifest {
  if (!value || typeof value !== "object") throw new Error("Backup manifest is invalid.");
  const manifest = value as ContentBearingBackupManifest;
  if (
    manifest.format !== "agent-canvas-content-backup" ||
    manifest.version !== 1 ||
    manifest.complete !== true ||
    !Array.isArray(manifest.blobs) ||
    manifest.blobs.length > MAX_BLOBS ||
    !Array.isArray(manifest.omittedCacheDerivatives) ||
    !Array.isArray(manifest.portableHolds) ||
    !Array.isArray(manifest.exclusions) ||
    !/^[a-f0-9]{64}$/.test(manifest.metadataSha256)
  )
    throw new Error("Backup manifest is unsupported.");
  const seen = new Set<string>();
  let previousSha256 = "";
  let physicalBytes = 0;
  for (const blob of manifest.blobs) {
    assertSha(blob.sha256);
    if (
      seen.has(blob.sha256) ||
      !Number.isSafeInteger(blob.sizeBytes) ||
      blob.sizeBytes < 0 ||
      (blob.storageClass !== "managed" && blob.storageClass !== "cache") ||
      !["public", "internal", "confidential", "restricted"].includes(blob.sensitivity) ||
      !Array.isArray(blob.owningReferences) ||
      !blob.owningReferences.length ||
      !Array.isArray(blob.requiredBy) ||
      !blob.requiredBy.length ||
      blob.sha256 <= previousSha256
    )
      throw new Error("Backup manifest blob is invalid.");
    const ownerKeys = new Set<string>();
    for (const owner of blob.owningReferences) {
      const key = `${owner.kind}\0${owner.id}`;
      if (
        ![
          "source_revision_resource",
          "image_edit_document",
          "source_derived_resource",
          "context_package_resource",
          "workflow_script",
          "workflow_artifact",
          "workflow_script_log",
          "content_hold",
          "graph_object",
        ].includes(owner.kind) ||
        ownerKeys.has(key)
      ) {
        throw new Error("Backup manifest blob owner is invalid.");
      }
      boundedPortableString(owner.id, "backup blob owner", 1_000);
      ownerKeys.add(key);
    }
    seen.add(blob.sha256);
    previousSha256 = blob.sha256;
    physicalBytes += blob.sizeBytes;
  }
  const omittedIds = new Set<string>();
  for (const requirement of manifest.omittedCacheDerivatives) {
    if (omittedIds.has(requirement.derivationId) || !seen.has(requirement.originalBlobSha256)) {
      throw new Error("Backup cache-derivative requirement is invalid.");
    }
    for (const [label, field] of [
      ["derivation id", requirement.derivationId],
      ["source revision id", requirement.sourceRevisionId],
      ["processor", requirement.processor],
      ["processor version", requirement.processorVersion],
      ["configuration hash", requirement.configurationHash],
      ["input manifest hash", requirement.inputManifestHash],
    ] as const) {
      boundedPortableString(field, `backup cache ${label}`, 1_000);
    }
    assertSha(requirement.originalBlobSha256);
    omittedIds.add(requirement.derivationId);
  }
  if (
    !Number.isSafeInteger(manifest.physicalBytes) ||
    !Number.isSafeInteger(manifest.logicalBytes) ||
    !Number.isSafeInteger(manifest.dedupSavingsBytes) ||
    manifest.physicalBytes !== physicalBytes ||
    manifest.logicalBytes < manifest.physicalBytes ||
    manifest.dedupSavingsBytes !== manifest.logicalBytes - manifest.physicalBytes
  ) {
    throw new Error("Backup manifest accounting is invalid.");
  }
  const holdKeys = new Set<string>();
  let previousHoldKey = "";
  for (const hold of manifest.portableHolds) {
    const key = [hold.blobSha256, hold.holderKind, hold.holderId, hold.reason].join("\0");
    if (
      !seen.has(hold.blobSha256) ||
      (hold.holderKind !== "user" && hold.holderKind !== "agent_run") ||
      holdKeys.has(key) ||
      key <= previousHoldKey ||
      !Number.isFinite(Date.parse(hold.createdAt))
    ) {
      throw new Error("Backup manifest portable hold is invalid.");
    }
    boundedPortableString(hold.holderId, "portable hold holder", 300);
    boundedPortableString(hold.reason, "portable hold reason", 500);
    holdKeys.add(key);
    previousHoldKey = key;
  }
  return manifest;
}
function validateMetadata(value: unknown): AgentCanvasBackupBundle {
  if (!value || typeof value !== "object") throw new Error("Backup metadata is invalid.");
  const bundle = value as AgentCanvasBackupBundle;
  assertPortableMetadata(bundle);
  return bundle;
}
function assertPortableMetadata(bundle: AgentCanvasBackupBundle) {
  if (
    bundle.format !== "agent-canvas-portable-backup" ||
    bundle.version !== 1 ||
    !bundle.tables ||
    !bundle.policy ||
    bundle.policy.id !== AGENT_CANVAS_BACKUP_POLICY.id ||
    !Array.isArray(bundle.tables.source_items) ||
    !Array.isArray(bundle.tables.source_revisions) ||
    !Array.isArray(bundle.tables.source_revision_resources) ||
    !Array.isArray(bundle.tables.content_blobs) ||
    !Array.isArray(bundle.tables.source_derivations) ||
    !Array.isArray(bundle.tables.source_derived_resources)
  )
    throw new Error("Portable metadata is incompatible with content backup.");
  if (Object.prototype.hasOwnProperty.call(bundle.tables, "source_origin_bindings")) {
    throw new Error("Portable metadata contains host-local source origins.");
  }
  if ((bundle.tables.data_connections ?? []).some((row) => row.credential_binding_ref !== null)) {
    throw new Error("Portable metadata contains a credential binding.");
  }
  const localConnectionIds = new Set(
    (bundle.tables.data_connections ?? [])
      .filter((row) => row.kind === "local-files")
      .map((row) => String(row.id)),
  );
  const localSourceIds = new Set(
    (bundle.tables.source_items ?? [])
      .filter((row) => localConnectionIds.has(String(row.connection_id)))
      .map((row) => String(row.id)),
  );
  if (
    (bundle.tables.data_connections ?? []).some(
      (row) =>
        localConnectionIds.has(String(row.id)) &&
        containsRawOriginLocator(row.non_secret_config_json),
    ) ||
    (bundle.tables.source_items ?? []).some(
      (row) =>
        localSourceIds.has(String(row.id)) &&
        (containsRawOriginLocator(row.external_id) || containsRawOriginLocator(row.external_url)),
    ) ||
    (bundle.tables.source_revisions ?? []).some(
      (row) =>
        localSourceIds.has(String(row.source_item_id)) &&
        containsRawOriginLocator(row.metadata_json),
    )
  ) {
    throw new Error("Portable metadata contains a raw source origin locator.");
  }
}

function containsRawOriginLocator(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return (
    value.includes("file://") ||
    /(?:^|["'\s:])\/(?:Users|home|var|tmp|Volumes|private|mnt|opt|srv)\//.test(value) ||
    /(?:^|["'\s:])[A-Za-z]:[\\/]/.test(value) ||
    value.includes("\\\\")
  );
}
function assertManifestClosure(manifest: ContentBearingBackupManifest, required: RequiredBlob[]) {
  const expected = new Map(required.map((blob) => [blob.sha256, blob]));
  if (manifest.blobs.length !== expected.size)
    throw new Error("Backup manifest does not contain the required blob closure.");
  for (const blob of manifest.blobs) {
    const requiredBlob = expected.get(blob.sha256);
    if (
      !requiredBlob ||
      requiredBlob.sizeBytes !== blob.sizeBytes ||
      requiredBlob.storageClass !== blob.storageClass ||
      requiredBlob.sensitivity !== blob.sensitivity ||
      JSON.stringify(requiredBlob.owningReferences) !== JSON.stringify(blob.owningReferences) ||
      [...requiredBlob.requiredBy].sort().join(",") !== [...blob.requiredBy].sort().join(",")
    )
      throw new Error("Backup manifest does not match portable metadata.");
  }
  const physicalBytes = required.reduce((total, blob) => total + blob.sizeBytes, 0);
  const logicalBytes = required.reduce(
    (total, blob) => total + blob.sizeBytes * blob.referenceCount,
    0,
  );
  if (
    manifest.physicalBytes !== physicalBytes ||
    manifest.logicalBytes !== logicalBytes ||
    manifest.dedupSavingsBytes !== logicalBytes - physicalBytes
  ) {
    throw new Error("Backup manifest accounting does not match portable metadata.");
  }
}
function hashFromBlobPath(path: string) {
  const match = path.match(/^blobs\/sha256\/([a-f0-9]{2})\/([a-f0-9]{2})\/([a-f0-9]{64})$/);
  return match && match[1] === match[3].slice(0, 2) && match[2] === match[3].slice(2, 4)
    ? match[3]
    : undefined;
}
function storageClass(value: unknown): "managed" | "cache" {
  if (value !== "managed" && value !== "cache")
    throw new Error("Invalid content blob storage class.");
  return value;
}
function sensitivityClass(
  value: unknown,
): ContentBearingBackupManifest["blobs"][number]["sensitivity"] {
  if (
    value !== "public" &&
    value !== "internal" &&
    value !== "confidential" &&
    value !== "restricted"
  ) {
    throw new Error("Invalid content reference sensitivity.");
  }
  return value;
}
function moreSensitive(
  left: ContentBearingBackupManifest["blobs"][number]["sensitivity"],
  right: ContentBearingBackupManifest["blobs"][number]["sensitivity"],
) {
  const order = ["public", "internal", "confidential", "restricted"] as const;
  return order.indexOf(left) >= order.indexOf(right) ? left : right;
}
function numberField(value: unknown, label: string) {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error(`Invalid ${label}.`);
  return Number(value);
}
function assertSha(value: string) {
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error("Invalid content blob SHA-256.");
}
function checkedSha(value: string) {
  assertSha(value);
  return value;
}
function portableHoldKind(value: unknown): "user" | "agent_run" {
  if (value !== "user" && value !== "agent_run")
    throw new Error("Invalid portable content hold kind.");
  return value;
}
function boundedPortableString(value: unknown, label: string, maximum: number) {
  const text = String(value ?? "").trim();
  if (!text || text.length > maximum || /[\0\r\n]/.test(text)) throw new Error(`Invalid ${label}.`);
  return text;
}
function validatePassphrase(passphrase: string) {
  if (typeof passphrase !== "string" || passphrase.length < 12)
    throw new Error("Content backup passphrase must contain at least 12 characters.");
}
function decodeBase64(value: string, length: number, label: string) {
  const decoded = Buffer.from(value, "base64");
  if (decoded.byteLength !== length || decoded.toString("base64") !== value)
    throw new Error(`Encrypted backup ${label} is invalid.`);
  return decoded;
}
async function keyFor(passphrase: string, header: ArchiveHeader) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(
      passphrase,
      decodeBase64(header.kdf.salt, 16, "salt"),
      32,
      {
        N: header.kdf.N,
        r: header.kdf.r,
        p: header.kdf.p,
        maxmem: 64 * 1024 * 1024,
      },
      (error, derivedKey) => {
        if (error) reject(error);
        else resolve(Buffer.from(derivedKey));
      },
    );
  });
}
