import type {
  CreateSavedImageEditRequest,
  CreateSavedImageEditResponse,
  FinalizeSavedImageEditResponse,
  ImageEditDocumentV1,
  RetryFileImportResponse,
  SavedImageEditDocumentMetadataResponse,
  SavedImageEditStagingView,
  UploadFileImportContentResponse,
} from "@agent-canvas/shared";
import { IMAGE_EDIT_DOCUMENT_MEDIA_TYPE } from "@agent-canvas/shared/image-edit";
import { FileImportHttpError, type UploadChunkRequest } from "../file-import/client";

export type ImageEditClient = {
  create(
    request: CreateSavedImageEditRequest,
    options?: { signal?: AbortSignal },
  ): Promise<CreateSavedImageEditResponse>;
  get(imageEditId: string, options?: { signal?: AbortSignal }): Promise<SavedImageEditStagingView>;
  uploadChunk(request: UploadChunkRequest): Promise<UploadFileImportContentResponse>;
  finalize(
    imageEditId: string,
    options?: { signal?: AbortSignal },
  ): Promise<FinalizeSavedImageEditResponse>;
  retry(imageEditId: string, options?: { signal?: AbortSignal }): Promise<RetryFileImportResponse>;
  getCurrent(
    sourceItemId: string,
    options?: { signal?: AbortSignal },
  ): Promise<SavedImageEditDocumentMetadataResponse>;
  getExact(
    sourceRevisionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<SavedImageEditDocumentMetadataResponse>;
  getDocument(
    sourceRevisionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ImageEditDocumentV1>;
};

export function createHttpImageEditClient({
  fetch: request = fetch,
  basePath = "/api/image-edits",
  apiPath = "/api",
  fileImportsPath = "/api/file-imports",
  actorId,
}: {
  fetch?: typeof fetch;
  basePath?: string;
  apiPath?: string;
  fileImportsPath?: string;
  actorId?: string;
} = {}): ImageEditClient {
  const edits = basePath.replace(/\/+$/, "");
  const api = apiPath.replace(/\/+$/, "");
  const fileImports = fileImportsPath.replace(/\/+$/, "");
  const actorHeaders = actorId ? { "x-agent-canvas-actor-id": actorId } : undefined;
  const json = async <T>(url: string, init?: RequestInit): Promise<T> => {
    const response = await request(url, {
      ...init,
      headers: {
        ...actorHeaders,
        ...(init?.body === undefined ? undefined : { "content-type": "application/json" }),
        ...init?.headers,
      },
    });
    return decodeResponse<T>(response);
  };
  return {
    create: (body, options) =>
      json<CreateSavedImageEditResponse>(edits, {
        method: "POST",
        body: JSON.stringify(body),
        signal: options?.signal,
      }),
    get: (imageEditId, options) =>
      json<SavedImageEditStagingView>(`${edits}/${encodeURIComponent(imageEditId)}`, {
        signal: options?.signal,
      }),
    uploadChunk: async ({
      importId,
      fileId,
      capability,
      bytes,
      start,
      end,
      totalBytes,
      signal,
    }) => {
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        !Number.isSafeInteger(totalBytes) ||
        start < 0 ||
        end <= start ||
        end > totalBytes ||
        bytes.size !== end - start
      ) {
        throw new RangeError("Upload chunk does not match its declared byte range.");
      }
      return decodeResponse<UploadFileImportContentResponse>(
        await request(
          `${edits}/${encodeURIComponent(importId)}/files/${encodeURIComponent(fileId)}/content`,
          {
            method: "PUT",
            headers: {
              ...actorHeaders,
              "content-range": `bytes ${start}-${end - 1}/${totalBytes}`,
              "x-agent-canvas-upload-capability": capability,
            },
            body: bytes,
            signal,
          },
        ),
      );
    },
    finalize: (imageEditId, options) =>
      json<FinalizeSavedImageEditResponse>(`${edits}/${encodeURIComponent(imageEditId)}/finalize`, {
        method: "POST",
        signal: options?.signal,
      }),
    retry: (imageEditId, options) =>
      json<RetryFileImportResponse>(`${fileImports}/${encodeURIComponent(imageEditId)}/retry`, {
        method: "POST",
        signal: options?.signal,
      }),
    getCurrent: (sourceItemId, options) =>
      json<SavedImageEditDocumentMetadataResponse>(
        `${api}/source-items/${encodeURIComponent(sourceItemId)}/image-edit`,
        { signal: options?.signal },
      ),
    getExact: (sourceRevisionId, options) =>
      json<SavedImageEditDocumentMetadataResponse>(
        `${api}/source-revisions/${encodeURIComponent(sourceRevisionId)}/image-edit`,
        { signal: options?.signal },
      ),
    getDocument: async (sourceRevisionId, options) => {
      const response = await request(
        `${api}/source-revisions/${encodeURIComponent(sourceRevisionId)}/image-edit/document`,
        { headers: actorHeaders, signal: options?.signal },
      );
      if (!response.ok) return decodeResponse<ImageEditDocumentV1>(response);
      if (
        response.headers.get("content-type")?.split(";", 1)[0] !== IMAGE_EDIT_DOCUMENT_MEDIA_TYPE
      ) {
        throw new Error("Saved image edit document response has an unexpected media type.");
      }
      return (await response.json()) as ImageEditDocumentV1;
    },
  };
}

async function decodeResponse<T>(response: Response): Promise<T> {
  if (response.ok) return (await response.json()) as T;
  const detail = await response.text();
  let message = "";
  try {
    const parsed = JSON.parse(detail) as { error?: unknown };
    if (typeof parsed.error === "string") message = parsed.error;
  } catch {
    // Use a bounded status fallback rather than exposing an arbitrary response body.
  }
  throw new FileImportHttpError(
    response.status,
    message || `${response.status} ${response.statusText || "Image edit request failed"}`,
  );
}
