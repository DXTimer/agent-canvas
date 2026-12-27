import type {
  CreateFileImportRequest,
  FileImportOutcome,
  FileImportPartView,
  FileImportView,
  FileUploadCapability,
  SourceRevisionContentView,
} from "@agent-canvas/shared";
import { validateDirectoryFiles } from "./acquisition";
import { chunkByteRanges, coveredByteCount, missingByteRanges } from "./ranges";
import type { FileImportClient } from "./client";
import type {
  AcquiredFile,
  ConfirmedFileProgress,
  FileImportCompletion,
  FileImportDuplicateSummary,
  FileImportEnqueueOptions,
  FileImportQueueEvent,
  FileImportQueueListener,
  FileImportQueueSnapshot,
  FileImportQueueStorage,
  FileImportSourceRevisionRef,
  PersistedFileImportJob,
} from "./types";

export type FileImportQueueOptions = {
  client: FileImportClient;
  storage: FileImportQueueStorage;
  now?: () => string;
  idGenerator?: () => string;
  chunkSizeBytes?: number;
  maxConcurrentImports?: number;
  processingPollIntervalMs?: number;
  resolveContentViews?: (
    references: FileImportSourceRevisionRef[],
    signal: AbortSignal,
  ) => Promise<SourceRevisionContentView[]>;
};

export class FileImportQueue {
  readonly #client: FileImportClient;
  readonly #storage: FileImportQueueStorage;
  readonly #now: () => string;
  readonly #idGenerator: () => string;
  readonly #chunkSizeBytes: number;
  readonly #maxConcurrentImports: number;
  readonly #processingPollIntervalMs: number;
  readonly #resolveContentViews?: FileImportQueueOptions["resolveContentViews"];
  readonly #jobs = new Map<string, PersistedFileImportJob>();
  readonly #listeners = new Set<FileImportQueueListener>();
  readonly #active = new Map<string, AbortController>();
  readonly #idleWaiters = new Set<() => void>();
  #initialized = false;

  constructor(options: FileImportQueueOptions) {
    this.#client = options.client;
    this.#storage = options.storage;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#idGenerator = options.idGenerator ?? createOpaqueId;
    this.#chunkSizeBytes = options.chunkSizeBytes ?? 4 * 1024 * 1024;
    this.#maxConcurrentImports = options.maxConcurrentImports ?? 2;
    this.#processingPollIntervalMs = options.processingPollIntervalMs ?? 1_000;
    this.#resolveContentViews = options.resolveContentViews;
    if (!Number.isSafeInteger(this.#chunkSizeBytes) || this.#chunkSizeBytes < 1) {
      throw new RangeError("File import chunk size must be a positive safe integer.");
    }
    if (!Number.isSafeInteger(this.#maxConcurrentImports) || this.#maxConcurrentImports < 1) {
      throw new RangeError("File import concurrency must be a positive safe integer.");
    }
  }

  async initialize({ autoResume = true }: { autoResume?: boolean } = {}) {
    if (this.#initialized) return;
    const jobs = await this.#storage.listJobs();
    const retainedPayloadIds = new Set<string>();
    for (const stored of jobs) {
      const job = structuredClone(stored);
      if (["creating", "uploading", "finalizing", "processing"].includes(job.phase)) {
        job.phase = "queued";
        job.error = undefined;
        job.updatedAt = this.#now();
        await this.#storage.putJob(job);
      }
      if (job.phase !== "completed") {
        for (const file of job.files) retainedPayloadIds.add(file.payloadId);
      }
      this.#jobs.set(job.localId, job);
    }
    await this.#deletePayloads(
      (await this.#storage.listPayloadIds()).filter(
        (payloadId) => !retainedPayloadIds.has(payloadId),
      ),
    );
    this.#initialized = true;
    this.#emitChanged();
    if (autoResume) this.#pump();
  }

  subscribe(listener: FileImportQueueListener) {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  getSnapshot(): FileImportQueueSnapshot {
    return {
      jobs: [...this.#jobs.values()]
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
        .map((job) => structuredClone(job)),
      activeCount: this.#active.size,
    };
  }

  getJob(localId: string) {
    const job = this.#jobs.get(localId);
    return job ? structuredClone(job) : undefined;
  }

  async enqueue(files: AcquiredFile[], options: FileImportEnqueueOptions) {
    this.#assertInitialized();
    if (files.length === 0) throw new Error("At least one acquired file is required.");
    if (options.targetSourceItemId && files.length !== 1) {
      throw new Error("A targeted source revision accepts exactly one file.");
    }
    const directoryLimits =
      options.acquisitionChannel === "directory"
        ? validateDirectoryFiles(files, options.directoryLimits)
        : options.directoryLimits;
    const localId = this.#idGenerator();
    const idempotencyKey = this.#idGenerator();
    const persistedFiles = files.map((file) => ({
      localFileId: this.#idGenerator(),
      payloadId: this.#idGenerator(),
      fileName: safeFileName(file.fileName),
      relativePath: file.relativePath,
      declaredMediaType: normalizedMediaType(file.declaredMediaType ?? file.blob.type),
      sizeBytes: file.blob.size,
      lastModified: file.lastModified,
    }));
    const timestamp = this.#now();
    const job: PersistedFileImportJob = {
      localId,
      idempotencyKey,
      phase: "queued",
      acquisitionChannel: options.acquisitionChannel,
      files: persistedFiles,
      requestOptions: {
        trustLevel: options.trustLevel,
        sensitivity: options.sensitivity,
        targetSourceItemId: options.targetSourceItemId,
        distinctSource: options.distinctSource,
        canvasId: options.canvasId,
        position: options.position,
        batchLayout: options.batchLayout ?? "grid",
        directoryLimits,
      },
      progress: persistedFiles.map(
        (file): ConfirmedFileProgress => ({
          localFileId: file.localFileId,
          confirmedBytes: 0,
          totalBytes: file.sizeBytes,
          receivedRanges: [],
        }),
      ),
      attempt: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const storedPayloadIds: string[] = [];
    try {
      for (let index = 0; index < files.length; index += 1) {
        const payloadId = persistedFiles[index].payloadId;
        await this.#storage.putPayload(payloadId, files[index].blob);
        storedPayloadIds.push(payloadId);
      }
      await this.#storage.putJob(job);
    } catch (error) {
      await Promise.all(
        storedPayloadIds.map((payloadId) =>
          this.#storage.deletePayload(payloadId).catch(() => undefined),
        ),
      );
      throw error;
    }
    this.#jobs.set(localId, job);
    this.#emitChanged();
    this.#emit({
      type: "announcement",
      localId,
      announcement: {
        politeness: "polite",
        message: importLabel(job, "queued for upload"),
      },
    });
    this.#emit({ type: "focus", request: { target: "queue-item", localId } });
    if (options.autoStart !== false) this.#pump();
    return structuredClone(job);
  }

  async start(localId: string) {
    this.#assertInitialized();
    const job = this.#requiredJob(localId);
    if (!["queued", "paused"].includes(job.phase)) return;
    await this.#setPhase(job, "queued", undefined);
    this.#pump();
  }

  async pause(localId: string) {
    this.#assertInitialized();
    const job = this.#requiredJob(localId);
    if (!["queued", "creating", "uploading"].includes(job.phase)) {
      return;
    }
    await this.#setPhase(job, "paused", undefined);
    this.#active.get(localId)?.abort(createAbortError("Upload paused."));
    let confirmed = !job.remoteImportId;
    if (job.remoteImportId) {
      try {
        const remote = await this.#client.pause(job.remoteImportId);
        const current = this.#requiredJob(localId);
        current.remote = remote;
        this.#applyRemoteProgress(current, remote);
        current.phase = "paused";
        current.error = undefined;
        current.updatedAt = this.#now();
        await this.#persist(current);
        confirmed = true;
      } catch (error) {
        const current = this.#requiredJob(localId);
        try {
          const remote = await this.#client.get(job.remoteImportId);
          this.#applyRemoteProgress(current, remote);
          if (remote.state === "paused") {
            current.phase = "paused";
            current.error = undefined;
            current.updatedAt = this.#now();
            await this.#persist(current);
            confirmed = true;
          } else if (remote.state === "completed") {
            await this.#complete(current, remote.outcomes ?? [], new AbortController().signal);
            return;
          } else if (remote.state === "cancelled") {
            current.phase = "cancelled";
            current.error = undefined;
            current.updatedAt = this.#now();
            await this.#persist(current);
            return;
          } else if (remote.state === "failed") {
            current.phase = "failed";
            current.error = remote.failureDetail ?? "The import failed while pause was requested.";
            current.updatedAt = this.#now();
            await this.#persist(current);
            this.#emit({
              type: "announcement",
              localId,
              announcement: {
                politeness: "assertive",
                message: `${importLabel(current, "failed")}: ${current.error}`,
              },
            });
            return;
          } else {
            current.phase = "queued";
            current.error = `Pause was unavailable while the server was ${remote.state}; the import is continuing.`;
            current.updatedAt = this.#now();
            await this.#persist(current);
            this.#emit({
              type: "announcement",
              localId,
              announcement: {
                politeness: "assertive",
                message: importLabel(current, "could not be paused and is continuing"),
              },
            });
            this.#pump();
            return;
          }
        } catch {
          current.error = `Server pause could not be confirmed: ${errorMessage(error)}`;
          current.updatedAt = this.#now();
          await this.#persist(current);
        }
      }
    }
    if (!confirmed) {
      this.#emit({
        type: "announcement",
        localId,
        announcement: {
          politeness: "assertive",
          message: importLabel(job, "pause could not be confirmed"),
        },
      });
      return;
    }
    this.#emit({
      type: "announcement",
      localId,
      announcement: { politeness: "polite", message: importLabel(job, "paused") },
    });
  }

  async resume(localId: string) {
    this.#assertInitialized();
    const job = this.#requiredJob(localId);
    if (job.phase !== "paused") return;
    await this.#setPhase(job, "queued", undefined);
    this.#emit({
      type: "announcement",
      localId,
      announcement: { politeness: "polite", message: importLabel(job, "resuming") },
    });
    this.#pump();
  }

  async retry(localId: string) {
    this.#assertInitialized();
    const job = this.#requiredJob(localId);
    if (!["failed", "cancelled", "missing_payload", "paused"].includes(job.phase)) return;
    if (!(await this.#payloadsAvailable(job))) {
      await this.#setPhase(job, "missing_payload", "The local file payload is unavailable.");
      return;
    }
    await this.#setPhase(job, "queued", undefined);
    this.#pump();
  }

  async cancel(localId: string) {
    this.#assertInitialized();
    const job = this.#requiredJob(localId);
    if (job.phase === "completed" || job.phase === "cancelled") return;
    await this.#setPhase(job, "cancelled", undefined);
    this.#active.get(localId)?.abort(createAbortError("Upload cancelled."));
    if (job.remoteImportId) {
      try {
        const remote = await this.#client.cancel(job.remoteImportId);
        const current = this.#requiredJob(localId);
        current.remote = remote;
        current.updatedAt = this.#now();
        await this.#persist(current);
      } catch (error) {
        try {
          const remote = await this.#client.get(job.remoteImportId);
          if (remote.state === "completed") {
            const current = this.#requiredJob(localId);
            this.#applyRemoteProgress(current, remote);
            await this.#complete(current, remote.outcomes ?? [], new AbortController().signal);
            return;
          }
        } catch {
          // Retain the original cancellation failure below.
        }
        const current = this.#requiredJob(localId);
        current.error = errorMessage(error);
        current.updatedAt = this.#now();
        await this.#persist(current);
      }
    }
    this.#emit({
      type: "announcement",
      localId,
      announcement: { politeness: "assertive", message: importLabel(job, "cancelled") },
    });
  }

  async remove(localId: string) {
    this.#assertInitialized();
    const job = this.#requiredJob(localId);
    if (
      !["completed", "cancelled", "failed", "missing_payload"].includes(job.phase) ||
      this.#active.has(localId)
    ) {
      throw new Error("Only inactive terminal imports can be removed.");
    }
    await Promise.all(job.files.map((file) => this.#storage.deletePayload(file.payloadId)));
    await this.#storage.deleteJob(localId);
    this.#jobs.delete(localId);
    this.#emitChanged();
  }

  async waitForIdle() {
    if (this.#active.size === 0 && !this.#hasRunnableJobs()) return;
    await new Promise<void>((resolve) => this.#idleWaiters.add(resolve));
  }

  #pump() {
    if (!this.#initialized) return;
    while (this.#active.size < this.#maxConcurrentImports) {
      const job = [...this.#jobs.values()].find(
        (candidate) => candidate.phase === "queued" && !this.#active.has(candidate.localId),
      );
      if (!job) break;
      const controller = new AbortController();
      this.#active.set(job.localId, controller);
      void this.#run(job.localId, controller).finally(() => {
        this.#active.delete(job.localId);
        this.#emitChanged();
        this.#pump();
        this.#resolveIdleIfNeeded();
      });
    }
    this.#emitChanged();
    this.#resolveIdleIfNeeded();
  }

  async #run(localId: string, controller: AbortController) {
    try {
      let job = this.#requiredJob(localId);
      if (!(await this.#payloadsAvailable(job))) {
        await this.#setPhase(job, "missing_payload", "The local file payload is unavailable.");
        return;
      }
      this.#assertRunnable(localId, controller);
      job.attempt += 1;
      await this.#setPhase(job, "creating", undefined);
      this.#emit({
        type: "announcement",
        localId,
        announcement: { politeness: "polite", message: importLabel(job, "upload started") },
      });
      const created = await this.#client.create(this.#createRequest(job), {
        signal: controller.signal,
      });
      this.#assertRunnable(localId, controller);
      job = this.#requiredJob(localId);
      job.remoteImportId = created.fileImport.id;
      this.#applyRemoteProgress(job, created.fileImport);
      await this.#persist(job);

      if (created.fileImport.state === "completed") {
        await this.#complete(job, created.fileImport.outcomes ?? [], controller.signal);
        return;
      }

      let remote = created.fileImport;
      let capabilities = created.uploads;
      if (["paused", "failed", "cancelled", "finalizing"].includes(remote.state)) {
        const retried = await this.#client.retry(remote.id, { signal: controller.signal });
        this.#assertRunnable(localId, controller);
        remote = retried.fileImport;
        capabilities = retried.uploads;
        job = this.#requiredJob(localId);
        this.#applyRemoteProgress(job, remote);
        await this.#persist(job);
      }

      if (remote.state === "processing") {
        await this.#waitForProcessing(job, controller);
        return;
      }
      if (remote.state !== "received") {
        await this.#uploadMissingBytes(job, remote, capabilities, controller);
      }
      this.#assertRunnable(localId, controller);
      job = this.#requiredJob(localId);
      const reconciled = await this.#client.get(requiredRemoteId(job), {
        signal: controller.signal,
      });
      this.#applyRemoteProgress(job, reconciled);
      await this.#persist(job);
      if (reconciled.state === "processing") {
        await this.#waitForProcessing(job, controller);
        return;
      }
      if (reconciled.state !== "received") {
        throw new Error(`Import upload ended in unexpected state ${reconciled.state}.`);
      }
      await this.#setPhase(job, "finalizing", undefined);
      const finalized = await this.#client.finalize(reconciled.id, {
        signal: controller.signal,
      });
      this.#assertRunnable(localId, controller);
      job = this.#requiredJob(localId);
      this.#applyRemoteProgress(job, finalized.fileImport);
      await this.#persist(job);
      this.#assertRunnable(localId, controller);
      if (finalized.fileImport.state === "processing") {
        await this.#waitForProcessing(job, controller);
        return;
      }
      await this.#complete(job, finalized.outcomes, controller.signal);
    } catch (error) {
      const job = this.#jobs.get(localId);
      if (!job || ["paused", "cancelled", "completed"].includes(job.phase)) return;
      const missingPayload =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "missing_payload";
      await this.#setPhase(job, missingPayload ? "missing_payload" : "failed", errorMessage(error));
      this.#emit({
        type: "announcement",
        localId,
        announcement: {
          politeness: "assertive",
          message: `${importLabel(job, "failed")}: ${errorMessage(error)}`,
        },
      });
      this.#emit({ type: "focus", request: { target: "queue-item", localId } });
    }
  }

  async #uploadMissingBytes(
    initialJob: PersistedFileImportJob,
    remote: FileImportView,
    initialCapabilities: FileUploadCapability[],
    controller: AbortController,
  ) {
    let capabilities = new Map(
      initialCapabilities.map((capability) => [capability.fileId, capability]),
    );
    await this.#setPhase(initialJob, "uploading", undefined);
    for (let ordinal = 0; ordinal < initialJob.files.length; ordinal += 1) {
      this.#assertRunnable(initialJob.localId, controller);
      const localFile = initialJob.files[ordinal];
      let remotePart = requiredRemotePart(remote, ordinal);
      const payload = await this.#storage.getPayload(localFile.payloadId);
      if (!payload) {
        throw Object.assign(new Error(`Local payload for ${localFile.fileName} is unavailable.`), {
          code: "missing_payload",
        });
      }
      let reconciliationAttempts = 0;
      for (;;) {
        const chunk = chunkByteRanges(
          missingByteRanges(remotePart.receivedRanges, remotePart.expectedSizeBytes),
          this.#chunkSizeBytes,
        )[0];
        if (!chunk) break;
        this.#assertRunnable(initialJob.localId, controller);
        let capability = capabilities.get(remotePart.id);
        if (!capability) {
          const retried = await this.#client.retry(remote.id, {
            signal: controller.signal,
          });
          this.#assertRunnable(initialJob.localId, controller);
          remote = retried.fileImport;
          capabilities = new Map(retried.uploads.map((candidate) => [candidate.fileId, candidate]));
          remotePart = requiredRemotePart(remote, ordinal);
          capability = capabilities.get(remotePart.id);
        }
        if (!capability) {
          throw new Error(`Upload capability is unavailable for ${localFile.fileName}.`);
        }
        let uploaded;
        try {
          uploaded = await this.#client.uploadChunk({
            importId: remote.id,
            fileId: remotePart.id,
            capability: capability.capability,
            bytes: payload.slice(chunk.start, chunk.end),
            start: chunk.start,
            end: chunk.end,
            totalBytes: remotePart.expectedSizeBytes,
            signal: controller.signal,
          });
        } catch (error) {
          if (![403, 409].includes(errorStatus(error)) || reconciliationAttempts >= 2) {
            throw error;
          }
          reconciliationAttempts += 1;
          const retried = await this.#client.retry(remote.id, {
            signal: controller.signal,
          });
          this.#assertRunnable(initialJob.localId, controller);
          remote = retried.fileImport;
          capabilities = new Map(retried.uploads.map((candidate) => [candidate.fileId, candidate]));
          remotePart = requiredRemotePart(remote, ordinal);
          const current = this.#requiredJob(initialJob.localId);
          this.#applyRemoteProgress(current, remote);
          await this.#persist(current);
          continue;
        }
        reconciliationAttempts = 0;
        this.#assertRunnable(initialJob.localId, controller);
        remotePart = {
          ...remotePart,
          state: uploaded.state,
          receivedBytes: uploaded.receivedBytes,
          receivedRanges: uploaded.receivedRanges,
        };
        remote = {
          ...remote,
          receivedBytes: remote.parts.reduce(
            (total, part) =>
              total + (part.id === remotePart.id ? uploaded.receivedBytes : part.receivedBytes),
            0,
          ),
          parts: remote.parts.map((part) => (part.id === remotePart.id ? remotePart : part)),
        };
        const job = this.#requiredJob(initialJob.localId);
        this.#applyRemoteProgress(job, remote);
        await this.#persist(job);
      }
    }
  }

  async #waitForProcessing(job: PersistedFileImportJob, controller: AbortController) {
    await this.#setPhase(job, "processing", undefined);
    for (;;) {
      await abortableDelay(this.#processingPollIntervalMs, controller.signal);
      this.#assertRunnable(job.localId, controller);
      const remote = await this.#client.get(requiredRemoteId(job), {
        signal: controller.signal,
      });
      const current = this.#requiredJob(job.localId);
      this.#applyRemoteProgress(current, remote);
      await this.#persist(current);
      this.#assertRunnable(job.localId, controller);
      if (remote.state === "completed") {
        await this.#complete(current, remote.outcomes ?? [], controller.signal);
        return;
      }
      if (remote.state === "failed" || remote.state === "cancelled") {
        throw new Error(remote.failureDetail ?? `Import ${remote.state}.`);
      }
      if (remote.state !== "processing") {
        throw new Error(`Import processing ended in unexpected state ${remote.state}.`);
      }
    }
  }

  async #complete(job: PersistedFileImportJob, outcomes: FileImportOutcome[], signal: AbortSignal) {
    job.phase = "completed";
    job.outcomes = structuredClone(outcomes);
    job.duplicateSummary = summarizeDuplicateOutcomes(outcomes);
    job.error = undefined;
    job.updatedAt = this.#now();
    await this.#persist(job);
    await this.#deletePayloads(job.files.map((file) => file.payloadId));
    const references = sourceRevisionReferences(outcomes);
    let contentViews: SourceRevisionContentView[] | undefined;
    if (this.#resolveContentViews && references.length > 0) {
      try {
        contentViews = await this.#resolveContentViews(references, signal);
      } catch {
        // Source creation is already atomic; a follow-up projection can be resolved later.
      }
    }
    const completion: FileImportCompletion = {
      job: structuredClone(job),
      outcomes: structuredClone(outcomes),
      sourceRevisions: references,
      contentViews,
    };
    this.#emit({ type: "completed", completion });
    this.#emit({
      type: "announcement",
      localId: job.localId,
      announcement: {
        politeness: "polite",
        message: completionAnnouncement(job, outcomes),
      },
    });
    const presentationId = outcomes.find((outcome) => outcome.presentationId)?.presentationId;
    this.#emit({
      type: "focus",
      request: presentationId
        ? { target: "presentation", localId: job.localId, presentationId }
        : { target: "canvas", localId: job.localId },
    });
  }

  #createRequest(job: PersistedFileImportJob): CreateFileImportRequest {
    return {
      idempotencyKey: job.idempotencyKey,
      acquisitionChannel: job.acquisitionChannel,
      mode: "managed_copy",
      files: job.files.map((file) => ({
        fileName: file.fileName,
        relativePath: file.relativePath,
        sizeBytes: file.sizeBytes,
        declaredMediaType: file.declaredMediaType,
      })),
      ...job.requestOptions,
    };
  }

  #applyRemoteProgress(job: PersistedFileImportJob, remote: FileImportView) {
    if (remote.parts.length !== job.files.length) {
      throw new Error("Server file-part count does not match the persisted import.");
    }
    job.remote = structuredClone(remote);
    job.remoteImportId = remote.id;
    const sampledAt = this.#now();
    const previousByFileId = new Map(
      job.progress.map((progress) => [progress.localFileId, progress] as const),
    );
    job.progress = job.files.map((file, ordinal) => {
      const part = remote.parts[ordinal];
      const previous = previousByFileId.get(file.localFileId);
      if (!part) {
        return {
          localFileId: file.localFileId,
          confirmedBytes: 0,
          totalBytes: file.sizeBytes,
          receivedRanges: [],
          sampledAt,
          rateBytesPerSecond: 0,
        };
      }
      if (part.expectedSizeBytes !== file.sizeBytes) {
        throw new Error(
          `Server file-part size does not match the persisted payload for ${file.fileName}.`,
        );
      }
      const confirmedBytes = coveredByteCount(part.receivedRanges, part.expectedSizeBytes);
      const elapsedSeconds = previous?.sampledAt
        ? Math.max(0, Date.parse(sampledAt) - Date.parse(previous.sampledAt)) / 1_000
        : 0;
      const instantaneousRate =
        elapsedSeconds > 0
          ? Math.max(0, confirmedBytes - (previous?.confirmedBytes ?? 0)) / elapsedSeconds
          : 0;
      const rateBytesPerSecond =
        instantaneousRate > 0 && previous?.rateBytesPerSecond
          ? previous.rateBytesPerSecond * 0.65 + instantaneousRate * 0.35
          : instantaneousRate;
      return {
        localFileId: file.localFileId,
        remoteFileId: part.id,
        confirmedBytes,
        totalBytes: part.expectedSizeBytes,
        receivedRanges: part.receivedRanges.map((range) => ({ ...range })),
        sampledAt,
        rateBytesPerSecond,
      };
    });
    job.updatedAt = sampledAt;
  }

  async #payloadsAvailable(job: PersistedFileImportJob) {
    for (const file of job.files) {
      if (!(await this.#storage.getPayload(file.payloadId))) return false;
    }
    return true;
  }

  async #setPhase(
    job: PersistedFileImportJob,
    phase: PersistedFileImportJob["phase"],
    error: string | undefined,
  ) {
    job.phase = phase;
    job.error = error;
    job.updatedAt = this.#now();
    await this.#persist(job);
  }

  async #persist(job: PersistedFileImportJob) {
    await this.#storage.putJob(job);
    this.#emitChanged();
  }

  async #deletePayloads(payloadIds: string[]) {
    await Promise.all(
      payloadIds.map((payloadId) => this.#storage.deletePayload(payloadId).catch(() => undefined)),
    );
  }

  #requiredJob(localId: string) {
    const job = this.#jobs.get(localId);
    if (!job) throw new Error(`Unknown file import ${localId}.`);
    return job;
  }

  #assertRunnable(localId: string, controller: AbortController) {
    const job = this.#requiredJob(localId);
    if (controller.signal.aborted || job.phase === "paused" || job.phase === "cancelled") {
      throw controller.signal.reason ?? createAbortError("Import interrupted.");
    }
  }

  #assertInitialized() {
    if (!this.#initialized) throw new Error("File import queue has not been initialized.");
  }

  #hasRunnableJobs() {
    return [...this.#jobs.values()].some((job) => job.phase === "queued");
  }

  #resolveIdleIfNeeded() {
    if (this.#active.size > 0 || this.#hasRunnableJobs()) return;
    for (const resolve of this.#idleWaiters) resolve();
    this.#idleWaiters.clear();
  }

  #emitChanged() {
    this.#emit({ type: "changed", snapshot: this.getSnapshot() });
  }

  #emit(event: FileImportQueueEvent) {
    for (const listener of this.#listeners) listener(event);
  }
}

export function summarizeDuplicateOutcomes(
  outcomes: FileImportOutcome[],
): FileImportDuplicateSummary {
  return {
    reusedBlobCount: outcomes.filter((outcome) => outcome.blob === "reused").length,
    reusedSourceCount: outcomes.filter((outcome) => outcome.source === "reused").length,
    revisedSourceCount: outcomes.filter((outcome) => outcome.source === "revised").length,
    alreadyOnCanvasCount: outcomes.filter((outcome) => outcome.presentation === "already_on_canvas")
      .length,
    createdBlobCount: outcomes.filter((outcome) => outcome.blob === "created").length,
    createdSourceCount: outcomes.filter((outcome) => outcome.source === "created").length,
    createdPresentationCount: outcomes.filter((outcome) => outcome.presentation === "created")
      .length,
  };
}

export function sourceRevisionReferences(
  outcomes: FileImportOutcome[],
): FileImportSourceRevisionRef[] {
  return [
    ...new Map(
      outcomes.map((outcome) => [
        `${outcome.sourceItemId}:${outcome.sourceRevisionId}`,
        {
          sourceItemId: outcome.sourceItemId,
          sourceRevisionId: outcome.sourceRevisionId,
        },
      ]),
    ).values(),
  ];
}

function requiredRemotePart(remote: FileImportView, ordinal: number): FileImportPartView {
  const part = remote.parts.find((candidate) => candidate.ordinal === ordinal);
  if (!part) throw new Error(`Server omitted file import part ${ordinal}.`);
  return part;
}

function requiredRemoteId(job: PersistedFileImportJob) {
  if (!job.remoteImportId) throw new Error("File import has no remote identifier.");
  return job.remoteImportId;
}

function safeFileName(value: string) {
  const name = value.trim();
  if (!name) throw new Error("Acquired files require a name.");
  return name;
}

function normalizedMediaType(value: string | undefined) {
  const mediaType = value?.split(";", 1)[0].trim().toLowerCase();
  return mediaType || undefined;
}

function createOpaqueId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  throw new Error("Secure random identifiers are unavailable.");
}

function createAbortError(message: string) {
  return new DOMException(message, "AbortError");
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function errorStatus(error: unknown) {
  if (typeof error !== "object" || error === null || !("status" in error)) return 0;
  return Number(error.status);
}

function importLabel(job: PersistedFileImportJob, status: string) {
  const count = job.files.length;
  return `${count} ${count === 1 ? "file" : "files"} ${status}`;
}

function completionAnnouncement(job: PersistedFileImportJob, outcomes: FileImportOutcome[]) {
  const duplicates = summarizeDuplicateOutcomes(outcomes);
  const details = [
    duplicates.reusedBlobCount > 0
      ? `${duplicates.reusedBlobCount} existing ${duplicates.reusedBlobCount === 1 ? "blob" : "blobs"} reused`
      : "",
    duplicates.reusedSourceCount > 0
      ? `${duplicates.reusedSourceCount} existing ${duplicates.reusedSourceCount === 1 ? "source" : "sources"} linked`
      : "",
    duplicates.alreadyOnCanvasCount > 0
      ? `${duplicates.alreadyOnCanvasCount} already on canvas`
      : "",
  ].filter(Boolean);
  return `${importLabel(job, "uploaded")}${details.length ? `. ${details.join(", ")}` : ""}`;
}

function abortableDelay(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timeout);
      reject(signal.reason);
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
