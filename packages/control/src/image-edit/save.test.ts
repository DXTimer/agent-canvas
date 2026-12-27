import { expect, test } from "bun:test";
import type { ImageEditClient } from "./client";
import { editedPngFileName, saveManagedImageEdit } from "./save";

test("uploads the rendered PNG and private edit document before finalizing", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const client = {
    create: async (request: Parameters<ImageEditClient["create"]>[0]) => {
      calls.push({ operation: "create", request });
      return {
        imageEditId: "edit-1",
        fileImport: {
          state: "created",
          parts: [
            { id: "rendered", ordinal: 0, receivedBytes: 0, expectedSizeBytes: 3 },
            { id: "document", ordinal: 1, receivedBytes: 0, expectedSizeBytes: 456 },
          ],
        } as never,
        uploads: [
          { role: "rendered", fileId: "rendered", capability: "cap-1", expiresAt: "later" },
          {
            role: "edit_document",
            fileId: "document",
            capability: "cap-2",
            expiresAt: "later",
          },
        ],
        idempotentReplay: false,
      } as const;
    },
    uploadChunk: async (request: Parameters<ImageEditClient["uploadChunk"]>[0]) => {
      calls.push({ operation: "upload", fileId: request.fileId, type: request.bytes.type });
      return {} as never;
    },
    finalize: async (imageEditId: string) => {
      calls.push({ operation: "finalize", imageEditId });
      return { imageEdit: {}, content: {} } as never;
    },
  } as unknown as ImageEditClient;
  await saveManagedImageEdit({
    client,
    idempotencyKey: "save-1",
    mode: "update_source",
    target: {
      presentationId: "presentation-1",
      title: "Photo",
      sourceItemId: "source-1",
      parentRevisionId: "parent-revision",
      currentRevisionId: "parent-revision",
      revisionPolicy: "follow_current",
      primaryResourceId: "parent-resource",
      primaryUrl: "/primary",
      fileName: "photo.jpeg",
      mediaType: "image/jpeg",
      saveMode: "update_source",
    },
    result: {
      blob: new Blob(["png"], { type: "image/png" }),
      width: 20,
      height: 10,
      document: {
        schemaVersion: 1,
        editorVersion: "test-1",
        base: {
          sourceRevisionId: "base-revision",
          resourceId: "base-resource",
          transform: {
            x: 0,
            y: 0,
            width: 20,
            height: 10,
            rotation: 0,
            flipX: false,
            flipY: false,
            crop: null,
          },
        },
        canvas: { width: 20, height: 10 },
        shapes: [],
      },
    },
  });

  expect(calls.map((call) => call.operation)).toEqual(["create", "upload", "upload", "finalize"]);
  expect(calls[0]?.request).toMatchObject({
    expectedParentRevisionId: "parent-revision",
    documentBaseRevisionId: "base-revision",
    basePrimaryResourceId: "base-resource",
    rendered: { fileName: "photo.edited.png" },
  });
  expect(calls[1]).toMatchObject({ type: "image/png" });
  expect(calls[2]).toMatchObject({ type: "application/vnd.agent-canvas.image-edit+json" });
});

test("rotates failed staging and reuploads with the same idempotent operation", async () => {
  const calls: string[] = [];
  let attempt = 0;
  const result = saveResult();
  const client = {
    create: async () => {
      calls.push("create");
      return attempt === 0
        ? stagedResponse("created", false)
        : { ...stagedResponse("failed", true), uploads: [] };
    },
    retry: async () => {
      calls.push("retry");
      return {
        fileImport: stagedResponse("created", true).fileImport,
        uploads: [
          { fileId: "rendered", capability: "rotated-1", expiresAt: "later" },
          { fileId: "document", capability: "rotated-2", expiresAt: "later" },
        ],
      };
    },
    uploadChunk: async ({ capability }: Parameters<ImageEditClient["uploadChunk"]>[0]) => {
      calls.push(`upload:${capability}`);
      return {} as never;
    },
    finalize: async () => {
      calls.push("finalize");
      if (attempt++ === 0) throw new Error("finalization failed");
      return { imageEdit: {}, content: {} } as never;
    },
  } as unknown as ImageEditClient;
  const input = {
    client,
    idempotencyKey: "stable-key",
    mode: "update_source" as const,
    result,
    target: editTarget(),
  };
  await expect(saveManagedImageEdit(input)).rejects.toThrow("finalization failed");
  await saveManagedImageEdit(input);
  expect(calls).toEqual([
    "create",
    "upload:cap-1",
    "upload:cap-2",
    "finalize",
    "create",
    "retry",
    "upload:rotated-1",
    "upload:rotated-2",
    "finalize",
  ]);
});

test("replays uncertain successful finalization without rotating or reuploading", async () => {
  const calls: string[] = [];
  let finalized = false;
  const client = {
    create: async () => {
      calls.push("create");
      return finalized
        ? {
            ...stagedResponse("completed", true),
            fileImport: {
              ...stagedResponse("completed", true).fileImport,
              parts: stagedResponse("completed", true).fileImport.parts.map((part) => ({
                ...part,
                receivedBytes: part.expectedSizeBytes,
              })),
            },
            uploads: [],
          }
        : stagedResponse("created", false);
    },
    retry: async () => {
      calls.push("retry");
      throw new Error("retry should not run");
    },
    uploadChunk: async () => {
      calls.push("upload");
      return {} as never;
    },
    finalize: async () => {
      calls.push("finalize");
      if (!finalized) {
        finalized = true;
        throw new Error("response lost after commit");
      }
      return { imageEdit: {}, content: {} } as never;
    },
  } as unknown as ImageEditClient;
  const input = {
    client,
    idempotencyKey: "stable-key",
    mode: "update_source" as const,
    result: saveResult(),
    target: editTarget(),
  };
  await expect(saveManagedImageEdit(input)).rejects.toThrow("response lost");
  await saveManagedImageEdit(input);
  expect(calls).toEqual(["create", "upload", "upload", "finalize", "create", "finalize"]);
});

test("keeps edited filenames stable and strips path separators", () => {
  expect(editedPngFileName("photo.edited.png")).toBe("photo.edited.png");
  expect(editedPngFileName("../unsafe.jpg")).toBe("..-unsafe.edited.png");
});

function stagedResponse(
  state: Awaited<ReturnType<ImageEditClient["create"]>>["fileImport"]["state"],
  idempotentReplay: boolean,
): Awaited<ReturnType<ImageEditClient["create"]>> {
  return {
    imageEditId: "edit-1",
    fileImport: {
      state,
      parts: [
        { id: "rendered", ordinal: 0, receivedBytes: 0, expectedSizeBytes: 3 },
        { id: "document", ordinal: 1, receivedBytes: 0, expectedSizeBytes: 456 },
      ],
    },
    uploads: [
      { role: "rendered", fileId: "rendered", capability: "cap-1", expiresAt: "later" },
      { role: "edit_document", fileId: "document", capability: "cap-2", expiresAt: "later" },
    ],
    idempotentReplay,
  } as unknown as Awaited<ReturnType<ImageEditClient["create"]>>;
}

function editTarget() {
  return {
    presentationId: "presentation-1",
    title: "Photo",
    sourceItemId: "source-1",
    parentRevisionId: "parent-revision",
    currentRevisionId: "parent-revision",
    revisionPolicy: "follow_current" as const,
    primaryResourceId: "parent-resource",
    primaryUrl: "/primary",
    fileName: "photo.jpeg",
    mediaType: "image/jpeg",
    saveMode: "update_source" as const,
  };
}

function saveResult() {
  return {
    blob: new Blob(["png"], { type: "image/png" }),
    width: 20,
    height: 10,
    document: {
      schemaVersion: 1 as const,
      editorVersion: "test-1",
      base: {
        sourceRevisionId: "base-revision",
        resourceId: "base-resource",
        transform: {
          x: 0,
          y: 0,
          width: 20,
          height: 10,
          rotation: 0,
          flipX: false,
          flipY: false,
          crop: null,
        },
      },
      canvas: { width: 20, height: 10 },
      shapes: [],
    },
  };
}
