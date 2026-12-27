import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type {
  HostRecord,
  MaterializationRecord,
  MaterializeContextPackageRequest,
  PrepareRemoteMaterializationRequest,
} from "@agent-canvas/shared";
import { policyForHost } from "../auth/trust";
import { hostDaemonAddress } from "../hosts/records";
import type {
  ExternalDataAuditInput,
  ExternalDataAuditRecorder,
  ExternalDataAuditRow,
} from "./audit";
import type { ExternalDataDatabase } from "./database";
import type { DbClient } from "../db/worker/db-client";
import { createContentHolds } from "./lifecycle/holds";
import type { createContextMaterializations } from "./materializations";
import type { ReturnTypeOfContentStore } from "./types";

type Materializations = ReturnType<typeof createContextMaterializations>;
type BlobPlanEntry = PrepareRemoteMaterializationRequest["blobPlan"][number];

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const REMOTE_MATERIALIZATION_TIMEOUT_MS = 5 * 60_000;
const TRANSFER_LEASE_SAFETY_MARGIN_MS = 60_000;

export function createContextDistribution({
  localHostId,
  db,
  client,
  buildAuditRow,
  now,
  contentStore,
  materializations,
  listHosts,
  assertHostWritable,
  fetchSignedJson,
  signedRequestHeaders,
  localSourceBaseUrl,
  transferStagingRoot,
  maxTransferBytes = 512 * 1024 * 1024,
  maxBatchTransferBytes = 2 * 1024 * 1024 * 1024,
  maxTransferAttempts = 3,
  transferGrantTtlMs = 5 * 60_000,
  recordAudit,
}: {
  localHostId: string;
  db: ExternalDataDatabase;
  /** Content-hold lifecycle writes go through the worker. */
  client: DbClient;
  /** Lets a hold's audit row travel inside the hold's own transaction. */
  buildAuditRow?: (input: ExternalDataAuditInput) => ExternalDataAuditRow;
  now: () => string;
  contentStore: ReturnTypeOfContentStore;
  materializations: Materializations;
  listHosts: () => HostRecord[];
  assertHostWritable: (host: HostRecord, action: string) => void;
  fetchSignedJson: <T>(
    host: HostRecord,
    url: string,
    timeoutMs?: number,
    init?: RequestInit,
  ) => Promise<T>;
  signedRequestHeaders: (targetUrl: string, init?: RequestInit) => Headers;
  localSourceBaseUrl: () => string;
  transferStagingRoot: string;
  maxTransferBytes?: number;
  maxBatchTransferBytes?: number;
  maxTransferAttempts?: number;
  transferGrantTtlMs?: number;
  recordAudit?: ExternalDataAuditRecorder;
}) {
  validatePositiveLimit(maxTransferBytes, "maximum transfer bytes");
  validatePositiveLimit(maxBatchTransferBytes, "maximum batch transfer bytes");
  validatePositiveLimit(maxTransferAttempts, "maximum transfer attempts");
  validatePositiveLimit(transferGrantTtlMs, "transfer grant TTL");
  const transferLeaseTtlMs = Math.max(
    transferGrantTtlMs,
    REMOTE_MATERIALIZATION_TIMEOUT_MS + TRANSFER_LEASE_SAFETY_MARGIN_MS,
  );
  const contentHolds = createContentHolds({
    db,
    client,
    now,
    recordAudit,
    buildAuditRow,
  });
  const hashLocks = new Map<string, Promise<void>>();
  const transferGrants = new Map<
    string,
    {
      contextPackageId: string;
      targetHostId: string;
      hashes: Set<string>;
      expiresAt: number;
    }
  >();

  const assertSourceHost = (sourceHostId: string, advertisedAddress: string) => {
    const host = listHosts().find((candidate) => candidate.id === sourceHostId);
    if (!host) throw new Error(`Unknown blob source host: ${sourceHostId}`);
    const expected = safeSourceBaseUrl(hostDaemonAddress(host));
    const advertised = safeSourceBaseUrl(advertisedAddress);
    if (expected.origin !== advertised.origin) {
      throw new Error("Blob source URL does not match the signed caller's registered daemon.");
    }
  };

  const assertBlobTransferAuthorized = ({
    targetHostId,
    contextPackageId,
    correlationId,
    blobSha256,
  }: {
    targetHostId: string;
    contextPackageId: string;
    correlationId: string;
    blobSha256: string;
  }) => {
    const grant = transferGrants.get(validateCorrelationId(correlationId));
    if (
      !grant ||
      grant.expiresAt <= Date.now() ||
      grant.targetHostId !== targetHostId ||
      grant.contextPackageId !== contextPackageId ||
      !grant.hashes.has(blobSha256)
    ) {
      if (grant?.expiresAt && grant.expiresAt <= Date.now()) transferGrants.delete(correlationId);
      throw new Error("Blob transfer is not authorized for this host, package, and hash.");
    }
  };

  const prepareRemote = async (
    contextPackageId: string,
    request: PrepareRemoteMaterializationRequest,
  ): Promise<MaterializationRecord> => {
    if (request.hostId && request.hostId !== localHostId) {
      throw new Error(`Remote materialization was sent to the wrong host: ${request.hostId}`);
    }
    const correlationId = validateCorrelationId(request.correlationId);
    const sourceBase = safeSourceBaseUrl(request.sourceBaseUrl);
    const plan = validateBlobPlan(request, maxTransferBytes, maxBatchTransferBytes);
    for (const resource of request.resources) {
      if (resource.delivery !== "materialized_file" || !resource.blobSha256) continue;
      const expected = plan.get(resource.blobSha256)!;
      await withHashLock(resource.blobSha256, async () => {
        if (await contentStore.verify(resource.blobSha256!)) return;
        if (contentStore.get(resource.blobSha256!)) {
          // A missing or corrupt worker cache must not poison reseeding. This
          // operation refuses managed or non-evictable canonical replicas.
          await contentStore.discardEvictableReplica(
            resource.blobSha256!,
            `fleet-reseed:${correlationId}`,
          );
        }
        await transferBlob({
          sourceBase,
          contextPackageId,
          correlationId,
          expected,
        });
      });
    }
    return materializations.materializeProvided(contextPackageId, request.resources, {
      hostId: localHostId,
      sessionId: request.sessionId,
      leaseSeconds: request.leaseSeconds,
    });
  };

  const transferBlob = async ({
    sourceBase,
    contextPackageId,
    correlationId,
    expected,
  }: {
    sourceBase: URL;
    contextPackageId: string;
    correlationId: string;
    expected: BlobPlanEntry;
  }) => {
    const partialPath = transferPartialPath(expected.sha256);
    await mkdir(dirname(partialPath), { recursive: true, mode: 0o700 });
    const partial = await openVerifiedPartialFile(partialPath);
    let lastError: unknown;
    try {
      for (let attempt = 1; attempt <= maxTransferAttempts; attempt += 1) {
        try {
          const resumedBytes = await receiveTransferAttempt({
            sourceBase,
            contextPackageId,
            correlationId,
            expected,
            partial,
          });
          await contentStore.putStreamWithOutcome({
            stream: Readable.from(readOpenedFile(partial, expected.sizeBytes)),
            mediaType: "application/octet-stream",
            expectedSha256: expected.sha256,
            expectedSizeBytes: expected.sizeBytes,
            replicaKind: "host",
            writeStorageClass: "cache",
            writeEvictable: true,
          });
          await removePartialIfStillIdentical(partialPath, partial);
          recordAudit?.({
            action: "blob.transfer",
            contextPackageId,
            targetHostId: localHostId,
            bytes: expected.sizeBytes,
            outcome: "succeeded",
            policyDecision:
              "exact host, context package, correlation, hash, size, and SHA-256 verified",
            detail: {
              blobSha256: expected.sha256,
              correlationId,
              attempt,
              resumedBytes,
            },
          });
          return;
        } catch (error) {
          lastError = error;
          if (isIntegrityFailure(error)) await partial.truncate(0);
          if (attempt < maxTransferAttempts) {
            recordAudit?.({
              action: "blob.transfer.retry",
              contextPackageId,
              targetHostId: localHostId,
              outcome: "failed",
              policyDecision: "bounded retry preserves final hash and size verification",
              detail: {
                blobSha256: expected.sha256,
                correlationId,
                attempt,
                errorCode: safeErrorCode(error),
              },
            });
          }
        }
      }
    } finally {
      await partial.close();
    }
    recordAudit?.({
      action: "blob.transfer",
      contextPackageId,
      targetHostId: localHostId,
      bytes: expected.sizeBytes,
      outcome: "failed",
      policyDecision: "hash and size verification required",
      detail: {
        blobSha256: expected.sha256,
        correlationId,
        attempts: maxTransferAttempts,
        errorCode: safeErrorCode(lastError),
      },
    });
    throw lastError;
  };

  const receiveTransferAttempt = async ({
    sourceBase,
    contextPackageId,
    correlationId,
    expected,
    partial,
  }: {
    sourceBase: URL;
    contextPackageId: string;
    correlationId: string;
    expected: BlobPlanEntry;
    partial: Awaited<ReturnType<typeof open>>;
  }) => {
    let offset = (await partial.stat()).size;
    if (offset > expected.sizeBytes) {
      await partial.truncate(0);
      offset = 0;
    }
    if (offset === expected.sizeBytes) return offset;
    const target = new URL(`/api/content/blobs/${expected.sha256}`, sourceBase);
    target.searchParams.set("contextPackageId", contextPackageId);
    target.searchParams.set("correlationId", correlationId);
    const targetUrl = target.toString();
    const requestHeaders = new Headers();
    if (offset > 0) requestHeaders.set("range", `bytes=${offset}-`);
    const response = await fetch(targetUrl, {
      method: "GET",
      headers: signedRequestHeaders(targetUrl, {
        method: "GET",
        headers: requestHeaders,
      }),
      signal: AbortSignal.timeout(5 * 60_000),
    });
    const expectedStatus = offset > 0 ? 206 : 200;
    if (response.status !== expectedStatus || !response.body) {
      await response.body?.cancel();
      throw transferError("response_status");
    }
    const remaining = expected.sizeBytes - offset;
    const declaredSize = Number(response.headers.get("content-length") ?? "");
    if (!Number.isSafeInteger(declaredSize) || declaredSize !== remaining) {
      await response.body.cancel();
      throw transferError("response_size");
    }
    if (response.headers.get("etag") !== `"sha256:${expected.sha256}"`) {
      await response.body.cancel();
      throw transferError("response_etag");
    }
    if (
      offset > 0 &&
      response.headers.get("content-range") !==
        `bytes ${offset}-${expected.sizeBytes - 1}/${expected.sizeBytes}`
    ) {
      await response.body.cancel();
      throw transferError("response_range");
    }
    await pipeline(
      Readable.from(response.body as AsyncIterable<Uint8Array>),
      exactByteCount(remaining),
      openedFileWriter(partial, offset),
    );
    if ((await partial.stat()).size !== expected.sizeBytes) {
      throw transferError("received_size");
    }
    return offset;
  };

  const materialize = async (
    contextPackageId: string,
    request: MaterializeContextPackageRequest = {},
  ): Promise<MaterializationRecord> => {
    const hostId = request.hostId ?? localHostId;
    if (hostId === localHostId) return materializations.materialize(contextPackageId, request);
    const host = listHosts().find((candidate) => candidate.id === hostId);
    if (!host) throw new Error(`Unknown materialization host: ${hostId}`);
    assertHostWritable(host, "Context materialization");
    const resources = materializations.listResources(contextPackageId);
    if (!resources.length) throw new Error(`Context package has no resources: ${contextPackageId}`);
    const allowedSensitivities = new Set(
      policyForHost(host, localHostId).allowedSourceSensitivities,
    );
    const denied = resources.find((resource) => !allowedSensitivities.has(resource.sensitivity));
    if (denied) {
      recordAudit?.({
        action: "context.distribute",
        contextPackageId,
        targetHostId: host.id,
        outcome: "denied",
        policyDecision: `host sensitivity policy denies ${denied.sensitivity}`,
        detail: { resourceId: denied.id },
      });
      throw new Error(
        `Host ${host.id} is not authorized for ${denied.sensitivity} external context (${denied.id}).`,
      );
    }
    const correlationId = randomUUID();
    const blobPlan = await createBlobPlan(resources);
    const url = `${hostDaemonAddress(host)}/api/context-packages/${encodeURIComponent(
      contextPackageId,
    )}/prepare-remote`;
    const body: PrepareRemoteMaterializationRequest = {
      ...request,
      hostId,
      sourceBaseUrl: localSourceBaseUrl(),
      resources,
      blobPlan,
      correlationId,
    };
    const transferHoldIds: string[] = [];
    try {
      for (const entry of blobPlan) {
        const hold = await contentHolds.acquire({
          blobSha256: entry.sha256,
          holderKind: "transfer",
          holderId: correlationId,
          reason: `context-package:${contextPackageId}`,
          durability: "lease",
          expiresAt: new Date(Date.parse(now()) + transferLeaseTtlMs).toISOString(),
        });
        transferHoldIds.push(hold.id);
      }
      transferGrants.set(correlationId, {
        contextPackageId,
        targetHostId: hostId,
        hashes: new Set(blobPlan.map((entry) => entry.sha256)),
        expiresAt: Date.now() + transferLeaseTtlMs,
      });
      const materialization = await fetchSignedJson<MaterializationRecord>(
        host,
        url,
        REMOTE_MATERIALIZATION_TIMEOUT_MS,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      recordAudit?.({
        action: "context.distribute",
        contextPackageId,
        materializationId: materialization.id,
        targetHostId: host.id,
        outcome: "succeeded",
        policyDecision: "host trust and sensitivity policy allowed delivery",
        detail: { resourceCount: resources.length, correlationId },
      });
      return materialization;
    } catch (error) {
      recordAudit?.({
        action: "context.distribute",
        contextPackageId,
        targetHostId: host.id,
        outcome: "failed",
        detail: { errorCode: safeErrorCode(error), correlationId },
      });
      throw error;
    } finally {
      transferGrants.delete(correlationId);
      for (const holdId of transferHoldIds) await contentHolds.release(holdId);
    }
  };

  const createBlobPlan = async (
    resources: ReturnType<Materializations["listResources"]>,
  ): Promise<BlobPlanEntry[]> => {
    const unique = new Map<string, BlobPlanEntry>();
    for (const resource of resources) {
      if (resource.delivery !== "materialized_file" || !resource.blobSha256) continue;
      if (unique.has(resource.blobSha256)) continue;
      const blob = contentStore.get(resource.blobSha256);
      if (!blob || !(await contentStore.verify(resource.blobSha256))) {
        throw new Error(`Required distribution blob is unavailable: ${resource.id}`);
      }
      if (blob.sizeBytes > maxTransferBytes) {
        throw new Error(`Blob transfer exceeds ${maxTransferBytes} bytes.`);
      }
      unique.set(blob.sha256, { sha256: blob.sha256, sizeBytes: blob.sizeBytes });
    }
    const plan = [...unique.values()];
    const total = plan.reduce((sum, entry) => sum + entry.sizeBytes, 0);
    if (!Number.isSafeInteger(total) || total > maxBatchTransferBytes) {
      throw new Error(`Blob transfer batch exceeds ${maxBatchTransferBytes} bytes.`);
    }
    return plan;
  };

  const transferPartialPath = (sha256: string) =>
    join(transferStagingRoot, sha256.slice(0, 2), sha256.slice(2, 4), `${sha256}.part`);
  const withHashLock = <T>(sha256: string, work: () => Promise<T>): Promise<T> => {
    const previous = hashLocks.get(sha256) ?? Promise.resolve();
    const next = previous.then(work, work);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    hashLocks.set(sha256, settled);
    return next.finally(() => {
      if (hashLocks.get(sha256) === settled) hashLocks.delete(sha256);
    });
  };

  return {
    materialize,
    prepareRemote,
    assertSourceHost,
    assertBlobTransferAuthorized,
  };
}

function validateBlobPlan(
  request: PrepareRemoteMaterializationRequest,
  maxTransferBytes: number,
  maxBatchTransferBytes: number,
) {
  if (!Array.isArray(request.blobPlan) || request.blobPlan.length > 4_096) {
    throw new Error("Remote materialization requires a bounded signed blob plan.");
  }
  const plan = new Map<string, BlobPlanEntry>();
  let total = 0;
  for (const entry of request.blobPlan) {
    if (
      !entry ||
      typeof entry.sha256 !== "string" ||
      !SHA256_PATTERN.test(entry.sha256) ||
      !Number.isSafeInteger(entry.sizeBytes) ||
      entry.sizeBytes < 0 ||
      entry.sizeBytes > maxTransferBytes ||
      plan.has(entry.sha256)
    ) {
      throw new Error("Remote materialization blob plan is invalid.");
    }
    total += entry.sizeBytes;
    if (!Number.isSafeInteger(total) || total > maxBatchTransferBytes) {
      throw new Error("Remote materialization blob plan exceeds its byte limit.");
    }
    plan.set(entry.sha256, entry);
  }
  const required = new Set(
    request.resources
      .filter((resource) => resource.delivery === "materialized_file")
      .map((resource) => resource.blobSha256)
      .filter((sha256): sha256 is string => Boolean(sha256)),
  );
  if (required.size !== plan.size || [...required].some((sha256) => !plan.has(sha256))) {
    throw new Error("Remote materialization blob plan does not match its resources.");
  }
  return plan;
}

function exactByteCount(expected: number) {
  let received = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.byteLength;
      if (received > expected) {
        callback(transferError("response_body_oversized"));
        return;
      }
      callback(null, chunk);
    },
    flush(callback) {
      callback(received === expected ? undefined : transferError("response_body_truncated"));
    },
  });
}

async function* readOpenedFile(handle: Awaited<ReturnType<typeof open>>, sizeBytes: number) {
  let position = 0;
  while (position < sizeBytes) {
    const bytes = new Uint8Array(Math.min(64 * 1024, sizeBytes - position));
    const { bytesRead } = await handle.read(bytes, 0, bytes.byteLength, position);
    if (bytesRead === 0) throw transferError("staging_file_truncated");
    position += bytesRead;
    yield bytes.subarray(0, bytesRead);
  }
}

function openedFileWriter(handle: Awaited<ReturnType<typeof open>>, initialPosition: number) {
  let position = initialPosition;
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      writeAll(handle, chunk, position).then(
        (bytesWritten) => {
          position += bytesWritten;
          callback();
        },
        (error) => callback(error as Error),
      );
    },
  });
}

async function writeAll(
  handle: Awaited<ReturnType<typeof open>>,
  bytes: Uint8Array,
  position: number,
) {
  let written = 0;
  while (written < bytes.byteLength) {
    const result = await handle.write(
      bytes,
      written,
      bytes.byteLength - written,
      position + written,
    );
    if (result.bytesWritten === 0) throw transferError("staging_write_stalled");
    written += result.bytesWritten;
  }
  return written;
}

async function openVerifiedPartialFile(path: string) {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    let descriptor = await handle.stat();
    const named = await lstat(path);
    if (
      !descriptor.isFile() ||
      !named.isFile() ||
      descriptor.dev !== named.dev ||
      descriptor.ino !== named.ino ||
      descriptor.nlink !== 1
    ) {
      throw transferError("unsafe_staging_file");
    }
    await handle.chmod(0o600);
    descriptor = await handle.stat();
    if ((descriptor.mode & 0o077) !== 0) throw transferError("unsafe_staging_file");
    return handle;
  } catch (error) {
    await handle?.close().catch(() => undefined);
    if (error instanceof Error && error.name === "BlobTransferIntegrityError") throw error;
    throw transferError("unsafe_staging_file");
  }
}

async function removePartialIfStillIdentical(
  path: string,
  handle: Awaited<ReturnType<typeof open>>,
) {
  try {
    const [descriptor, named] = await Promise.all([handle.stat(), lstat(path)]);
    if (named.isFile() && descriptor.dev === named.dev && descriptor.ino === named.ino) {
      await rm(path);
    }
  } catch (error) {
    if (!isMissingError(error)) throw error;
  }
}

function transferError(code: string) {
  const error = new Error(`Blob transfer failed integrity check: ${code}.`);
  error.name = "BlobTransferIntegrityError";
  return error;
}

function isIntegrityFailure(error: unknown) {
  return (
    (error instanceof Error && error.name === "BlobTransferIntegrityError") ||
    (error instanceof Error &&
      /Content hash mismatch|Content size mismatch|failed verification|collision or corruption/.test(
        error.message,
      ))
  );
}

function safeErrorCode(error: unknown) {
  if (!(error instanceof Error)) return "unknown";
  return error.name.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 100) || "Error";
}

function validateCorrelationId(value: string) {
  const normalized = String(value ?? "").trim();
  if (!normalized || normalized.length > 300 || /[\r\n]/.test(normalized)) {
    throw new Error("Invalid blob transfer correlation id.");
  }
  return normalized;
}

function validatePositiveLimit(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive safe integer.`);
  }
}

function isMissingError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

function safeSourceBaseUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Blob source URL must use HTTP or HTTPS.");
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Blob source URL must be an origin without credentials or a path.");
  }
  return url;
}
