import type {
  CreateFileImportRequest,
  CreateFileImportResponse,
  FileImportView,
  FinalizeFileImportResponse,
  RetryFileImportResponse,
  UploadFileImportContentResponse,
} from "@agent-canvas/shared";

export class FileImportHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "FileImportHttpError";
    this.status = status;
  }
}

export type UploadChunkRequest = {
  importId: string;
  fileId: string;
  capability: string;
  bytes: Blob;
  start: number;
  end: number;
  totalBytes: number;
  signal?: AbortSignal;
};

export type FileImportClient = {
  create(
    request: CreateFileImportRequest,
    options?: { signal?: AbortSignal },
  ): Promise<CreateFileImportResponse>;
  get(importId: string, options?: { signal?: AbortSignal }): Promise<FileImportView>;
  uploadChunk(request: UploadChunkRequest): Promise<UploadFileImportContentResponse>;
  finalize(
    importId: string,
    options?: { signal?: AbortSignal },
  ): Promise<FinalizeFileImportResponse>;
  retry(importId: string, options?: { signal?: AbortSignal }): Promise<RetryFileImportResponse>;
  pause(importId: string, options?: { signal?: AbortSignal }): Promise<FileImportView>;
  cancel(importId: string, options?: { signal?: AbortSignal }): Promise<FileImportView>;
};

export type HttpFileImportClientOptions = {
  fetch?: typeof fetch;
  basePath?: string;
  actorId?: string;
};

export function createHttpFileImportClient(
  options: HttpFileImportClientOptions = {},
): FileImportClient {
  const request = options.fetch ?? fetch;
  const basePath = (options.basePath ?? "/api/file-imports").replace(/\/+$/, "");
  const actorHeaders = options.actorId ? { "x-agent-canvas-actor-id": options.actorId } : undefined;

  const json = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const response = await request(`${basePath}${path}`, {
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
    create: (body, callOptions) =>
      json<CreateFileImportResponse>("", {
        method: "POST",
        body: JSON.stringify(body),
        signal: callOptions?.signal,
      }),
    get: (importId, callOptions) =>
      json<FileImportView>(`/${encodeURIComponent(importId)}`, {
        signal: callOptions?.signal,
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
      const response = await request(
        `${basePath}/${encodeURIComponent(importId)}/files/${encodeURIComponent(fileId)}/content`,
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
      );
      return decodeResponse<UploadFileImportContentResponse>(response);
    },
    finalize: (importId, callOptions) =>
      json<FinalizeFileImportResponse>(`/${encodeURIComponent(importId)}/finalize`, {
        method: "POST",
        signal: callOptions?.signal,
      }),
    retry: (importId, callOptions) =>
      json<RetryFileImportResponse>(`/${encodeURIComponent(importId)}/retry`, {
        method: "POST",
        signal: callOptions?.signal,
      }),
    pause: (importId, callOptions) =>
      json<FileImportView>(`/${encodeURIComponent(importId)}/pause`, {
        method: "POST",
        signal: callOptions?.signal,
      }),
    cancel: (importId, callOptions) =>
      json<FileImportView>(`/${encodeURIComponent(importId)}`, {
        method: "DELETE",
        signal: callOptions?.signal,
      }),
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
    // The bounded status fallback below is safer than exposing an arbitrary HTML body.
  }
  throw new FileImportHttpError(
    response.status,
    message || `${response.status} ${response.statusText || "File import request failed"}`,
  );
}
