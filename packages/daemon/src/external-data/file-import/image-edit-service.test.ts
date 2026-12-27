import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Database } from "bun:sqlite";
import {
  IMAGE_EDIT_DOCUMENT_MEDIA_TYPE,
  type CreateSavedImageEditRequest,
  type ImageEditDocumentV1,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../../db/schema";
import { createExternalDataActions } from "../actions";
import { createExternalDataAudit } from "../audit";
import { createContentStore } from "../content-store";
import { createBlobGarbageCollector } from "../lifecycle/gc";
import { createSourceRevisionContentViews } from "../source-revision-content";
import { createFileImportService, type FileImportActor } from "./service";

const roots: string[] = [];
const actor: FileImportActor = { kind: "user", id: "image-editor-test" };

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("atomic saved image edits", () => {
  test("rejects saved-edit intent through the generic service before its larger file limits apply", async () => {
    const harness = await fixture();
    await expect(
      harness.service.create(
        {
          idempotencyKey: "generic-image-edit-bypass",
          acquisitionChannel: "agent",
          targetSourceItemId: "source-bypass",
          files: [
            { fileName: "flattened.png", sizeBytes: 1, declaredMediaType: "image/png" },
            {
              fileName: "edit.json",
              sizeBytes: 16 * 1024 * 1024 + 1,
              declaredMediaType: IMAGE_EDIT_DOCUMENT_MEDIA_TYPE,
            },
          ],
          imageEdit: {
            expectedParentRevisionId: "revision-parent",
            documentBaseRevisionId: "revision-base",
            basePrimaryResourceId: "resource-base",
            saveMode: "update_source",
          },
        },
        actor,
      ),
    ).rejects.toMatchObject({
      status: 400,
      message: "Saved image edits must use the dedicated image-edit protocol.",
    });
    expect(count(harness.db, "file_imports")).toBe(0);
  });

  test("retains the parent, publishes only the flattened PNG, and keeps the document private", async () => {
    const ready: string[] = [];
    const harness = await fixture((event) => {
      ready.push(event.sourceRevisionId);
      return Promise.resolve();
    });
    const base = await importBase(harness, png(8, 6));
    const request = editRequest(base.sourceItemId, base.sourceRevisionId, base.resourceId, 5, 4);
    const document = editDocument(base.sourceRevisionId, base.resourceId, 8, 6, 5, 4);
    const created = await stageEdit(harness, request, png(5, 4), document);
    const finalized = await harness.service.finalizeSavedImageEdit(created.imageEditId, actor);
    const replay = await harness.service.createSavedImageEdit(request, actor);
    expect(replay).toMatchObject({ imageEditId: created.imageEditId, idempotentReplay: true });
    expect(replay.uploads).toEqual([]);

    expect(finalized.imageEdit).toMatchObject({
      sourceItemId: base.sourceItemId,
      parentRevisionId: base.sourceRevisionId,
      documentBaseRevisionId: base.sourceRevisionId,
      baseResourceId: base.resourceId,
      saveMode: "update_source",
      editorVersion: "editor-test/1.0",
    });
    expect(finalized.content.item.currentRevisionId).toBe(finalized.content.revision.id);
    expect(finalized.content.resources).toHaveLength(1);
    expect(finalized.content.resources[0]).toMatchObject({
      role: "primary",
      detectedMediaType: "image/png",
    });
    expect(finalized.content.resources[0]?.blobSha256).not.toBe(
      finalized.imageEdit.editDocumentBlobSha256,
    );
    expect(
      createSourceRevisionContentViews(harness.db).get(finalized.content.revision.id),
    ).not.toHaveProperty("imageEdit");
    expect(
      (
        harness.db.prepare("SELECT count(*) AS count FROM source_revisions").get() as {
          count: number;
        }
      ).count,
    ).toBe(2);
    expect(
      harness.db.prepare("SELECT id FROM source_revisions WHERE id = ?").get(base.sourceRevisionId),
    ).toBeTruthy();
    const storedDocument = harness.service.getSavedImageEditDocument(finalized.content.revision.id);
    expect(JSON.parse(await readFile(storedDocument.path, "utf8"))).toEqual(document);
    const collector = createBlobGarbageCollector({
      db: harness.db,
      contentStore: harness.contentStore,
      now: () => "2026-08-02T08:00:00.000Z",
      quarantineRoot: join(harness.root, "quarantine"),
      blobGraceDays: 0,
    });
    expect(
      collector.eligible("2026-08-02T08:00:00.000Z").map((candidate) => candidate.sha256),
    ).not.toContain(finalized.imageEdit.editDocumentBlobSha256);

    harness.db
      .prepare(
        "INSERT INTO context_packages (id, scope_json, objective, package_json, token_estimate, created_at) VALUES ('image-package', '{}', 'inspect', '{}', 1, ?)",
      )
      .run(harness.now());
    const actions = createExternalDataActions({
      db: harness.db,
      contentStore: harness.contentStore,
      hostId: "main-test",
      now: harness.now,
      assertLocalWritable: () => undefined,
      assertLocalPathApproved: () => undefined,
    });
    const contextResources = actions.addContextPackageResources("image-package", {
      sourceItemIds: [base.sourceItemId],
    });
    expect(contextResources).toHaveLength(1);
    expect(contextResources[0]?.blobSha256).toBe(finalized.content.resources[0]?.blobSha256);
    expect(contextResources[0]?.blobSha256).not.toBe(finalized.imageEdit.editDocumentBlobSha256);
    expect(ready).toContain(finalized.content.revision.id);
    expect(harness.audit.list({ action: "image-edit.save" })[0]).toMatchObject({
      sourceRevisionId: finalized.content.revision.id,
      actorId: actor.id,
    });
  });

  test("returns a conflict without overwriting a concurrently advanced source", async () => {
    const harness = await fixture();
    const base = await importBase(harness, png(10, 10));
    const first = await stageEdit(
      harness,
      editRequest(base.sourceItemId, base.sourceRevisionId, base.resourceId, 10, 10, "first"),
      png(10, 10, 1),
      editDocument(base.sourceRevisionId, base.resourceId, 10, 10, 10, 10),
    );
    const winner = await stageEdit(
      harness,
      editRequest(base.sourceItemId, base.sourceRevisionId, base.resourceId, 10, 10, "winner"),
      png(10, 10, 2),
      editDocument(base.sourceRevisionId, base.resourceId, 10, 10, 10, 10),
    );
    const winning = await harness.service.finalizeSavedImageEdit(winner.imageEditId, actor);
    const revisionCount = count(harness.db, "source_revisions");
    await expect(
      harness.service.finalizeSavedImageEdit(first.imageEditId, actor),
    ).rejects.toMatchObject({
      status: 409,
    });
    expect(currentRevision(harness.db, base.sourceItemId)).toBe(winning.content.revision.id);
    expect(count(harness.db, "source_revisions")).toBe(revisionCount);
    expect(count(harness.db, "source_image_edits")).toBe(1);
  });

  test("re-edits the current parent while retaining the original editable document base", async () => {
    const harness = await fixture();
    const base = await importBase(harness, png(12, 9));
    const first = await stageEdit(
      harness,
      editRequest(base.sourceItemId, base.sourceRevisionId, base.resourceId, 12, 9, "layers-1"),
      png(12, 9, 6),
      editDocument(base.sourceRevisionId, base.resourceId, 12, 9, 12, 9),
    );
    const savedFirst = await harness.service.finalizeSavedImageEdit(first.imageEditId, actor);
    const secondRequest = editRequest(
      base.sourceItemId,
      savedFirst.content.revision.id,
      base.resourceId,
      12,
      9,
      "layers-2",
    );
    secondRequest.documentBaseRevisionId = base.sourceRevisionId;
    const second = await stageEdit(
      harness,
      secondRequest,
      png(12, 9, 7),
      editDocument(base.sourceRevisionId, base.resourceId, 12, 9, 12, 9),
    );
    const savedSecond = await harness.service.finalizeSavedImageEdit(second.imageEditId, actor);
    expect(savedSecond.imageEdit).toMatchObject({
      parentRevisionId: savedFirst.content.revision.id,
      documentBaseRevisionId: base.sourceRevisionId,
      baseResourceId: base.resourceId,
    });
    expect(count(harness.db, "source_revisions")).toBe(3);
    expect(count(harness.db, "source_image_edits")).toBe(2);
  });

  test("rolls back revision, lineage, and pointer when the atomic advance fails", async () => {
    const harness = await fixture();
    const base = await importBase(harness, png(6, 4));
    const staged = await stageEdit(
      harness,
      editRequest(base.sourceItemId, base.sourceRevisionId, base.resourceId, 6, 4),
      png(6, 4, 3),
      editDocument(base.sourceRevisionId, base.resourceId, 6, 4, 6, 4),
    );
    harness.db.exec(`
      CREATE TRIGGER fail_saved_image_edit_pointer
      BEFORE UPDATE OF current_revision_id ON source_items
      WHEN OLD.id = '${base.sourceItemId}'
      BEGIN SELECT RAISE(ABORT, 'injected pointer failure'); END;
    `);
    await expect(
      harness.service.finalizeSavedImageEdit(staged.imageEditId, actor),
    ).rejects.toThrow();
    expect(currentRevision(harness.db, base.sourceItemId)).toBe(base.sourceRevisionId);
    expect(count(harness.db, "source_revisions")).toBe(1);
    expect(count(harness.db, "source_image_edits")).toBe(0);
    expect(count(harness.db, "source_revision_resources")).toBe(1);
  });

  test("creates a managed copy from a stale pinned parent and preserves its exact lineage", async () => {
    const harness = await fixture();
    const base = await importBase(harness, png(7, 5));
    const currentEdit = await stageEdit(
      harness,
      editRequest(base.sourceItemId, base.sourceRevisionId, base.resourceId, 7, 5, "advance"),
      png(7, 5, 4),
      editDocument(base.sourceRevisionId, base.resourceId, 7, 5, 7, 5),
    );
    await harness.service.finalizeSavedImageEdit(currentEdit.imageEditId, actor);
    const copyRequest = editRequest(
      base.sourceItemId,
      base.sourceRevisionId,
      base.resourceId,
      7,
      5,
      "copy",
    );
    copyRequest.saveMode = "create_copy";
    const copy = await stageEdit(
      harness,
      copyRequest,
      png(7, 5, 5),
      editDocument(base.sourceRevisionId, base.resourceId, 7, 5, 7, 5),
    );
    const finalized = await harness.service.finalizeSavedImageEdit(copy.imageEditId, actor);
    expect(finalized.content.item.id).not.toBe(base.sourceItemId);
    expect(finalized.outcome).toMatchObject({
      source: "created",
      sourceItemId: finalized.content.item.id,
      sourceRevisionId: finalized.content.revision.id,
    });
    expect(finalized.outcome.objectId).toBeTruthy();
    expect(finalized.imageEdit).toMatchObject({
      parentRevisionId: base.sourceRevisionId,
      documentBaseRevisionId: base.sourceRevisionId,
      baseResourceId: base.resourceId,
      saveMode: "create_copy",
    });
  });

  test("validates JPEG edit geometry on EXIF-oriented display axes", async () => {
    const harness = await fixture();
    const base = await importBase(harness, jpegWithExifOrientation(6, 8, 6), {
      fileName: "portrait.jpg",
      declaredMediaType: "image/jpeg",
    });
    const staged = await stageEdit(
      harness,
      editRequest(base.sourceItemId, base.sourceRevisionId, base.resourceId, 8, 6, "exif-edit"),
      png(8, 6),
      editDocument(base.sourceRevisionId, base.resourceId, 8, 6, 8, 6),
    );
    const finalized = await harness.service.finalizeSavedImageEdit(staged.imageEditId, actor);
    expect(finalized.imageEdit).toMatchObject({
      documentBaseRevisionId: base.sourceRevisionId,
      baseResourceId: base.resourceId,
    });
  });
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture(
  onSourceReady?: Parameters<typeof createFileImportService>[0]["onSourceReady"],
) {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-image-edit-"));
  roots.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const now = () => "2026-08-01T08:00:00.000Z";
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "main-test",
    now,
  });
  const audit = createExternalDataAudit({ db, hostId: "main-test", now });
  const service = createFileImportService({
    db,
    contentStore,
    stagingRoot: join(root, "staging"),
    hostId: "main-test",
    now,
    assertLocalWritable: () => undefined,
    recordAudit: audit.record,
    onSourceReady,
    limits: { minFreeBytes: 0 },
  });
  await service.initialize();
  return { root, db, now, contentStore, audit, service };
}

async function importBase(
  harness: Fixture,
  bytes: Buffer,
  {
    fileName = "photo.png",
    declaredMediaType = "image/png",
  }: { fileName?: string; declaredMediaType?: string } = {},
) {
  const created = await harness.service.create(
    {
      idempotencyKey: `base-${sha256(bytes)}`,
      acquisitionChannel: "picker",
      files: [
        {
          fileName,
          sizeBytes: bytes.byteLength,
          declaredMediaType,
        },
      ],
      distinctSource: true,
    },
    actor,
  );
  await upload(
    harness,
    created.fileImport.id,
    created.fileImport.parts[0]!.id,
    created.uploads[0]!,
    bytes,
  );
  const finalized = await harness.service.finalize(created.fileImport.id, actor);
  return {
    sourceItemId: finalized.outcomes[0]!.sourceItemId,
    sourceRevisionId: finalized.outcomes[0]!.sourceRevisionId,
    resourceId: String(
      (
        harness.db
          .prepare("SELECT id FROM source_revision_resources WHERE source_revision_id = ?")
          .get(finalized.outcomes[0]!.sourceRevisionId) as { id: unknown }
      ).id,
    ),
  };
}

async function stageEdit(
  harness: Fixture,
  request: CreateSavedImageEditRequest,
  rendered: Buffer,
  document: ImageEditDocumentV1,
) {
  const documentBytes = Buffer.from(JSON.stringify(document));
  request.rendered.sizeBytes = rendered.byteLength;
  request.rendered.sha256 = sha256(rendered);
  request.editDocument.sizeBytes = documentBytes.byteLength;
  request.editDocument.sha256 = sha256(documentBytes);
  const created = await harness.service.createSavedImageEdit(request, actor);
  for (const part of created.fileImport.parts) {
    const capability = created.uploads.find((upload) => upload.fileId === part.id)!;
    await upload(
      harness,
      created.imageEditId,
      part.id,
      capability,
      part.ordinal === 0 ? rendered : documentBytes,
    );
  }
  return created;
}

async function upload(
  harness: Fixture,
  importId: string,
  fileId: string,
  capability: { capability: string },
  bytes: Buffer,
) {
  await harness.service.putContent({
    importId,
    fileId,
    actor,
    capability: capability.capability,
    range: { start: 0, end: bytes.byteLength },
    contentLength: bytes.byteLength,
    stream: Readable.from([bytes]),
  });
}

function editRequest(
  sourceItemId: string,
  parentRevisionId: string,
  baseResourceId: string,
  width: number,
  height: number,
  key = "edit",
): CreateSavedImageEditRequest {
  return {
    idempotencyKey: key,
    sourceItemId,
    expectedParentRevisionId: parentRevisionId,
    documentBaseRevisionId: parentRevisionId,
    basePrimaryResourceId: baseResourceId,
    rendered: { fileName: "photo.png", mediaType: "image/png", sizeBytes: width * height },
    editDocument: {
      fileName: "photo.image-edit.json",
      mediaType: IMAGE_EDIT_DOCUMENT_MEDIA_TYPE,
      sizeBytes: 1,
    },
  };
}

function editDocument(
  baseRevisionId: string,
  baseResourceId: string,
  baseWidth: number,
  baseHeight: number,
  width: number,
  height: number,
): ImageEditDocumentV1 {
  return {
    schemaVersion: 1,
    editorVersion: "editor-test/1.0",
    base: {
      sourceRevisionId: baseRevisionId,
      resourceId: baseResourceId,
      transform: {
        x: 0,
        y: 0,
        width,
        height,
        rotation: 0,
        flipX: false,
        flipY: false,
        crop:
          width === baseWidth && height === baseHeight
            ? null
            : { left: 0, top: 0, right: baseWidth - width, bottom: baseHeight - height },
      },
    },
    canvas: { width, height },
    shapes: [
      {
        id: "redaction-1",
        type: "geo",
        geo: "rectangle",
        purpose: "redaction",
        x: 1,
        y: 1,
        width: 2,
        height: 1,
        rotation: 0,
        style: {
          kind: "solid",
          color: "#000000",
          fillColor: "#000000",
          opacity: 1,
          strokeWidth: 0,
        },
      },
    ],
  };
}

function png(width: number, height: number, marker = 0) {
  const bytes = Buffer.from("89504e470d0a1a0a0000000d4948445200000000000000000806000000", "hex");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return Buffer.concat([bytes, Buffer.from([marker])]);
}

function jpegWithExifOrientation(width: number, height: number, orientation: number) {
  const exif = Buffer.alloc(32);
  exif.write("Exif\0\0", 0, "binary");
  exif.write("II", 6, "ascii");
  exif.writeUInt16LE(42, 8);
  exif.writeUInt32LE(8, 10);
  exif.writeUInt16LE(1, 14);
  exif.writeUInt16LE(0x0112, 16);
  exif.writeUInt16LE(3, 18);
  exif.writeUInt32LE(1, 20);
  exif.writeUInt16LE(orientation, 24);
  exif.writeUInt32LE(0, 28);
  const app1 = Buffer.alloc(4);
  app1.set([0xff, 0xe1], 0);
  app1.writeUInt16BE(exif.length + 2, 2);
  const sof = Buffer.alloc(19);
  sof.set([0xff, 0xc0], 0);
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, exif, sof, Buffer.from([0xff, 0xd9])]);
}

function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

function count(db: Database, table: string) {
  return Number(
    (db.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number }).count,
  );
}

function currentRevision(db: Database, sourceItemId: string) {
  return String(
    (
      db.prepare("SELECT current_revision_id FROM source_items WHERE id = ?").get(sourceItemId) as {
        current_revision_id: unknown;
      }
    ).current_revision_id,
  );
}
