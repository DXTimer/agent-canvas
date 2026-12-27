import { describe, expect, test } from "bun:test";
import type {
  CreateFileImportRequest,
  FileImportOutcome,
  FileImportPartView,
  FileImportState,
  FileImportView,
  FileUploadCapability,
} from "@agent-canvas/shared";
import type { FileImportClient, UploadChunkRequest } from "./client";
import { FileImportQueue, sourceRevisionReferences } from "./queue";
import { MemoryFileImportStorage } from "./storage";
import type { FileImportQueueEvent } from "./types";

const timestamp = "2026-07-29T12:00:00.000Z";

describe("persistent resumable file import queue", () => {
  test("reconciles server ranges, uploads only exact gaps, and preserves all duplicate outcomes", async () => {
    const uploaded: UploadChunkRequest[] = [];
    let createRequest: CreateFileImportRequest | undefined;
    let ranges = [{ start: 0, end: 4 }];
    let capabilityExpired = false;
    let retryCount = 0;
    const outcomes: FileImportOutcome[] = [
      {
        blob: "reused",
        source: "reused",
        presentation: "already_on_canvas",
        sourceItemId: "source-1",
        sourceRevisionId: "revision-1",
        objectId: "object-1",
        presentationId: "presentation-1",
        blobSha256: "a".repeat(64),
      },
    ];
    const client: FileImportClient = {
      create: async (request) => {
        createRequest = request;
        return {
          fileImport: view("receiving", ranges),
          uploads: [capability()],
          idempotentReplay: true,
        };
      },
      get: async () => view("received", ranges),
      uploadChunk: async (request) => {
        if (!capabilityExpired) {
          capabilityExpired = true;
          throw Object.assign(new Error("Upload capability expired."), { status: 403 });
        }
        uploaded.push(request);
        ranges = [{ start: 0, end: request.end }];
        return {
          fileImportId: "remote-1",
          fileId: "part-1",
          state: request.end === 10 ? "received" : "receiving",
          receivedBytes: request.end,
          expectedSizeBytes: 10,
          receivedRanges: ranges,
          complete: request.end === 10,
          duplicateRange: false,
        };
      },
      finalize: async () => ({
        fileImport: view("completed", ranges, outcomes),
        outcomes,
      }),
      retry: async () => {
        retryCount += 1;
        return { fileImport: view("receiving", ranges), uploads: [capability()] };
      },
      pause: async () => view("paused", ranges),
      cancel: async () => view("cancelled", ranges),
    };
    const storage = new MemoryFileImportStorage();
    const queue = queueWith(client, storage);
    const events: FileImportQueueEvent[] = [];
    queue.subscribe((event) => events.push(event));
    await queue.initialize();
    const job = await queue.enqueue([{ blob: new Blob(["abcdefghij"]), fileName: "report.txt" }], {
      acquisitionChannel: "drop",
      canvasId: "canvas-1",
      position: { x: 12.5, y: -4 },
    });
    await queue.waitForIdle();

    expect(createRequest).toMatchObject({
      idempotencyKey: job.idempotencyKey,
      acquisitionChannel: "drop",
      mode: "managed_copy",
      canvasId: "canvas-1",
      position: { x: 12.5, y: -4 },
      files: [{ fileName: "report.txt", sizeBytes: 10 }],
    });
    expect(uploaded.map(({ start, end }) => ({ start, end }))).toEqual([
      { start: 4, end: 7 },
      { start: 7, end: 10 },
    ]);
    expect(retryCount).toBe(1);
    expect(await Promise.all(uploaded.map((request) => request.bytes.text()))).toEqual([
      "efg",
      "hij",
    ]);
    expect(queue.getJob(job.localId)).toMatchObject({
      phase: "completed",
      progress: [{ confirmedBytes: 10, totalBytes: 10 }],
      duplicateSummary: {
        reusedBlobCount: 1,
        reusedSourceCount: 1,
        alreadyOnCanvasCount: 1,
      },
    });
    expect(storage.payloads.size).toBe(0);
    expect(
      events.some(
        (event) =>
          event.type === "focus" &&
          event.request.target === "presentation" &&
          event.request.presentationId === "presentation-1",
      ),
    ).toBe(true);
    expect(sourceRevisionReferences([...outcomes, outcomes[0]])).toEqual([
      { sourceItemId: "source-1", sourceRevisionId: "revision-1" },
    ]);
  });

  test("pauses an active request, resumes through T2 retry, and retains the stable idempotency key", async () => {
    let createCount = 0;
    let retryCount = 0;
    let resumed = false;
    let enterUpload!: () => void;
    const uploadEntered = new Promise<void>((resolve) => {
      enterUpload = resolve;
    });
    const requests: CreateFileImportRequest[] = [];
    const client: FileImportClient = {
      create: async (request) => {
        requests.push(request);
        createCount += 1;
        return {
          fileImport: view(createCount === 1 ? "created" : "paused", []),
          uploads: [capability()],
          idempotentReplay: createCount > 1,
        };
      },
      get: async () => view("received", [{ start: 0, end: 10 }]),
      uploadChunk: async (request) => {
        if (!resumed) {
          enterUpload();
          return new Promise((_, reject) => {
            request.signal?.addEventListener("abort", () => reject(request.signal?.reason), {
              once: true,
            });
          });
        }
        return {
          fileImportId: "remote-1",
          fileId: "part-1",
          state: "received",
          receivedBytes: 10,
          expectedSizeBytes: 10,
          receivedRanges: [{ start: 0, end: 10 }],
          complete: true,
          duplicateRange: false,
        };
      },
      finalize: async () => ({
        fileImport: view("completed", [{ start: 0, end: 10 }], [createdOutcome()]),
        outcomes: [createdOutcome()],
      }),
      retry: async () => {
        retryCount += 1;
        resumed = true;
        return { fileImport: view("receiving", []), uploads: [capability()] };
      },
      pause: async () => view("paused", []),
      cancel: async () => view("cancelled", []),
    };
    const queue = queueWith(client, new MemoryFileImportStorage());
    await queue.initialize();
    const job = await queue.enqueue([{ blob: new Blob(["abcdefghij"]), fileName: "pause.txt" }], {
      acquisitionChannel: "picker",
    });
    await uploadEntered;
    await queue.pause(job.localId);
    await queue.waitForIdle();
    expect(queue.getJob(job.localId)?.phase).toBe("paused");

    await queue.resume(job.localId);
    await queue.waitForIdle();
    expect(queue.getJob(job.localId)?.phase).toBe("completed");
    expect(retryCount).toBe(1);
    expect(requests).toHaveLength(2);
    expect(new Set(requests.map((request) => request.idempotencyKey))).toEqual(
      new Set([job.idempotencyKey]),
    );
  });

  test("reconciles a lost pause response without falsely resuming the server import", async () => {
    let enterUpload!: () => void;
    const uploadEntered = new Promise<void>((resolve) => {
      enterUpload = resolve;
    });
    const client: FileImportClient = {
      ...unusedClient(),
      create: async () => ({
        fileImport: view("receiving", []),
        uploads: [capability()],
        idempotentReplay: false,
      }),
      uploadChunk: async (request) => {
        enterUpload();
        return new Promise((_, reject) => {
          request.signal?.addEventListener("abort", () => reject(request.signal?.reason), {
            once: true,
          });
        });
      },
      pause: async () => {
        throw new Error("Connection closed after pause commit.");
      },
      get: async () => view("paused", []),
    };
    const queue = queueWith(client, new MemoryFileImportStorage());
    const announcements: string[] = [];
    queue.subscribe((event) => {
      if (event.type === "announcement") announcements.push(event.announcement.message);
    });
    await queue.initialize();
    const job = await queue.enqueue(
      [{ blob: new Blob(["abcdefghij"]), fileName: "lost-pause.txt" }],
      { acquisitionChannel: "picker" },
    );
    await uploadEntered;

    await queue.pause(job.localId);
    await queue.waitForIdle();

    expect(queue.getJob(job.localId)).toMatchObject({ phase: "paused", error: undefined });
    expect(announcements.at(-1)).toBe("1 file paused");
  });

  test("recovers an interrupted persisted job without needing an old upload capability", async () => {
    const storage = new MemoryFileImportStorage();
    const seedingQueue = queueWith(unusedClient(), storage);
    await seedingQueue.initialize({ autoResume: false });
    const seeded = await seedingQueue.enqueue([{ blob: new Blob([]), fileName: "empty.txt" }], {
      acquisitionChannel: "paste",
      autoStart: false,
    });
    const persisted = storage.jobs.get(seeded.localId);
    if (!persisted) throw new Error("Expected persisted job.");
    persisted.phase = "finalizing";
    persisted.remoteImportId = "lost-response-import";
    await storage.putJob(persisted);

    let replayKey = "";
    const client: FileImportClient = {
      ...unusedClient(),
      create: async (request) => {
        replayKey = request.idempotencyKey;
        return {
          fileImport: view("received", [], undefined, 0),
          uploads: [],
          idempotentReplay: true,
        };
      },
      finalize: async () => ({
        fileImport: view("completed", [], [createdOutcome()], 0),
        outcomes: [createdOutcome()],
      }),
      get: async () => view("received", [], undefined, 0),
    };
    const recoveredQueue = queueWith(client, storage);
    await recoveredQueue.initialize();
    await recoveredQueue.waitForIdle();

    expect(replayKey).toBe(seeded.idempotencyKey);
    expect(recoveredQueue.getJob(seeded.localId)).toMatchObject({
      phase: "completed",
      attempt: 1,
    });
    expect(storage.payloads.size).toBe(0);
  });

  test("removes completed and orphaned payloads during crash recovery", async () => {
    const storage = new MemoryFileImportStorage();
    const seedingQueue = queueWith(unusedClient(), storage);
    await seedingQueue.initialize({ autoResume: false });
    const seeded = await seedingQueue.enqueue(
      [{ blob: new Blob(["already installed"]), fileName: "installed.txt" }],
      {
        acquisitionChannel: "picker",
        autoStart: false,
      },
    );
    const completed = storage.jobs.get(seeded.localId);
    if (!completed) throw new Error("Expected persisted job.");
    completed.phase = "completed";
    await storage.putJob(completed);
    await storage.putPayload("crash-orphan", new Blob(["orphan"]));

    const recoveredQueue = queueWith(unusedClient(), storage);
    await recoveredQueue.initialize({ autoResume: false });

    expect(storage.payloads.size).toBe(0);
    expect(recoveredQueue.getJob(seeded.localId)?.phase).toBe("completed");
  });

  test("does not pause after the server has entered finalization", async () => {
    let pauseCount = 0;
    let releaseFinalize!: () => void;
    const finalizeReleased = new Promise<void>((resolve) => {
      releaseFinalize = resolve;
    });
    let enterFinalize!: () => void;
    const finalizeEntered = new Promise<void>((resolve) => {
      enterFinalize = resolve;
    });
    const client: FileImportClient = {
      ...unusedClient(),
      create: async () => ({
        fileImport: view("received", [{ start: 0, end: 10 }]),
        uploads: [],
        idempotentReplay: false,
      }),
      get: async () => view("received", [{ start: 0, end: 10 }]),
      finalize: async () => {
        enterFinalize();
        await finalizeReleased;
        return {
          fileImport: view("completed", [{ start: 0, end: 10 }], [createdOutcome()]),
          outcomes: [createdOutcome()],
        };
      },
      pause: async () => {
        pauseCount += 1;
        return view("paused", [{ start: 0, end: 10 }]);
      },
    };
    const queue = queueWith(client, new MemoryFileImportStorage());
    await queue.initialize();
    const job = await queue.enqueue(
      [{ blob: new Blob(["abcdefghij"]), fileName: "finalizing.txt" }],
      { acquisitionChannel: "picker" },
    );
    await finalizeEntered;

    await queue.pause(job.localId);
    expect(queue.getJob(job.localId)?.phase).toBe("finalizing");
    expect(pauseCount).toBe(0);

    releaseFinalize();
    await queue.waitForIdle();
    expect(queue.getJob(job.localId)?.phase).toBe("completed");
  });

  test("rejects an oversized directory before persisting any payload", async () => {
    const storage = new MemoryFileImportStorage();
    const queue = queueWith(unusedClient(), storage);
    await queue.initialize({ autoResume: false });

    await expect(
      queue.enqueue(
        [
          { blob: new Blob(["a"]), fileName: "a.txt", relativePath: "root/a.txt" },
          { blob: new Blob(["b"]), fileName: "b.txt", relativePath: "root/b.txt" },
        ],
        {
          acquisitionChannel: "directory",
          directoryLimits: { maxFiles: 1 },
          autoStart: false,
        },
      ),
    ).rejects.toThrow("file count");
    expect(storage.payloads.size).toBe(0);
    expect(storage.jobs.size).toBe(0);
  });

  test("cancel reaches the remote import and retry rebuilds a cancelled T2 import from persisted bytes", async () => {
    let remoteState: FileImportState = "created";
    let cancelCount = 0;
    let retryCount = 0;
    let enterUpload!: () => void;
    const uploadEntered = new Promise<void>((resolve) => {
      enterUpload = resolve;
    });
    const client: FileImportClient = {
      create: async () => ({
        fileImport: view(remoteState, []),
        uploads: remoteState === "cancelled" ? [] : [capability()],
        idempotentReplay: remoteState === "cancelled",
      }),
      get: async () => view("received", [{ start: 0, end: 10 }]),
      uploadChunk: async (request) => {
        if (retryCount === 0) {
          enterUpload();
          return new Promise((_, reject) => {
            request.signal?.addEventListener("abort", () => reject(request.signal?.reason), {
              once: true,
            });
          });
        }
        return {
          fileImportId: "remote-1",
          fileId: "part-1",
          state: "received",
          receivedBytes: 10,
          expectedSizeBytes: 10,
          receivedRanges: [{ start: 0, end: 10 }],
          complete: true,
          duplicateRange: false,
        };
      },
      finalize: async () => ({
        fileImport: view("completed", [{ start: 0, end: 10 }], [createdOutcome()]),
        outcomes: [createdOutcome()],
      }),
      retry: async () => {
        retryCount += 1;
        remoteState = "receiving";
        return { fileImport: view("receiving", []), uploads: [capability()] };
      },
      pause: async () => view("paused", []),
      cancel: async () => {
        cancelCount += 1;
        remoteState = "cancelled";
        return view("cancelled", []);
      },
    };
    const queue = queueWith(client, new MemoryFileImportStorage());
    await queue.initialize();
    const job = await queue.enqueue([{ blob: new Blob(["abcdefghij"]), fileName: "cancel.txt" }], {
      acquisitionChannel: "picker",
    });
    await uploadEntered;
    await queue.cancel(job.localId);
    await queue.waitForIdle();
    expect(queue.getJob(job.localId)?.phase).toBe("cancelled");
    expect(cancelCount).toBe(1);

    await queue.retry(job.localId);
    await queue.waitForIdle();
    expect(retryCount).toBe(1);
    expect(queue.getJob(job.localId)?.phase).toBe("completed");
  });
});

function queueWith(client: FileImportClient, storage: MemoryFileImportStorage) {
  let id = 0;
  return new FileImportQueue({
    client,
    storage,
    now: () => timestamp,
    idGenerator: () => `local-${++id}`,
    chunkSizeBytes: 3,
    processingPollIntervalMs: 1,
  });
}

function capability(): FileUploadCapability {
  return {
    fileId: "part-1",
    capability: "capability-1",
    expiresAt: "2026-07-30T12:00:00.000Z",
  };
}

function view(
  state: FileImportState,
  ranges: Array<{ start: number; end: number }>,
  outcomes?: FileImportOutcome[],
  totalBytes = 10,
): FileImportView {
  const receivedBytes = ranges.reduce((total, range) => total + range.end - range.start, 0);
  const part: FileImportPartView = {
    id: "part-1",
    ordinal: 0,
    state:
      state === "completed"
        ? "installed"
        : receivedBytes === totalBytes
          ? "received"
          : receivedBytes > 0
            ? "receiving"
            : "pending",
    fileName: totalBytes === 0 ? "empty.txt" : "file.txt",
    expectedSizeBytes: totalBytes,
    receivedBytes,
    verifiedBytes: state === "completed" ? totalBytes : 0,
    receivedRanges: ranges,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  return {
    id: "remote-1",
    correlationId: "correlation-1",
    acquisitionChannel: "picker",
    mode: "managed_copy",
    state,
    trustLevel: "user",
    sensitivity: "internal",
    partCount: 1,
    totalBytes,
    receivedBytes,
    verifiedBytes: state === "completed" ? totalBytes : 0,
    reservedBytes: state === "completed" ? 0 : totalBytes,
    sourceReady: state === "completed",
    outcomes,
    createdAt: timestamp,
    updatedAt: timestamp,
    parts: [part],
  };
}

function createdOutcome(): FileImportOutcome {
  return {
    blob: "created",
    source: "created",
    presentation: "not_requested",
    sourceItemId: "source-created",
    sourceRevisionId: "revision-created",
    objectId: "object-created",
    blobSha256: "b".repeat(64),
  };
}

function unusedClient(): FileImportClient {
  const unused = async (): Promise<never> => {
    throw new Error("Unexpected client call.");
  };
  return {
    create: unused,
    get: unused,
    uploadChunk: unused,
    finalize: unused,
    retry: unused,
    pause: unused,
    cancel: unused,
  };
}
