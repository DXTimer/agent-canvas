import type { FilePreviewResource } from "./types";

export const MAXIMUM_PREVIEW_TEXT_BYTES = 1024 * 1024;
export const MAXIMUM_PREVIEW_BLOB_BYTES = 64 * 1024 * 1024;

export async function fetchPreviewText(
  resource: FilePreviewResource,
  options: {
    signal?: AbortSignal;
    maximumBytes?: number;
    fetch?: typeof globalThis.fetch;
  } = {},
) {
  if (!resource.fetchSafe) throw new Error("This resource is not safe for structured preview.");
  const maximumBytes = Math.min(
    Math.max(1, options.maximumBytes ?? MAXIMUM_PREVIEW_TEXT_BYTES),
    MAXIMUM_PREVIEW_TEXT_BYTES,
  );
  const fetcher = options.fetch ?? globalThis.fetch;
  const response = await fetcher(resource.contentUrl, {
    cache: "force-cache",
    credentials: "same-origin",
    ...(resource.sizeBytes > maximumBytes
      ? { headers: { range: `bytes=0-${maximumBytes - 1}` } }
      : {}),
    signal: options.signal,
  });
  if (!response.ok) throw new Error(`Preview content request failed (${response.status}).`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maximumBytes) throw new Error("Preview content exceeded its byte limit.");
  return {
    text: new TextDecoder("utf-8", { fatal: false }).decode(bytes),
    truncated:
      response.status === 206 ||
      resource.sizeBytes > bytes.byteLength ||
      response.headers.get("content-range") !== null,
  };
}

export async function fetchPreviewBlob(
  resource: FilePreviewResource,
  options: {
    signal?: AbortSignal;
    maximumBytes?: number;
    fetch?: typeof globalThis.fetch;
  } = {},
) {
  const maximumBytes = Math.min(
    Math.max(1, options.maximumBytes ?? MAXIMUM_PREVIEW_BLOB_BYTES),
    MAXIMUM_PREVIEW_BLOB_BYTES,
  );
  if (resource.sizeBytes > maximumBytes)
    throw new Error("Preview document exceeds its byte limit.");
  const response = await (options.fetch ?? globalThis.fetch)(resource.contentUrl, {
    cache: "force-cache",
    credentials: "same-origin",
    signal: options.signal,
  });
  if (!response.ok) throw new Error(`Preview document request failed (${response.status}).`);
  const declaredLength = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    throw new Error("Preview document exceeds its byte limit.");
  }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > maximumBytes) throw new Error("Preview document exceeds its byte limit.");
  return new Blob([bytes], { type: resource.mediaType });
}

export function prettyStructuredText(value: string) {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}
