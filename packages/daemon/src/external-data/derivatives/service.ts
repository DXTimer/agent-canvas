import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type {
  SourceDerivationRecord,
  SourceDerivedResourceRecord,
  SourceRevisionResourceRecord,
} from "@agent-canvas/shared";
import type {
  ExternalDataAuditInput,
  ExternalDataAuditRecorder,
  ExternalDataAuditRow,
} from "../audit";
import type { ReturnTypeOfContentStore } from "../types";
import type { ExternalDataDatabase } from "../database";
import type { DbClient } from "../../db/worker/db-client";
import {
  sourceDerivationFromRow,
  sourceDerivedResourceFromRow,
  sourceRevisionResourceFromRow,
} from "../records";
import { canonicalJson, sha256Json } from "./canonical";
import {
  DerivativeQuarantineError,
  type DerivationResult,
  type DerivativeLimits,
  type DerivativeProcessor,
  type DerivativeProcessorOutput,
  type RequestDerivationInput,
} from "./types";
import { runSandboxedProcess, type VerifiedExecutableIdentity } from "./sandbox";
import { createContentHolds } from "../lifecycle/holds";

const DEFAULT_LIMITS: DerivativeLimits = {
  wallClockMs: 30_000,
  maximumCpuMs: 30_000,
  maximumMemoryBytes: 512 * 1024 * 1024,
  maximumFileCount: 4_096,
  maximumPageCount: 100,
  maximumOutputCount: 32,
  maximumOutputBytes: 128 * 1024 * 1024,
  maximumLogBytes: 256 * 1024,
};

export function createDerivativeService({
  db,
  client,
  buildAuditRow,
  contentStore,
  stagingRoot,
  processors,
  processorConfigurations = {},
  now,
  recordAudit,
  limits = DEFAULT_LIMITS,
}: {
  db: ExternalDataDatabase;
  /** Content-hold lifecycle writes go through the worker. */
  client: DbClient;
  /** Lets a hold's audit row travel inside the hold's own transaction. */
  buildAuditRow?: (input: ExternalDataAuditInput) => ExternalDataAuditRow;
  contentStore: ReturnTypeOfContentStore;
  stagingRoot: string;
  processors: DerivativeProcessor[];
  /**
   * Deployment-owned processor configuration keyed by either `id@version` or
   * processor id. Reserved capabilities such as packaged tool paths must never
   * come from an HTTP request.
   */
  processorConfigurations?: Record<string, Record<string, unknown>>;
  now: () => string;
  recordAudit?: ExternalDataAuditRecorder;
  limits?: DerivativeLimits;
}) {
  validateLimits(limits);
  const registry = new Map<string, DerivativeProcessor>();
  const contentHolds = createContentHolds({
    db,
    client,
    now,
    recordAudit,
    buildAuditRow,
  });
  for (const processor of processors) {
    validateIdentifier(processor.id, "processor id");
    validateIdentifier(processor.version, "processor version");
    const key = processorKey(processor.id, processor.version);
    if (registry.has(key)) throw new Error(`Duplicate derivative processor: ${key}`);
    registry.set(key, processor);
  }

  const request = async (input: RequestDerivationInput): Promise<DerivationResult> => {
    const processor = registry.get(processorKey(input.processor, input.processorVersion));
    if (!processor) {
      throw new Error(`Unknown derivative processor: ${input.processor}@${input.processorVersion}`);
    }
    const requestedConfiguration = input.configuration ?? {};
    if (
      Object.hasOwn(requestedConfiguration, "tools") ||
      Object.hasOwn(requestedConfiguration, "toolDigests")
    ) {
      throw new Error("Derivative processor tools and digests are deployment-managed.");
    }
    const deploymentConfiguration =
      processorConfigurations[processorKey(processor.id, processor.version)] ??
      processorConfigurations[processor.id] ??
      {};
    const configuration = {
      ...requestedConfiguration,
      ...deploymentConfiguration,
    };
    const resources = listRevisionResources(input.sourceRevisionId);
    if (!resources.length) throw new Error("Source revision has no normalized resources.");
    const configurationHash = sha256Json(configuration);
    const inputManifestHash = sha256Json(
      resources.map((resource) => ({
        id: resource.id,
        blobSha256: resource.blobSha256 ?? null,
        role: resource.role,
        fileName: resource.fileName,
        declaredMediaType: resource.declaredMediaType ?? null,
        detectedMediaType: resource.detectedMediaType ?? null,
        sizeBytes: resource.sizeBytes,
        ordinal: resource.ordinal,
        availability: resource.availability,
      })),
    );
    const id = createHash("sha256")
      .update(
        canonicalJson({
          sourceRevisionId: input.sourceRevisionId,
          processor: processor.id,
          processorVersion: processor.version,
          configurationHash,
          inputManifestHash,
        }),
      )
      .digest("hex");
    const timestamp = now();
    await client.call("insert_source_derivation", {
      id,
      sourceRevisionId: input.sourceRevisionId,
      processor: processor.id,
      processorVersion: processor.version,
      configurationHash,
      inputManifestHash,
      durability: input.durability,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    let derivation = get(id)!;
    if (derivation.durability !== input.durability) {
      throw new Error("A deterministic derivation was requested with conflicting durability.");
    }
    if (derivation.state === "completed") {
      const available = await outputsAvailable(id);
      if (available) {
        audit("derivative.reuse", derivation, input, "succeeded");
        return { derivation, resources: listOutputs(id), outcome: "reused" };
      }
      if (derivation.durability === "durable") {
        await quarantine(id, "durable_output_missing");
        derivation = get(id)!;
        audit("derivative.quarantine", derivation, input, "failed", "durable_output_missing");
        throw new DerivativeQuarantineError(
          "durable_output_missing",
          "A durable derivative output is missing or corrupt.",
        );
      }
      await client.call("requeue_source_derivation", { id, updatedAt: timestamp });
      derivation = get(id)!;
    }
    if (derivation.state === "quarantined" || derivation.state === "cancelled") {
      throw new Error(`Derivative cannot run from state ${derivation.state}.`);
    }
    const regenerated = listOutputs(id).length > 0;
    return execute({
      derivation,
      processor,
      resources,
      configuration,
      input,
      outcome: regenerated ? "regenerated" : "created",
    });
  };

  const execute = async ({
    derivation,
    processor,
    resources,
    configuration,
    input,
    outcome,
  }: {
    derivation: SourceDerivationRecord;
    processor: DerivativeProcessor;
    resources: SourceRevisionResourceRecord[];
    configuration: Record<string, unknown>;
    input: RequestDerivationInput;
    outcome: DerivationResult["outcome"];
  }): Promise<DerivationResult> => {
    const startedAt = now();
    // The claim and the answer to "did I get it?" travel together. As two
    // statements they were only reliable because one thread could not be
    // interleaved; `changes()` is per-connection state, and reading it back
    // across a hop would be reading someone else's last write.
    const { claimed } = await client.call("start_source_derivation", {
      id: derivation.id,
      startedAt,
    });
    if (!claimed) {
      const current = get(derivation.id)!;
      if (current.state === "completed" && (await outputsAvailable(current.id))) {
        return { derivation: current, resources: listOutputs(current.id), outcome: "reused" };
      }
      throw new Error(`Derivative is already ${current.state}.`);
    }

    const workRoot = await createPrivateWorkRoot(stagingRoot, derivation.id);
    const outputDirectory = join(workRoot, "outputs");
    await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), limits.wallClockMs);
    const processingHoldIds: string[] = [];
    let failureCode = "processor_failed";
    try {
      const inputPaths = new Map<string, string>();
      for (const resource of resources) {
        if (!resource.blobSha256 || resource.availability !== "managed") {
          throw new DerivativeQuarantineError(
            "input_unavailable",
            `Derivative input ${resource.id} is unavailable or corrupt.`,
          );
        }
        const hold = await contentHolds.acquire({
          blobSha256: resource.blobSha256,
          holderKind: "derivation",
          holderId: derivation.id,
          reason: `processor:${derivation.processor}`,
          durability: "lease",
          expiresAt: new Date(
            Date.parse(startedAt) + Math.max(limits.wallClockMs * 2, 60_000),
          ).toISOString(),
        });
        processingHoldIds.push(hold.id);
        if (!(await contentStore.verify(resource.blobSha256))) {
          throw new DerivativeQuarantineError(
            "input_unavailable",
            `Derivative input ${resource.id} is unavailable or corrupt.`,
          );
        }
        inputPaths.set(resource.id, contentStore.blobPath(resource.blobSha256));
      }
      let sandboxInvoked = false;
      const outputs = await Promise.race([
        processor.process({
          sourceRevisionId: derivation.sourceRevisionId,
          resources,
          inputPaths,
          configuration,
          outputDirectory,
          signal: controller.signal,
          limits,
          runSandboxedProcess: async (request) => {
            sandboxInvoked = true;
            const verifiedExecutableIdentities = await verifyDeploymentTools(
              [request.executable, ...(request.allowedExecutables ?? [])],
              configuration,
            );
            return runSandboxedProcess({
              ...request,
              verifiedExecutableIdentities,
              inputRoots: [...inputPaths.values()],
              outputDirectory,
              timeoutMs: Math.min(
                request.timeoutMs ?? limits.wallClockMs,
                limits.wallClockMs,
                limits.maximumCpuMs,
              ),
              maximumLogBytes: Math.min(
                request.maximumLogBytes ?? limits.maximumLogBytes,
                limits.maximumLogBytes,
              ),
              signal: controller.signal,
            });
          },
        }),
        new Promise<never>((_resolve, reject) => {
          controller.signal.addEventListener(
            "abort",
            () => reject(new Error("Derivative processor exceeded its wall-clock limit.")),
            { once: true },
          );
        }),
      ]);
      if (controller.signal.aborted) {
        failureCode = "processor_timeout";
        throw new Error("Derivative processor exceeded its wall-clock limit.");
      }
      if (processor.isolation === "bounded_process" && !sandboxInvoked) {
        throw new DerivativeQuarantineError(
          "sandbox_required",
          "A complex derivative processor did not use the required OS sandbox.",
        );
      }
      await validateOutputTree(outputDirectory, limits);
      const installed = await installOutputs(derivation, outputs, outputDirectory);
      const finishedAt = now();
      const { conflictingResourceId } = await client.call("complete_source_derivation", {
        id: derivation.id,
        finishedAt,
        resources: installed,
      });
      if (conflictingResourceId) {
        throw new DerivativeQuarantineError(
          "nondeterministic_output",
          "A deterministic processor produced a conflicting output.",
        );
      }
      const completed = get(derivation.id)!;
      audit("derivative.complete", completed, input, "succeeded", undefined, outcome);
      return { derivation: completed, resources: listOutputs(completed.id), outcome };
    } catch (error) {
      if (error instanceof DerivativeQuarantineError) {
        await quarantine(derivation.id, error.code);
        audit("derivative.quarantine", get(derivation.id)!, input, "failed", error.code);
      } else {
        if (controller.signal.aborted) failureCode = "processor_timeout";
        const failedAt = now();
        await client.call("finish_source_derivation", {
          id: derivation.id,
          state: "failed",
          fromState: "running",
          finishedAt: failedAt,
          errorCode: failureCode,
          updatedAt: failedAt,
        });
        audit("derivative.fail", get(derivation.id)!, input, "failed", failureCode);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      controller.abort();
      for (const holdId of processingHoldIds) await contentHolds.release(holdId);
      await rm(workRoot, { recursive: true, force: true });
    }
  };

  const recoverInterrupted = () => {
    const timestamp = now();
    db.prepare(
      `
        UPDATE source_derivations
        SET state = 'queued', started_at = NULL, finished_at = NULL,
            error_code = 'interrupted', updated_at = ?
        WHERE state = 'running'
      `,
    ).run(timestamp);
    return Number(
      (db.prepare("SELECT changes() AS count").get() as { count?: unknown } | undefined)?.count ??
        0,
    );
  };

  const get = (id: string): SourceDerivationRecord | undefined => {
    const row = db.prepare("SELECT * FROM source_derivations WHERE id = ?").get(id);
    return row ? sourceDerivationFromRow(row as Record<string, unknown>) : undefined;
  };

  const listOutputs = (id: string): SourceDerivedResourceRecord[] =>
    (
      db
        .prepare(
          "SELECT * FROM source_derived_resources WHERE source_derivation_id = ? ORDER BY ordinal",
        )
        .all(id) as Record<string, unknown>[]
    ).map(sourceDerivedResourceFromRow);

  const listRevisionResources = (sourceRevisionId: string): SourceRevisionResourceRecord[] =>
    (
      db
        .prepare(
          "SELECT * FROM source_revision_resources WHERE source_revision_id = ? ORDER BY ordinal",
        )
        .all(sourceRevisionId) as Record<string, unknown>[]
    ).map(sourceRevisionResourceFromRow);

  const outputsAvailable = async (id: string) => {
    const outputs = listOutputs(id);
    if (!outputs.length) return false;
    for (const output of outputs) {
      if (!(await contentStore.verify(output.blobSha256))) return false;
    }
    return true;
  };

  const quarantine = async (id: string, errorCode: string) => {
    const timestamp = now();
    await client.call("finish_source_derivation", {
      id,
      state: "quarantined",
      finishedAt: timestamp,
      errorCode: sanitizeErrorCode(errorCode),
      updatedAt: timestamp,
    });
  };

  const audit = (
    action: string,
    derivation: SourceDerivationRecord,
    input: RequestDerivationInput,
    outcome: "succeeded" | "failed",
    errorCode?: string,
    resultOutcome?: DerivationResult["outcome"],
  ) =>
    recordAudit?.({
      action,
      actorKind: "system",
      sourceRevisionId: derivation.sourceRevisionId,
      outcome,
      detail: {
        derivationId: derivation.id,
        processor: derivation.processor,
        processorVersion: derivation.processorVersion,
        durability: derivation.durability,
        correlationId: input.correlationId,
        errorCode,
        resultOutcome,
      },
    });

  const installOutputs = async (
    derivation: SourceDerivationRecord,
    outputs: DerivativeProcessorOutput[],
    outputDirectory: string,
  ): Promise<SourceDerivedResourceRecord[]> => {
    if (outputs.length > limits.maximumOutputCount) {
      throw new DerivativeQuarantineError(
        "output_count_exceeded",
        "Derivative output count exceeded its configured limit.",
      );
    }
    const installed: SourceDerivedResourceRecord[] = [];
    const installOptions =
      derivation.durability === "cache"
        ? ({
            replicaKind: "main",
            writeStorageClass: "cache",
            writeEvictable: true,
          } as const)
        : undefined;
    let totalBytes = 0;
    for (const [ordinal, output] of outputs.entries()) {
      validateOutputMetadata(output);
      let bytes: Uint8Array;
      if ("bytes" in output) {
        bytes = output.bytes;
      } else {
        const opened = await openSafeOutput(outputDirectory, output.path);
        try {
          totalBytes += opened.sizeBytes;
          if (totalBytes > limits.maximumOutputBytes) {
            throw new DerivativeQuarantineError(
              "output_bytes_exceeded",
              "Derivative output bytes exceeded the configured limit.",
            );
          }
          const { blob } = await contentStore.putOpenedFileWithOutcome(
            opened.handle,
            output.mediaType,
            installOptions,
          );
          installed.push({
            id: derivedResourceId(derivation.id, ordinal),
            sourceDerivationId: derivation.id,
            blobSha256: blob.sha256,
            role: output.role,
            mediaType: output.mediaType,
            fileName: output.fileName,
            sizeBytes: blob.sizeBytes,
            ordinal,
            createdAt: now(),
          });
        } finally {
          await opened.handle.close();
        }
        continue;
      }
      totalBytes += bytes.byteLength;
      if (totalBytes > limits.maximumOutputBytes) {
        throw new DerivativeQuarantineError(
          "output_bytes_exceeded",
          "Derivative output bytes exceeded the configured limit.",
        );
      }
      const { blob } = await contentStore.putBytesWithOutcome(
        bytes,
        output.mediaType,
        installOptions,
      );
      installed.push({
        id: derivedResourceId(derivation.id, ordinal),
        sourceDerivationId: derivation.id,
        blobSha256: blob.sha256,
        role: output.role,
        mediaType: output.mediaType,
        fileName: output.fileName,
        sizeBytes: blob.sizeBytes,
        ordinal,
        createdAt: now(),
      });
    }
    return installed;
  };

  return { request, get, listOutputs, recoverInterrupted };
}

async function validateOutputTree(root: string, limits: DerivativeLimits) {
  let fileCount = 0;
  let totalBytes = 0;
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new DerivativeQuarantineError(
          "invalid_output_file",
          "Derivative output must be a regular non-symlink file.",
        );
      }
      if (entry.isDirectory()) {
        await visit(path);
        continue;
      }
      const metadata = await lstat(path);
      if (!entry.isFile() || !metadata.isFile() || metadata.nlink !== 1) {
        throw new DerivativeQuarantineError(
          "invalid_output_file",
          "Derivative output must be a regular non-symlink, non-hardlinked file.",
        );
      }
      fileCount += 1;
      totalBytes += metadata.size;
      if (fileCount > limits.maximumFileCount) {
        throw new DerivativeQuarantineError(
          "output_file_count_exceeded",
          "Derivative output file count exceeded its configured limit.",
        );
      }
      if (totalBytes > limits.maximumOutputBytes) {
        throw new DerivativeQuarantineError(
          "output_bytes_exceeded",
          "Derivative output bytes exceeded the configured limit.",
        );
      }
    }
  };
  await visit(root);
}

async function createPrivateWorkRoot(stagingRoot: string, derivationId: string) {
  await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  return mkdtemp(join(stagingRoot, `${derivationId.slice(0, 16)}-`));
}

async function openSafeOutput(root: string, candidate: string) {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(root, candidate);
  // Current processors emit flat files. Requiring a direct child means there
  // are no attacker-controlled descendant directories to replace with a
  // symlink between validation and open.
  if (dirname(resolvedCandidate) !== resolvedRoot) {
    throw new DerivativeQuarantineError(
      "output_path_escape",
      "Derivative output escaped its private directory.",
    );
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(resolvedCandidate, constants.O_RDONLY | constants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (!metadata.isFile()) {
      throw new DerivativeQuarantineError(
        "invalid_output_file",
        "Derivative output must be a regular non-symlink file.",
      );
    }
    return { handle, sizeBytes: metadata.size };
  } catch (error) {
    await handle?.close().catch(() => undefined);
    if (error instanceof DerivativeQuarantineError) throw error;
    throw new DerivativeQuarantineError(
      "invalid_output_file",
      "Derivative output must be a regular non-symlink file.",
    );
  }
}

function validateOutputMetadata(output: DerivativeProcessorOutput) {
  if (
    !output.role.trim() ||
    output.role.length > 120 ||
    !output.mediaType.trim() ||
    output.mediaType.length > 200
  ) {
    throw new DerivativeQuarantineError(
      "invalid_output_metadata",
      "Derivative output metadata is invalid.",
    );
  }
  if (
    !output.fileName ||
    output.fileName !== basename(output.fileName) ||
    output.fileName.length > 255 ||
    /[\0\r\n]/.test(output.fileName)
  ) {
    throw new DerivativeQuarantineError(
      "invalid_output_filename",
      "Derivative output filename is unsafe.",
    );
  }
}

function validateLimits(limits: DerivativeLimits) {
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`Invalid derivative limit: ${key}.`);
    }
  }
}

async function verifyDeploymentTools(
  executables: string[],
  configuration: Record<string, unknown>,
) {
  const tools = recordValue(configuration.tools);
  const toolDigests = recordValue(configuration.toolDigests);
  const identities = new Map<string, VerifiedExecutableIdentity>();
  for (const executable of new Set(executables)) {
    const entry = Object.entries(tools).find(([, path]) => path === executable);
    if (!entry) {
      throw new DerivativeQuarantineError(
        "tool_not_approved",
        "A derivative executable or helper is not deployment-managed.",
      );
    }
    const expected = toolDigests[entry[0]];
    if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) {
      throw new DerivativeQuarantineError(
        "tool_digest_missing",
        `Packaged derivative tool ${entry[0]} has no pinned SHA-256 digest.`,
      );
    }
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const canonicalPath = await realpath(executable);
      handle = await open(canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      const metadata = await handle.stat();
      if (!metadata.isFile()) throw new Error("not a regular file");
      const hash = createHash("sha256");
      for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) {
        hash.update(chunk);
      }
      if (hash.digest("hex") !== expected) {
        throw new DerivativeQuarantineError(
          "tool_digest_mismatch",
          `Packaged derivative tool ${entry[0]} does not match its pinned SHA-256 digest.`,
        );
      }
      await assertImmutableDeploymentTool(executable, canonicalPath, metadata);
      identities.set(executable, {
        canonicalPath,
        device: metadata.dev,
        inode: metadata.ino,
        sizeBytes: metadata.size,
        modifiedAtMs: metadata.mtimeMs,
      });
    } catch (error) {
      if (error instanceof DerivativeQuarantineError) throw error;
      throw new DerivativeQuarantineError(
        "tool_not_immutable",
        `Packaged derivative tool ${entry[0]} is not an immutable deployment-owned executable.`,
      );
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
  return identities;
}

async function assertImmutableDeploymentTool(
  configuredPath: string,
  canonicalPath: string,
  metadata: Stats,
) {
  if (
    resolve(configuredPath) !== canonicalPath ||
    metadata.uid !== 0 ||
    (metadata.mode & 0o022) !== 0 ||
    (metadata.mode & 0o111) === 0
  ) {
    throw new DerivativeQuarantineError(
      "tool_not_immutable",
      "Derivative executables must be canonical, root-owned, executable, and not group-writable.",
    );
  }
  let current = dirname(canonicalPath);
  for (;;) {
    const parent = await lstat(current);
    if (!parent.isDirectory() || parent.uid !== 0 || (parent.mode & 0o022) !== 0) {
      throw new DerivativeQuarantineError(
        "tool_not_immutable",
        "Derivative executable directories must be root-owned and not group-writable.",
      );
    }
    const next = dirname(current);
    if (next === current) break;
    current = next;
  }
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function validateIdentifier(value: string, label: string) {
  if (!/^[a-z0-9][a-z0-9._-]{0,119}$/i.test(value)) throw new Error(`Invalid ${label}.`);
}

function processorKey(processor: string, version: string) {
  validateIdentifier(processor, "processor id");
  validateIdentifier(version, "processor version");
  return `${processor}@${version}`;
}

function sanitizeErrorCode(value: string) {
  return /^[a-z0-9][a-z0-9_-]{0,119}$/i.test(value) ? value : "processor_failed";
}

function derivedResourceId(derivationId: string, ordinal: number) {
  return createHash("sha256").update(`derived-resource:${derivationId}:${ordinal}`).digest("hex");
}
