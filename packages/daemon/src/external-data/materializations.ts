import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type {
  ContextPackagePreflightResponse,
  ContextPackageResourceRecord,
  MaterializationRecord,
  MaterializeContextPackageRequest,
} from "@agent-canvas/shared";
import type { ReturnTypeOfContentStore } from "./types";
import type { ExternalDataDatabase } from "./database";
import type { DbClient } from "../db/worker/db-client";
import { contextPackageResourceFromRow, materializationFromRow } from "./records";
import type {
  ExternalDataAuditInput,
  ExternalDataAuditRecorder,
  ExternalDataAuditRow,
} from "./audit";
import { createContentHolds } from "./lifecycle/holds";

type MaterializationOptions = {
  db: ExternalDataDatabase;
  /** Content-hold lifecycle writes go through the worker. */
  client: DbClient;
  /** Lets a hold's audit row travel inside the hold's own transaction. */
  buildAuditRow?: (input: ExternalDataAuditInput) => ExternalDataAuditRow;

  contentStore: ReturnTypeOfContentStore;
  rootDir: string;
  hostId: string;
  now: () => string;
  recordAudit?: ExternalDataAuditRecorder;
};

export function createContextMaterializations(options: MaterializationOptions) {
  const contentHolds = createContentHolds({
    db: options.db,
    client: options.client,
    now: options.now,
    recordAudit: options.recordAudit,
    buildAuditRow: options.buildAuditRow,
  });
  const listResources = (contextPackageId: string) =>
    options.db
      .prepare(
        "SELECT * FROM context_package_resources WHERE context_package_id = ? ORDER BY id ASC",
      )
      .all(contextPackageId)
      .map((row) => contextPackageResourceFromRow(row as Record<string, unknown>));

  const preflight = async (
    contextPackageId: string,
    hostId = options.hostId,
  ): Promise<ContextPackagePreflightResponse> => {
    return preflightResources(contextPackageId, listResources(contextPackageId), hostId);
  };

  const preflightResources = async (
    contextPackageId: string,
    resources: ReturnType<typeof listResources>,
    hostId = options.hostId,
  ): Promise<ContextPackagePreflightResponse> => {
    const resolved = await Promise.all(
      resources.map(async (resource) => {
        if (resource.delivery === "source_only" || resource.delivery === "inline") {
          return { ...resource, available: true };
        }
        if (!resource.blobSha256) {
          return { ...resource, available: false, reason: "Resource has no content blob." };
        }
        const available =
          hostId === options.hostId
            ? await options.contentStore.verify(resource.blobSha256)
            : Boolean(
                options.db
                  .prepare(
                    `
                    SELECT 1 FROM content_replicas
                    WHERE blob_sha256 = ? AND location_kind = 'host'
                      AND location_id = ? AND state = 'ready'
                  `,
                  )
                  .get(resource.blobSha256, hostId),
              );
        return {
          ...resource,
          available,
          reason: available ? undefined : `Blob is not ready on host ${hostId}.`,
        };
      }),
    );
    return {
      contextPackageId,
      hostId,
      ready: resolved.every((resource) => !resource.required || resource.available),
      resources: resolved,
    };
  };

  const materialize = async (
    contextPackageId: string,
    request: MaterializeContextPackageRequest = {},
    providedResources?: ReturnType<typeof listResources>,
  ): Promise<MaterializationRecord> => {
    const hostId = request.hostId ?? options.hostId;
    if (hostId !== options.hostId) {
      throw new Error(`Materialization must execute on its target host: ${hostId}`);
    }
    if (
      !providedResources &&
      !options.db.prepare("SELECT 1 FROM context_packages WHERE id = ?").get(contextPackageId)
    ) {
      throw new Error(`Unknown context package: ${contextPackageId}`);
    }
    const timestamp = options.now();
    const id = randomUUID();
    const finalRoot = join(options.rootDir, safeSegment(contextPackageId), id);
    const temporaryRoot = `${finalRoot}.tmp`;
    const leaseSeconds = Math.min(Math.max(request.leaseSeconds ?? 86_400, 60), 7 * 86_400);
    const leaseExpiresAt = new Date(Date.parse(timestamp) + leaseSeconds * 1_000).toISOString();
    const manifestEntries: Array<Record<string, unknown>> = [];
    const holdIds: string[] = [];
    const resources = providedResources ?? listResources(contextPackageId);

    options.db
      .prepare(
        `
        INSERT INTO materializations (
          id, context_package_id, host_id, session_id, state, root_path,
          manifest_hash, lease_expires_at, created_at, updated_at, cleaned_at, error
        ) VALUES (?, ?, ?, ?, 'creating', ?, 'pending', ?, ?, ?, NULL, NULL)
      `,
      )
      .run(
        id,
        contextPackageId,
        hostId,
        request.sessionId ?? null,
        finalRoot,
        leaseExpiresAt,
        timestamp,
        timestamp,
      );
    try {
      for (const resource of uniqueManagedResources(resources)) {
        const hold = await contentHolds.acquire({
          blobSha256: resource.blobSha256,
          holderKind: "materialization",
          holderId: id,
          reason: "materialized context lease",
          durability: "lease",
          expiresAt: leaseExpiresAt,
        });
        holdIds.push(hold.id);
      }
      const checked = await preflightResources(contextPackageId, resources, hostId);
      const requiredFailure = checked.resources.find(
        (resource) => resource.required && !resource.available,
      );
      if (requiredFailure) {
        throw new Error(
          `Required context resource is unavailable: ${requiredFailure.id} (${requiredFailure.reason})`,
        );
      }
      await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
      for (const resource of checked.resources) {
        if (!resource.available) continue;
        if (resource.delivery === "source_only" || resource.delivery === "inline") {
          manifestEntries.push({
            resourceId: resource.id,
            sourceItemId: resource.sourceItemId,
            sourceRevisionId: resource.sourceRevisionId,
            role: resource.role,
            delivery: resource.delivery,
            availability: "source_handle_only",
            trustLevel: resource.trustLevel,
            sensitivity: resource.sensitivity,
          });
          continue;
        }
        if (resource.delivery !== "materialized_file") continue;
        if (!resource.blobSha256) continue;
        const item = resource.sourceItemId
          ? (options.db
              .prepare("SELECT title FROM source_items WHERE id = ?")
              .get(resource.sourceItemId) as { title?: unknown } | undefined)
          : undefined;
        const itemDir = join(
          temporaryRoot,
          "sources",
          safeSegment(String(item?.title ?? "artifact")),
        );
        await mkdir(itemDir, { recursive: true, mode: 0o700 });
        const target = uniqueTarget(
          itemDir,
          resource.pathHint ?? `${resource.role}-${resource.blobSha256.slice(0, 12)}`,
          resource.blobSha256,
        );
        await copyFile(options.contentStore.blobPath(resource.blobSha256), target);
        await chmod(target, 0o400);
        options.contentStore.touch(resource.blobSha256);
        manifestEntries.push({
          resourceId: resource.id,
          sourceItemId: resource.sourceItemId,
          sourceRevisionId: resource.sourceRevisionId,
          blobSha256: resource.blobSha256,
          role: resource.role,
          relativePath: target.slice(temporaryRoot.length + 1),
          trustLevel: resource.trustLevel,
          sensitivity: resource.sensitivity,
        });
      }

      const manifest = JSON.stringify(
        {
          version: 1,
          contextPackageId,
          hostId,
          createdAt: timestamp,
          resources: manifestEntries,
        },
        null,
        2,
      );
      const manifestHash = createHash("sha256").update(manifest).digest("hex");
      await writeFile(join(temporaryRoot, "manifest.json"), manifest, { mode: 0o400, flag: "wx" });
      await mkdir(join(options.rootDir, safeSegment(contextPackageId)), {
        recursive: true,
        mode: 0o700,
      });
      await rename(temporaryRoot, finalRoot);

      options.db
        .prepare(
          `
          UPDATE materializations
          SET state = 'ready', manifest_hash = ?, updated_at = ?, error = NULL
          WHERE id = ?
        `,
        )
        .run(manifestHash, options.now(), id);
      const ready = get(id)!;
      options.recordAudit?.({
        action: "context.materialize",
        contextPackageId,
        materializationId: id,
        targetHostId: hostId,
        bytes: checked.resources.reduce(
          (sum, resource) =>
            sum +
            (resource.blobSha256
              ? (options.contentStore.get(resource.blobSha256)?.sizeBytes ?? 0)
              : 0),
          0,
        ),
        outcome: "succeeded",
        detail: { resourceCount: checked.resources.length, manifestHash },
      });
      return ready;
    } catch (error) {
      for (const holdId of holdIds) await contentHolds.release(holdId);
      await rm(temporaryRoot, { recursive: true, force: true });
      await rm(finalRoot, { recursive: true, force: true });
      options.db
        .prepare(
          "UPDATE materializations SET state = 'failed', updated_at = ?, error = ? WHERE id = ?",
        )
        .run(options.now(), error instanceof Error ? error.message : String(error), id);
      options.recordAudit?.({
        action: "context.materialize",
        contextPackageId,
        materializationId: id,
        targetHostId: hostId,
        outcome: "failed",
        detail: { error: error instanceof Error ? error.message : String(error) },
      });
      throw error;
    }
  };

  const get = (id: string): MaterializationRecord | undefined => {
    const row = options.db.prepare("SELECT * FROM materializations WHERE id = ?").get(id);
    return row ? materializationFromRow(row as Record<string, unknown>) : undefined;
  };

  const release = async (id: string): Promise<MaterializationRecord> => {
    const record = get(id);
    if (!record) throw new Error(`Unknown materialization: ${id}`);
    await rm(record.rootPath, { recursive: true, force: true });
    // Before the state flips to 'released': a materialization recorded as gone
    // while its holds are still pinning bytes reads as a leak to every reaper.
    await releaseMaterializationHolds(id);
    const timestamp = options.now();
    options.db
      .prepare(
        "UPDATE materializations SET state = 'released', updated_at = ?, cleaned_at = ? WHERE id = ?",
      )
      .run(timestamp, timestamp, id);
    const released = get(id)!;
    options.recordAudit?.({
      action: "context.materialization-release",
      contextPackageId: record.contextPackageId,
      materializationId: id,
      targetHostId: record.hostId,
      outcome: "succeeded",
      detail: { sessionId: record.sessionId, stateBefore: record.state },
    });
    return released;
  };

  const bindSession = (id: string, sessionId: string): MaterializationRecord => {
    const record = get(id);
    if (!record) throw new Error(`Unknown materialization: ${id}`);
    if (record.state !== "ready") {
      throw new Error(`Materialization is not ready: ${id}`);
    }
    if (record.sessionId && record.sessionId !== sessionId) {
      throw new Error(`Materialization is already bound to session ${record.sessionId}.`);
    }
    options.db
      .prepare("UPDATE materializations SET session_id = ?, updated_at = ? WHERE id = ?")
      .run(sessionId, options.now(), id);
    return get(id)!;
  };

  const cleanupExpired = async (timestamp = options.now()) => {
    const rows = options.db
      .prepare(
        `
        SELECT * FROM materializations
        WHERE state = 'ready' AND lease_expires_at <= ?
          AND (
            session_id IS NULL OR EXISTS (
              SELECT 1 FROM sessions
              WHERE sessions.id = materializations.session_id
                AND sessions.status IN ('finished', 'failed', 'stopped', 'archived')
            )
          )
      `,
      )
      .all(timestamp);
    for (const row of rows) {
      await release(String((row as Record<string, unknown>).id));
    }
    return rows.length;
  };

  const reconcileHolds = async () => {
    const rows = options.db
      .prepare(
        `SELECT id, root_path, lease_expires_at
         FROM materializations
         WHERE state = 'ready' AND lease_expires_at > ?`,
      )
      .all(options.now()) as Array<{
      id: unknown;
      root_path: unknown;
      lease_expires_at: unknown;
    }>;
    let acquired = 0;
    for (const row of rows) {
      const manifest = JSON.parse(
        await readFile(join(String(row.root_path), "manifest.json"), "utf8"),
      ) as { resources?: Array<{ blobSha256?: unknown }> };
      const hashes = [
        ...new Set(
          (manifest.resources ?? [])
            .map((resource) => resource.blobSha256)
            .filter(
              (sha256): sha256 is string =>
                typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256),
            ),
        ),
      ];
      for (const blobSha256 of hashes) {
        await contentHolds.acquire({
          blobSha256,
          holderKind: "materialization",
          holderId: String(row.id),
          reason: "materialized context lease",
          durability: "lease",
          expiresAt: String(row.lease_expires_at),
        });
        acquired += 1;
      }
    }
    return acquired;
  };

  const releaseMaterializationHolds = async (id: string) => {
    const rows = options.db
      .prepare(
        "SELECT id FROM content_holds WHERE holder_kind = 'materialization' AND holder_id = ?",
      )
      .all(id) as Array<{ id: unknown }>;
    for (const row of rows) await contentHolds.release(String(row.id));
    return rows.length;
  };

  const materializeProvided = (
    contextPackageId: string,
    resources: ReturnType<typeof listResources>,
    request: MaterializeContextPackageRequest = {},
  ) => materialize(contextPackageId, request, resources);

  return {
    listResources,
    preflight,
    preflightResources,
    materialize,
    materializeProvided,
    get,
    release,
    bindSession,
    cleanupExpired,
    reconcileHolds,
  };
}

function uniqueManagedResources(resources: ContextPackageResourceRecord[]) {
  const unique = new Map<string, { blobSha256: string; delivery: "materialized_file" }>();
  for (const resource of resources) {
    if (resource.delivery !== "materialized_file" || !resource.blobSha256) continue;
    unique.set(resource.blobSha256, {
      blobSha256: resource.blobSha256,
      delivery: "materialized_file",
    });
  }
  return [...unique.values()];
}

function safeSegment(value: string) {
  const safe = value
    .normalize("NFKC")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 80);
  return safe || "item";
}

function uniqueTarget(directory: string, hint: string, sha256: string) {
  const safeName = safeSegment(basename(hint));
  const extensionIndex = safeName.lastIndexOf(".");
  if (extensionIndex <= 0) return join(directory, `${safeName}-${sha256.slice(0, 8)}`);
  return join(
    directory,
    `${safeName.slice(0, extensionIndex)}-${sha256.slice(0, 8)}${safeName.slice(extensionIndex)}`,
  );
}
