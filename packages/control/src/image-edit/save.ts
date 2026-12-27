import type { FinalizeSavedImageEditResponse } from "@agent-canvas/shared";
import { IMAGE_EDIT_DOCUMENT_MEDIA_TYPE } from "@agent-canvas/shared/image-edit";
import type { ImageEditorSaveResult } from "../image-editor/image-editor-model";
import type { ManagedImageEditorTarget } from "../image-editor/managed-image-editor-target";
import type { ImageEditClient } from "./client";

export async function saveManagedImageEdit({
  client,
  idempotencyKey,
  mode,
  result,
  signal,
  target,
}: {
  client: ImageEditClient;
  idempotencyKey: string;
  mode: "update_source" | "create_copy";
  result: ImageEditorSaveResult;
  signal?: AbortSignal;
  target: ManagedImageEditorTarget;
}): Promise<FinalizeSavedImageEditResponse> {
  const documentBytes = new Blob([JSON.stringify(result.document)], {
    type: IMAGE_EDIT_DOCUMENT_MEDIA_TYPE,
  });
  const outputName = editedPngFileName(target.fileName);
  const created = await client.create(
    {
      idempotencyKey,
      sourceItemId: target.sourceItemId,
      expectedParentRevisionId: target.parentRevisionId,
      documentBaseRevisionId: result.document.base.sourceRevisionId,
      basePrimaryResourceId: result.document.base.resourceId,
      saveMode: mode,
      rendered: {
        fileName: outputName,
        mediaType: "image/png",
        sizeBytes: result.blob.size,
      },
      editDocument: {
        fileName: `${outputName}.image-edit.json`,
        mediaType: IMAGE_EDIT_DOCUMENT_MEDIA_TYPE,
        sizeBytes: documentBytes.size,
      },
    },
    { signal },
  );
  let fileImport = created.fileImport;
  let uploads = created.uploads;
  if (["cancelled", "failed", "finalizing", "paused"].includes(fileImport.state)) {
    const recovered = await client.retry(created.imageEditId, { signal });
    fileImport = recovered.fileImport;
    const roleByPart = new Map(
      fileImport.parts.map((part) => [
        part.id,
        part.ordinal === 0 ? ("rendered" as const) : ("edit_document" as const),
      ]),
    );
    uploads = recovered.uploads.map((upload) => ({
      ...upload,
      role: roleByPart.get(upload.fileId) ?? "edit_document",
    }));
  }
  const uploadByFile = new Map(uploads.map((upload) => [upload.fileId, upload]));
  for (const part of fileImport.parts) {
    if (part.receivedBytes >= part.expectedSizeBytes) continue;
    const upload = uploadByFile.get(part.id);
    if (!upload) {
      throw new Error("Saved image edit staging is incomplete and has no upload capability.");
    }
    const bytes = upload.role === "rendered" ? result.blob : documentBytes;
    await client.uploadChunk({
      importId: created.imageEditId,
      fileId: upload.fileId,
      capability: upload.capability,
      bytes,
      start: 0,
      end: bytes.size,
      totalBytes: bytes.size,
      signal,
    });
  }
  return client.finalize(created.imageEditId, { signal });
}

export function editedPngFileName(fileName: string) {
  const safe = fileName
    .trim()
    .replace(/[\\/\u0000-\u001f\u007f]/g, "-")
    .slice(0, 220);
  const stem = (safe || "image").replace(/\.[^.]+$/, "").replace(/\.edited$/i, "");
  return `${stem}.edited.png`;
}
