import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Database } from "bun:sqlite";
import type { CreateFileImportRequest } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../../db/schema";
import { createExternalDataAudit } from "../audit";
import { createContentStore } from "../content-store";
import { createFileImportService, type FileImportActor } from "./service";

const temporaryDirectories: string[] = [];
const actor: FileImportActor = { kind: "user", id: "control-app-test" };

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("persistent file import service", () => {
  test("persists exact ranges, verifies duplicate retries, and atomically exposes ready source data", async () => {
    const harness = await createHarness();
    const bytes = Buffer.from("hello world");
    const importRequest = request("upload-key-secret", "note.txt", bytes);
    const created = await harness.service.create(importRequest, actor);
    const replay = await harness.service.create(importRequest, actor);
    expect(replay).toMatchObject({
      idempotentReplay: true,
      fileImport: { id: created.fileImport.id },
    });
    expect(replay.uploads).toHaveLength(1);
    const file = created.fileImport.parts[0];
    const upload = replay.uploads[0];
    await expect(
      harness.service.putContent({
        importId: created.fileImport.id,
        fileId: file.id,
        actor,
        capability: created.uploads[0].capability,
        range: { start: 6, end: 11 },
        contentLength: 5,
        stream: Readable.from([bytes.subarray(6)]),
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      harness.service.putContent({
        importId: created.fileImport.id,
        fileId: file.id,
        actor,
        capability: "not-the-capability",
        range: { start: 6, end: 11 },
        contentLength: 5,
        stream: Readable.from([bytes.subarray(6)]),
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(() =>
      harness.service.get(created.fileImport.id, { kind: "user", id: "another-actor" }),
    ).toThrow("another actor");

    const tail = await harness.service.putContent({
      importId: created.fileImport.id,
      fileId: file.id,
      actor,
      capability: upload.capability,
      range: { start: 6, end: 11 },
      contentLength: 5,
      stream: Readable.from([bytes.subarray(6)]),
    });
    expect(tail.receivedRanges).toEqual([{ start: 6, end: 11 }]);
    expect(tail.complete).toBe(false);

    const duplicate = await harness.service.putContent({
      importId: created.fileImport.id,
      fileId: file.id,
      actor,
      capability: upload.capability,
      range: { start: 6, end: 11 },
      contentLength: 5,
      stream: Readable.from([bytes.subarray(6)]),
    });
    expect(duplicate.duplicateRange).toBe(true);
    expect(duplicate.receivedBytes).toBe(5);

    await expect(
      harness.service.putContent({
        importId: created.fileImport.id,
        fileId: file.id,
        actor,
        capability: upload.capability,
        range: { start: 4, end: 8 },
        contentLength: 4,
        stream: Readable.from([bytes.subarray(4, 8)]),
      }),
    ).rejects.toMatchObject({ status: 409 });

    const completedRange = await harness.service.putContent({
      importId: created.fileImport.id,
      fileId: file.id,
      actor,
      capability: upload.capability,
      range: { start: 0, end: 6 },
      contentLength: 6,
      stream: Readable.from([bytes.subarray(0, 6)]),
    });
    expect(completedRange.receivedRanges).toEqual([{ start: 0, end: 11 }]);
    expect(completedRange.complete).toBe(true);

    const finalized = await harness.service.finalize(created.fileImport.id, actor);
    expect(finalized.fileImport).toMatchObject({
      state: "completed",
      sourceReady: true,
      receivedBytes: bytes.length,
      verifiedBytes: bytes.length,
      reservedBytes: 0,
    });
    expect(finalized.outcomes[0]).toMatchObject({
      blob: "created",
      source: "created",
      presentation: "not_requested",
      blobSha256: sha256(bytes),
    });
    expect(await readFile(harness.contentStore.blobPath(finalized.outcomes[0].blobSha256))).toEqual(
      bytes,
    );
    expect(count(harness.db, "content_blobs")).toBe(1);
    expect(count(harness.db, "source_revision_resources")).toBe(1);
    expect(count(harness.db, "objects")).toBe(1);
    expect(await readdir(harness.stagingRoot)).toEqual([]);

    const stored = JSON.stringify(
      harness.db.prepare("SELECT * FROM file_imports WHERE id = ?").get(created.fileImport.id),
    );
    expect(stored).not.toContain("upload-key-secret");
    expect(stored).toContain(sha256(`${actor.kind}\0${actor.id}\0upload-key-secret`));
    expect(
      harness.db
        .prepare(
          "SELECT kind, credential_binding_ref FROM data_connections WHERE id = 'system:uploads'",
        )
        .get(),
    ).toEqual({ kind: "uploads", credential_binding_ref: null });
    expect(
      JSON.parse(
        String(
          (
            harness.db
              .prepare(
                "SELECT detail_json FROM external_data_audit WHERE action = 'file-import.complete' LIMIT 1",
              )
              .get() as { detail_json: string }
          ).detail_json,
        ),
      ),
    ).toMatchObject({ correlationId: created.fileImport.correlationId });
  });

  test("replays one semantic idempotent result without storing the raw key and supports empty files", async () => {
    const harness = await createHarness();
    const empty = Buffer.alloc(0);
    const input = request("one-time-browser-key", "empty.txt", empty);
    const first = await harness.service.create(input, actor);
    const replay = await harness.service.create(input, actor);
    expect(replay).toMatchObject({
      idempotentReplay: true,
      fileImport: { id: first.fileImport.id },
      uploads: [],
    });
    expect(count(harness.db, "file_imports")).toBe(1);
    await expect(
      harness.service.create(
        { ...input, files: [{ fileName: "changed.txt", sizeBytes: 0 }] },
        actor,
      ),
    ).rejects.toMatchObject({ status: 409 });
    const finalized = await harness.service.finalize(first.fileImport.id, actor);
    expect(finalized.outcomes[0]).toMatchObject({
      blobSha256: sha256(empty),
      source: "created",
    });
    expect(JSON.stringify(harness.db.prepare("SELECT * FROM file_imports").all())).not.toContain(
      "one-time-browser-key",
    );
  });

  test("concurrent idempotent creation converges with only the latest capability usable", async () => {
    const harness = await createHarness();
    const bytes = Buffer.from("two callers");
    const input = request("concurrent-create", "shared.txt", bytes);
    const [left, right] = await Promise.all([
      harness.service.create(input, actor),
      harness.service.create(input, actor),
    ]);
    expect(left.fileImport.id).toBe(right.fileImport.id);
    expect(count(harness.db, "file_imports")).toBe(1);
    const fileId = left.fileImport.parts[0].id;
    const stored = harness.db
      .prepare("SELECT upload_capability_digest FROM file_import_parts WHERE id = ?")
      .get(fileId) as { upload_capability_digest: string };
    const candidates = [left.uploads[0], right.uploads[0]];
    const active = candidates.find(
      (candidate) => sha256(Buffer.from(candidate.capability)) === stored.upload_capability_digest,
    )!;
    const revoked = candidates.find((candidate) => candidate !== active)!;
    await expect(
      harness.service.putContent({
        importId: left.fileImport.id,
        fileId,
        actor,
        capability: revoked.capability,
        range: { start: 0, end: 4 },
        contentLength: 4,
        stream: Readable.from([bytes.subarray(0, 4)]),
      }),
    ).rejects.toMatchObject({ status: 403 });
    await harness.service.putContent({
      importId: left.fileImport.id,
      fileId,
      actor,
      capability: active.capability,
      range: { start: 0, end: bytes.length },
      contentLength: bytes.length,
      stream: Readable.from([bytes]),
    });
    expect((await harness.service.finalize(left.fileImport.id, actor)).fileImport.state).toBe(
      "completed",
    );
  });

  test("serializes distinct concurrent creates at the reservation quota", async () => {
    const harness = await createHarness({ maxConcurrentImports: 1 });
    const [left, right] = await Promise.allSettled([
      harness.service.create(request("quota-left", "left.txt", Buffer.from("left")), actor),
      harness.service.create(request("quota-right", "right.txt", Buffer.from("right")), actor),
    ]);
    const fulfilled = [left, right].filter(
      (
        result,
      ): result is PromiseFulfilledResult<Awaited<ReturnType<typeof harness.service.create>>> =>
        result.status === "fulfilled",
    );
    const rejected = [left, right].filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({ status: 429 });
    expect(count(harness.db, "file_imports")).toBe(1);
  });

  test("separates physical blob reuse from exact logical source compatibility", async () => {
    const harness = await createHarness();
    const bytes = Buffer.from("same bytes everywhere");
    const first = await importFile(harness, request("first", "report.txt", bytes), bytes);
    const compatible = await importFile(harness, request("second", "report.txt", bytes), bytes);
    const differentAlias = await importFile(harness, request("third", "renamed.txt", bytes), bytes);
    const differentSensitivity = await importFile(
      harness,
      request("fourth", "report.txt", bytes, { sensitivity: "confidential" }),
      bytes,
    );
    const explicitDistinct = await importFile(
      harness,
      request("fifth", "report.txt", bytes, { distinctSource: true }),
      bytes,
    );
    const ambiguous = await importFile(harness, request("sixth", "report.txt", bytes), bytes);

    expect(first.outcomes[0]).toMatchObject({ blob: "created", source: "created" });
    expect(compatible.outcomes[0]).toMatchObject({ blob: "reused", source: "reused" });
    expect(compatible.outcomes[0].sourceItemId).toBe(first.outcomes[0].sourceItemId);
    expect(differentAlias.outcomes[0]).toMatchObject({ blob: "reused", source: "created" });
    expect(differentSensitivity.outcomes[0]).toMatchObject({
      blob: "reused",
      source: "created",
    });
    expect(explicitDistinct.outcomes[0]).toMatchObject({
      blob: "reused",
      source: "created",
    });
    expect(ambiguous.outcomes[0]).toMatchObject({ blob: "reused", source: "created" });
    expect(count(harness.db, "content_blobs")).toBe(1);
    expect(count(harness.db, "source_items")).toBe(5);
  });

  test("places atomically and reports an existing visible presentation independently", async () => {
    const harness = await createHarness();
    harness.db
      .prepare(
        "INSERT INTO canvases (id, title, created_at, updated_at, revision) VALUES ('canvas-1', 'Files', ?, ?, 0)",
      )
      .run(harness.now(), harness.now());
    const bytes = Buffer.from("canvas bytes");
    const first = await importFile(
      harness,
      request("canvas-first", "canvas.txt", bytes, {
        canvasId: "canvas-1",
        position: { x: 44, y: 55 },
      }),
      bytes,
    );
    expect(first.outcomes[0]).toMatchObject({
      source: "created",
      presentation: "created",
    });
    const second = await importFile(
      harness,
      request("canvas-second", "canvas.txt", bytes, {
        canvasId: "canvas-1",
        position: { x: 900, y: 900 },
      }),
      bytes,
    );
    expect(second.outcomes[0]).toMatchObject({
      source: "reused",
      presentation: "already_on_canvas",
      presentationId: first.outcomes[0].presentationId,
    });
    expect(count(harness.db, "objects")).toBe(1);
    expect(count(harness.db, "presentations")).toBe(1);
    expect(harness.db.prepare("SELECT x, y FROM presentations LIMIT 1").get()).toEqual({
      x: 44,
      y: 55,
    });
  });

  test("sizes raster presentations from bounded intrinsic dimensions", async () => {
    const harness = await createHarness();
    harness.db
      .prepare(
        "INSERT INTO canvases (id, title, created_at, updated_at, revision) VALUES ('canvas-1', 'Images', ?, ?, 0)",
      )
      .run(harness.now(), harness.now());
    const bytes = Buffer.from("89504e470d0a1a0a0000000d49484452000004b0000003200806000000", "hex");

    await importFile(
      harness,
      request("canvas-image", "reference.png", bytes, {
        canvasId: "canvas-1",
        position: { x: 44, y: 55 },
      }),
      bytes,
    );

    expect(
      harness.db.prepare("SELECT x, y, width, height FROM presentations LIMIT 1").get(),
    ).toEqual({
      x: 44,
      y: 55,
      width: 520,
      height: 347,
    });
    const object = harness.db.prepare("SELECT metadata_json FROM objects LIMIT 1").get() as {
      metadata_json: string;
    };
    expect(JSON.parse(object.metadata_json)).toMatchObject({
      mediaType: "image/png",
      pixelWidth: 1200,
      pixelHeight: 800,
    });
  });

  test("isolates and audits a deduplicated post-commit source-ready callback failure", async () => {
    let callbackCount = 0;
    const harness = await createHarness({}, async (event) => {
      callbackCount += 1;
      expect(event.resources[0]).toMatchObject({
        role: "primary",
        fileName: "callback.txt",
      });
      throw new Error("processor failed at /private/staging/output");
    });
    const bytes = Buffer.from("callback bytes");
    const first = await importFile(
      harness,
      request("callback-first", "callback.txt", bytes),
      bytes,
    );
    expect(first.fileImport).toMatchObject({ state: "completed", sourceReady: true });
    const replay = await importFile(
      harness,
      request("callback-second", "callback.txt", bytes),
      bytes,
    );
    expect(replay.outcomes[0].sourceRevisionId).toBe(first.outcomes[0].sourceRevisionId);
    expect(callbackCount).toBe(1);
    const audit = harness.db
      .prepare(
        "SELECT outcome, detail_json FROM external_data_audit WHERE action = 'file-import.source-ready-hook'",
      )
      .get() as { outcome: string; detail_json: string };
    expect(audit.outcome).toBe("failed");
    expect(audit.detail_json).not.toContain("/private/staging");
  });

  test("concurrent identical finalizers converge on one CAS blob and one compatible source", async () => {
    const harness = await createHarness();
    const bytes = Buffer.alloc(256 * 1024, 0x5a);
    const left = await prepareUploaded(harness, request("left", "concurrent.bin", bytes), bytes);
    const right = await prepareUploaded(harness, request("right", "concurrent.bin", bytes), bytes);
    const [leftResult, rightResult] = await Promise.all([
      harness.service.finalize(left.fileImport.id, actor),
      harness.service.finalize(right.fileImport.id, actor),
    ]);
    expect(new Set([leftResult.outcomes[0].blob, rightResult.outcomes[0].blob])).toEqual(
      new Set(["created", "reused"]),
    );
    expect(
      new Set([leftResult.outcomes[0].sourceItemId, rightResult.outcomes[0].sourceItemId]).size,
    ).toBe(1);
    expect(count(harness.db, "content_blobs")).toBe(1);
    expect(count(harness.db, "source_items")).toBe(1);
  });

  test("targeted equal bytes reuse a revision and changed bytes append one immutable revision", async () => {
    const harness = await createHarness();
    const firstBytes = Buffer.from("revision one");
    const first = await importFile(
      harness,
      request("initial", "revision.txt", firstBytes),
      firstBytes,
    );
    const sourceItemId = first.outcomes[0].sourceItemId;

    const equal = await importFile(
      harness,
      request("equal", "revision.txt", firstBytes, { targetSourceItemId: sourceItemId }),
      firstBytes,
    );
    expect(equal.outcomes[0]).toMatchObject({ source: "reused", sourceItemId });
    expect(count(harness.db, "source_revisions")).toBe(1);

    const secondBytes = Buffer.from("revision two");
    const revised = await importFile(
      harness,
      request("changed", "revision.txt", secondBytes, { targetSourceItemId: sourceItemId }),
      secondBytes,
    );
    expect(revised.outcomes[0]).toMatchObject({ source: "revised", sourceItemId });
    expect(revised.outcomes[0].sourceRevisionId).not.toBe(first.outcomes[0].sourceRevisionId);
    expect(count(harness.db, "source_revisions")).toBe(2);
    expect(
      harness.db
        .prepare("SELECT current_revision_id FROM source_items WHERE id = ?")
        .get(sourceItemId),
    ).toEqual({ current_revision_id: revised.outcomes[0].sourceRevisionId });
  });

  test("recovers a partial upload after restart and supports cancel then clean restart", async () => {
    const harness = await createHarness();
    const bytes = Buffer.from("restartable payload");
    const created = await harness.service.create(request("restart", "resume.txt", bytes), actor);
    const file = created.fileImport.parts[0];
    await harness.service.putContent({
      importId: created.fileImport.id,
      fileId: file.id,
      actor,
      capability: created.uploads[0].capability,
      range: { start: 0, end: 5 },
      contentLength: 5,
      stream: Readable.from([bytes.subarray(0, 5)]),
    });
    expect((await harness.service.pause(created.fileImport.id, actor)).state).toBe("paused");
    expect(harness.service.list(actor).map((fileImport) => fileImport.id)).toContain(
      created.fileImport.id,
    );

    const restarted = createService(harness);
    await restarted.initialize();
    expect(restarted.get(created.fileImport.id, actor).state).toBe("paused");
    const resumed = await restarted.retry(created.fileImport.id, actor);
    await expect(
      restarted.putContent({
        importId: created.fileImport.id,
        fileId: file.id,
        actor,
        capability: created.uploads[0].capability,
        range: { start: 5, end: bytes.length },
        contentLength: bytes.length - 5,
        stream: Readable.from([bytes.subarray(5)]),
      }),
    ).rejects.toMatchObject({ status: 403 });
    await restarted.putContent({
      importId: created.fileImport.id,
      fileId: file.id,
      actor,
      capability: resumed.uploads[0].capability,
      range: { start: 5, end: bytes.length },
      contentLength: bytes.length - 5,
      stream: Readable.from([bytes.subarray(5)]),
    });
    expect((await restarted.finalize(created.fileImport.id, actor)).fileImport.state).toBe(
      "completed",
    );

    const cancelled = await restarted.create(request("cancel", "cancel.txt", bytes), actor);
    await restarted.putContent({
      importId: cancelled.fileImport.id,
      fileId: cancelled.fileImport.parts[0].id,
      actor,
      capability: cancelled.uploads[0].capability,
      range: { start: 0, end: 4 },
      contentLength: 4,
      stream: Readable.from([bytes.subarray(0, 4)]),
    });
    expect((await restarted.cancel(cancelled.fileImport.id, actor)).state).toBe("cancelled");
    expect(await readdir(harness.stagingRoot)).toEqual([]);

    const retried = await restarted.retry(cancelled.fileImport.id, actor);
    expect(retried.uploads).toHaveLength(1);
    await restarted.putContent({
      importId: cancelled.fileImport.id,
      fileId: cancelled.fileImport.parts[0].id,
      actor,
      capability: retried.uploads[0].capability,
      range: { start: 0, end: bytes.length },
      contentLength: bytes.length,
      stream: Readable.from([bytes]),
    });
    expect((await restarted.finalize(cancelled.fileImport.id, actor)).fileImport.state).toBe(
      "completed",
    );
  });

  test("cleans pre-created retry staging when the synchronous database transaction fails", async () => {
    const harness = await createHarness();
    const bytes = Buffer.from("retry transaction");
    const created = await harness.service.create(
      request("retry-rollback", "retry.txt", bytes),
      actor,
    );
    await harness.service.cancel(created.fileImport.id, actor);
    expect(await readdir(harness.stagingRoot)).toEqual([]);
    harness.db.exec(`
      CREATE TRIGGER reject_retry_part_update
      BEFORE UPDATE OF staging_file_id ON file_import_parts
      WHEN NEW.file_import_id = '${created.fileImport.id}'
      BEGIN
        SELECT RAISE(ABORT, 'forced retry failure');
      END
    `);

    await expect(harness.service.retry(created.fileImport.id, actor)).rejects.toThrow(
      "forced retry failure",
    );

    expect(await readdir(harness.stagingRoot)).toEqual([]);
    expect(harness.service.get(created.fileImport.id, actor)).toMatchObject({
      state: "cancelled",
      reservedBytes: 0,
    });
  });

  test("fails hash mismatch without source visibility or durable staging and enforces reservations", async () => {
    const harness = await createHarness({ maxImportBytes: 12, maxFileBytes: 12 });
    const bytes = Buffer.from("hash bytes");
    const created = await harness.service.create(
      request("bad-hash", "bad.txt", bytes, { clientSha256: "0".repeat(64) }),
      actor,
    );
    await uploadCreated(harness.service, created, bytes);
    await expect(harness.service.finalize(created.fileImport.id, actor)).rejects.toMatchObject({
      code: "client_hash_mismatch",
    });
    expect(harness.service.get(created.fileImport.id, actor)).toMatchObject({
      state: "failed",
      sourceReady: false,
      reservedBytes: 0,
      failureCode: "client_hash_mismatch",
    });
    expect(count(harness.db, "source_items")).toBe(0);
    expect(count(harness.db, "content_blobs")).toBe(0);
    expect(await readdir(harness.stagingRoot)).toEqual([]);
    await expect(
      harness.service.create(request("too-large", "large.bin", Buffer.alloc(13)), actor),
    ).rejects.toMatchObject({ status: 413 });
  });

  test("imports a directory as a primary immutable manifest plus managed resources", async () => {
    const harness = await createHarness();
    const left = Buffer.from("left");
    const right = Buffer.from("right");
    const created = await harness.service.create(
      {
        idempotencyKey: "directory",
        acquisitionChannel: "directory",
        files: [
          {
            fileName: "wrong-left-name",
            relativePath: "Folder/left.txt",
            sizeBytes: left.length,
          },
          {
            fileName: "wrong-right-name",
            relativePath: "Folder/right.txt",
            sizeBytes: right.length,
          },
        ],
      },
      actor,
    );
    expect(created.fileImport.parts.map((part) => part.fileName)).toEqual([
      "left.txt",
      "right.txt",
    ]);
    await uploadPart(harness.service, created, 0, left);
    await uploadPart(harness.service, created, 1, right);
    const finalized = await harness.service.finalize(created.fileImport.id, actor);
    expect(finalized.outcomes[0]).toMatchObject({ source: "created" });
    expect(
      harness.db
        .prepare("SELECT role, relative_path FROM source_revision_resources ORDER BY ordinal ASC")
        .all(),
    ).toEqual([
      { role: "primary", relative_path: null },
      { role: "attachment", relative_path: "Folder/left.txt" },
      { role: "attachment", relative_path: "Folder/right.txt" },
    ]);
    expect(count(harness.db, "content_blobs")).toBe(3);

    await expect(
      harness.service.create(
        {
          idempotencyKey: "collision",
          acquisitionChannel: "directory",
          files: [
            { fileName: "A.txt", relativePath: "Folder/A.txt", sizeBytes: 1 },
            { fileName: "a.txt", relativePath: "folder/a.txt", sizeBytes: 1 },
          ],
        },
        actor,
      ),
    ).rejects.toMatchObject({ status: 409 });
  });
});

type Harness = Awaited<ReturnType<typeof createHarness>>;

async function createHarness(
  limits: Record<string, number> = {},
  onSourceReady?: Parameters<typeof createFileImportService>[0]["onSourceReady"],
) {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-file-import-"));
  temporaryDirectories.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const now = () => "2026-07-29T12:00:00.000Z";
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "main-test",
    now,
  });
  const stagingRoot = join(root, "staging");
  const audit = createExternalDataAudit({ db, hostId: "main-test", now });
  const harness = {
    db,
    root,
    now,
    contentStore,
    stagingRoot,
    audit,
    limits,
    onSourceReady,
    service: undefined as unknown as ReturnType<typeof createFileImportService>,
  };
  harness.service = createService(harness);
  await harness.service.initialize();
  return harness;
}

function createService(harness: {
  db: Database;
  contentStore: ReturnType<typeof createContentStore>;
  stagingRoot: string;
  now: () => string;
  audit: ReturnType<typeof createExternalDataAudit>;
  limits: Record<string, number>;
  onSourceReady?: Parameters<typeof createFileImportService>[0]["onSourceReady"];
}) {
  return createFileImportService({
    db: harness.db,
    contentStore: harness.contentStore,
    stagingRoot: harness.stagingRoot,
    hostId: "main-test",
    now: harness.now,
    assertLocalWritable: () => undefined,
    recordAudit: harness.audit.record,
    onSourceReady: harness.onSourceReady,
    limits: { minFreeBytes: 0, ...harness.limits },
  });
}

function request(
  idempotencyKey: string,
  fileName: string,
  bytes: Uint8Array,
  overrides: Partial<CreateFileImportRequest & { clientSha256: string }> = {},
): CreateFileImportRequest {
  const { clientSha256, ...requestOverrides } = overrides;
  return {
    idempotencyKey,
    acquisitionChannel: "picker",
    files: [
      {
        fileName,
        sizeBytes: bytes.byteLength,
        declaredMediaType: "application/octet-stream",
        clientSha256,
      },
    ],
    ...requestOverrides,
  };
}

async function prepareUploaded(
  harness: Harness,
  input: CreateFileImportRequest,
  bytes: Uint8Array,
) {
  const created = await harness.service.create(input, actor);
  await uploadCreated(harness.service, created, bytes);
  return created;
}

async function importFile(harness: Harness, input: CreateFileImportRequest, bytes: Uint8Array) {
  const created = await harness.service.create(input, actor);
  await uploadCreated(harness.service, created, bytes);
  return harness.service.finalize(created.fileImport.id, actor);
}

async function uploadCreated(
  service: ReturnType<typeof createFileImportService>,
  created: Awaited<ReturnType<ReturnType<typeof createFileImportService>["create"]>>,
  bytes: Uint8Array,
) {
  if (bytes.byteLength === 0) return;
  await service.putContent({
    importId: created.fileImport.id,
    fileId: created.fileImport.parts[0].id,
    actor,
    capability: created.uploads[0].capability,
    range: { start: 0, end: bytes.byteLength },
    contentLength: bytes.byteLength,
    stream: Readable.from([bytes]),
  });
}

async function uploadPart(
  service: ReturnType<typeof createFileImportService>,
  created: Awaited<ReturnType<ReturnType<typeof createFileImportService>["create"]>>,
  ordinal: number,
  bytes: Uint8Array,
) {
  const part = created.fileImport.parts[ordinal];
  const upload = created.uploads.find((candidate) => candidate.fileId === part.id)!;
  await service.putContent({
    importId: created.fileImport.id,
    fileId: part.id,
    actor,
    capability: upload.capability,
    range: { start: 0, end: bytes.byteLength },
    contentLength: bytes.byteLength,
    stream: Readable.from([bytes]),
  });
}

function count(db: Database, table: string) {
  return Number(
    (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count,
  );
}

function sha256(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}
