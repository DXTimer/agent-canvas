import type {
  ImageEditDocumentV1,
  SavedImageEditDocumentMetadataResponse,
} from "@agent-canvas/shared";
import { sourceRevisionResourceContentUrl } from "../file-preview/resource-urls";
import { FileImportHttpError } from "../file-import/client";
import { IMAGE_EDITOR_LIMITS, type ImageEditorSource } from "../image-editor/image-editor-model";
import type { ManagedImageEditorTarget } from "../image-editor/managed-image-editor-target";
import type { ImageEditClient } from "./client";

export type LoadedManagedImageEdit = {
  source: ImageEditorSource;
  initialDocument: ImageEditDocumentV1 | null;
  savedEdit: SavedImageEditDocumentMetadataResponse | null;
};

export async function loadManagedImageEdit({
  client,
  decode = decodeImageGeometry,
  origin = browserOrigin(),
  request = fetch,
  signal,
  target,
}: {
  client: ImageEditClient;
  decode?: (blob: Blob) => Promise<{ width: number; height: number }>;
  origin?: string;
  request?: typeof fetch;
  signal?: AbortSignal;
  target: ManagedImageEditorTarget;
}): Promise<LoadedManagedImageEdit> {
  let savedEdit: SavedImageEditDocumentMetadataResponse | null = null;
  try {
    savedEdit = await client.getExact(target.parentRevisionId, { signal });
  } catch (error) {
    if (!(error instanceof FileImportHttpError) || error.status !== 404) throw error;
  }
  const sourceRevisionId = savedEdit?.imageEdit.documentBaseRevisionId ?? target.parentRevisionId;
  const resourceId = savedEdit?.imageEdit.baseResourceId ?? target.primaryResourceId;
  const selectedSourceUrl =
    sourceRevisionId === target.parentRevisionId && resourceId === target.primaryResourceId
      ? target.primaryUrl
      : sourceRevisionResourceContentUrl(resourceId);
  const sourceUrl = normalizeManagedImageSourceUrl(selectedSourceUrl, origin);
  const response = await request(sourceUrl, { cache: "no-store", signal });
  if (!response.ok) {
    throw new Error(`Could not load the exact managed image (${response.status}).`);
  }
  const responseType = response.headers.get("content-type")?.split(";", 1)[0]?.toLowerCase();
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const bytes = Number(declaredLength);
    if (Number.isFinite(bytes) && bytes > IMAGE_EDITOR_LIMITS.maxBlobBytes) {
      throw new Error("The managed image exceeds the 100 MB editor limit.");
    }
  }
  if (responseType && !responseType.startsWith("image/")) {
    throw new Error("The managed image response has an invalid media type.");
  }
  const header = await readBoundedImageHeader(response);
  const headerDimensions = parseRasterHeaderDimensions(header, responseType ?? target.mediaType);
  if (headerDimensions)
    assertEditorRasterDimensions(headerDimensions.width, headerDimensions.height);
  const blob = await response.blob();
  if (blob.size > IMAGE_EDITOR_LIMITS.maxBlobBytes) {
    throw new Error("The managed image exceeds the 100 MB editor limit.");
  }
  const mediaType = responseType || blob.type.toLowerCase();
  if (!mediaType.startsWith("image/")) {
    throw new Error("The managed image response has an invalid media type.");
  }
  const dimensions = await decode(blob);
  assertEditorRasterDimensions(dimensions.width, dimensions.height);
  const isAnimated = await detectAnimatedImage(blob, mediaType);
  const initialDocument = savedEdit
    ? await client.getDocument(target.parentRevisionId, { signal })
    : null;
  return {
    savedEdit,
    initialDocument,
    source: {
      sourceRevisionId,
      resourceId,
      sourceUrl,
      blob,
      width: dimensions.width,
      height: dimensions.height,
      name: target.fileName,
      mimeType: mediaType,
      isAnimated,
    },
  };
}

export function normalizeManagedImageSourceUrl(value: string, origin: string) {
  let base: URL;
  let resolved: URL;
  try {
    base = new URL(origin);
    resolved = new URL(value, base);
  } catch {
    throw new Error("The managed image source URL is invalid.");
  }
  if (
    (base.protocol !== "http:" && base.protocol !== "https:") ||
    (resolved.protocol !== "http:" && resolved.protocol !== "https:") ||
    resolved.origin !== base.origin
  ) {
    throw new Error("The managed image source URL must be same-origin HTTP(S).");
  }
  return resolved.href;
}

function browserOrigin() {
  if (typeof globalThis.location !== "undefined" && globalThis.location.origin) {
    return globalThis.location.origin;
  }
  return "http://localhost";
}

export function assertEditorRasterDimensions(width: number, height: number) {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > IMAGE_EDITOR_LIMITS.maxDimension ||
    height > IMAGE_EDITOR_LIMITS.maxDimension ||
    width * height > IMAGE_EDITOR_LIMITS.maxPixels
  ) {
    throw new Error("The managed image dimensions exceed editor limits.");
  }
}

export async function readBoundedImageHeader(response: Response, maximumBytes = 256 * 1024) {
  const body = response.clone().body;
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (received < maximumBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maximumBytes - received;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(chunk);
      received += chunk.byteLength;
      if (value.byteLength > remaining) break;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  const result = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export function parseRasterHeaderDimensions(
  bytes: Uint8Array,
  mediaType: string,
): { width: number; height: number } | null {
  const normalized = mediaType.toLowerCase();
  if (
    (normalized === "image/png" || normalized === "image/apng") &&
    bytes.length >= 24 &&
    ascii(bytes, 12, 16) === "IHDR"
  ) {
    return { width: u32be(bytes, 16), height: u32be(bytes, 20) };
  }
  if (normalized === "image/gif" && bytes.length >= 10) {
    return { width: u16le(bytes, 6), height: u16le(bytes, 8) };
  }
  if (normalized === "image/jpeg") return jpegDimensions(bytes);
  if (
    normalized === "image/webp" &&
    bytes.length >= 30 &&
    ascii(bytes, 0, 4) === "RIFF" &&
    ascii(bytes, 8, 12) === "WEBP"
  ) {
    const chunk = ascii(bytes, 12, 16);
    if (chunk === "VP8X") {
      return { width: 1 + u24le(bytes, 24), height: 1 + u24le(bytes, 27) };
    }
    if (chunk === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
      return {
        width: 1 + bytes[21]! + ((bytes[22]! & 0x3f) << 8),
        height: 1 + ((bytes[22]! >> 6) | (bytes[23]! << 2) | ((bytes[24]! & 0x0f) << 10)),
      };
    }
    if (chunk === "VP8 " && bytes.length >= 30 && ascii(bytes, 23, 26) === "\u009d\u0001*") {
      return { width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
    }
  }
  if (normalized === "image/avif") {
    for (let index = 4; index + 16 <= bytes.length; index += 1) {
      if (ascii(bytes, index, index + 4) === "ispe") {
        return { width: u32be(bytes, index + 8), height: u32be(bytes, index + 12) };
      }
    }
  }
  return null;
}

export async function detectAnimatedImage(blob: Blob, mediaType: string) {
  const normalized = mediaType.toLowerCase();
  if (normalized === "image/gif" || normalized === "image/apng") return true;
  const bytes = new Uint8Array(await blob.slice(0, 128 * 1024).arrayBuffer());
  if (normalized === "image/png") return containsAscii(bytes, "acTL");
  if (normalized === "image/webp") {
    return (
      ascii(bytes, 0, 4) === "RIFF" &&
      ascii(bytes, 8, 12) === "WEBP" &&
      ascii(bytes, 12, 16) === "VP8X" &&
      Boolean((bytes[20] ?? 0) & 0x02)
    );
  }
  if (normalized === "image/avif") return containsAscii(bytes, "avis");
  return false;
}

export async function decodeImageGeometry(blob: Blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    if (!bitmap.width || !bitmap.height) throw new Error("The managed image has invalid geometry.");
    return { width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
}

function containsAscii(bytes: Uint8Array, value: string) {
  const pattern = new TextEncoder().encode(value);
  outer: for (let index = 0; index <= bytes.length - pattern.length; index += 1) {
    for (let offset = 0; offset < pattern.length; offset += 1) {
      if (bytes[index + offset] !== pattern[offset]) continue outer;
    }
    return true;
  }
  return false;
}

function ascii(bytes: Uint8Array, start: number, end: number) {
  return String.fromCharCode(...bytes.subarray(start, end));
}

function jpegDimensions(bytes: Uint8Array) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  for (let offset = 2; offset + 8 < bytes.length; ) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1]!;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01) {
      offset += 2;
      continue;
    }
    const length = (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
    if (length < 2 || offset + 2 + length > bytes.length) return null;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      return {
        width: (bytes[offset + 7]! << 8) | bytes[offset + 8]!,
        height: (bytes[offset + 5]! << 8) | bytes[offset + 6]!,
      };
    }
    offset += length + 2;
  }
  return null;
}

function u16le(bytes: Uint8Array, offset: number) {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function u24le(bytes: Uint8Array, offset: number) {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
}

function u32be(bytes: Uint8Array, offset: number) {
  return (
    bytes[offset]! * 0x1000000 +
    (bytes[offset + 1]! << 16) +
    (bytes[offset + 2]! << 8) +
    bytes[offset + 3]!
  );
}
