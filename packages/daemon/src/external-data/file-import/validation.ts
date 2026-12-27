import { createHash } from "node:crypto";
import type {
  CreateFileImportRequest,
  FileImportAcquisitionChannel,
  FileImportMode,
  SourceSensitivity,
  SourceTrustLevel,
} from "@agent-canvas/shared";
import {
  FILE_IMPORT_ACQUISITION_CHANNELS,
  FILE_IMPORT_MODES,
  IMAGE_EDIT_DOCUMENT_MEDIA_TYPE,
  SOURCE_SENSITIVITIES,
  SOURCE_TRUST_LEVELS,
} from "@agent-canvas/shared";

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const MEDIA_TYPE_PATTERN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.[^.]*)?$/i;
const BIDI_AND_CONTROL_PATTERN =
  /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export type FileImportLimits = {
  maxFileBytes: number;
  maxImportBytes: number;
  maxParts: number;
  maxDirectoryDepth: number;
  maxFileNameBytes: number;
};

export type ValidatedFileImportRequest = Omit<
  CreateFileImportRequest,
  "idempotencyKey" | "trustLevel" | "sensitivity" | "mode"
> & {
  idempotencyKey: string;
  acquisitionChannel: FileImportAcquisitionChannel;
  trustLevel: SourceTrustLevel;
  sensitivity: SourceSensitivity;
  mode: FileImportMode;
  totalBytes: number;
  requestDigest: string;
};

export function validateCreateFileImportRequest(
  input: CreateFileImportRequest,
  limits: FileImportLimits,
): ValidatedFileImportRequest {
  if (!input || typeof input !== "object") throw protocolError(400, "Import request is required.");
  const idempotencyKey = boundedText(input.idempotencyKey, "idempotency key", 512);
  if (!FILE_IMPORT_ACQUISITION_CHANNELS.includes(input.acquisitionChannel)) {
    throw protocolError(400, "Invalid file acquisition channel.");
  }
  const mode = input.mode ?? "managed_copy";
  if (!FILE_IMPORT_MODES.includes(mode)) throw protocolError(400, "Invalid file import mode.");
  if (mode !== "managed_copy") {
    throw protocolError(
      400,
      "The byte upload protocol accepts managed-copy imports; tracked and reference-only sources require an approved origin.",
    );
  }
  const trustLevel = input.trustLevel ?? "user";
  if (!SOURCE_TRUST_LEVELS.includes(trustLevel)) {
    throw protocolError(400, "Invalid source trust level.");
  }
  const sensitivity = input.sensitivity ?? "internal";
  if (!SOURCE_SENSITIVITIES.includes(sensitivity)) {
    throw protocolError(400, "Invalid source sensitivity.");
  }
  if (!Array.isArray(input.files) || input.files.length < 1) {
    throw protocolError(400, "At least one file descriptor is required.");
  }
  const requestedFileLimit = input.directoryLimits?.maxFiles ?? limits.maxParts;
  const maxFiles = Math.min(
    safePositiveInteger(requestedFileLimit, "directory file limit"),
    limits.maxParts,
  );
  if (input.files.length > maxFiles) throw protocolError(413, "Import file count exceeds policy.");
  if (input.targetSourceItemId && !input.imageEdit && input.files.length !== 1) {
    throw protocolError(400, "An explicit target source accepts exactly one file.");
  }
  if (input.imageEdit && (!input.targetSourceItemId || input.files.length !== 2)) {
    throw protocolError(
      400,
      "A saved image edit requires one rendered image and one edit document.",
    );
  }
  if (input.targetSourceItemId && input.distinctSource) {
    throw protocolError(400, "A targeted revision cannot also request a distinct source.");
  }
  const maxNameBytes = Math.min(
    input.directoryLimits?.maxFileNameBytes === undefined
      ? limits.maxFileNameBytes
      : safePositiveInteger(input.directoryLimits.maxFileNameBytes, "filename byte limit"),
    limits.maxFileNameBytes,
  );
  const maxDepth = Math.min(
    input.directoryLimits?.maxDepth === undefined
      ? limits.maxDirectoryDepth
      : safePositiveInteger(input.directoryLimits.maxDepth, "directory depth limit"),
    limits.maxDirectoryDepth,
  );
  let totalBytes = 0;
  const files = input.files.map((descriptor) => {
    if (!Number.isSafeInteger(descriptor.sizeBytes) || descriptor.sizeBytes < 0) {
      throw protocolError(400, "File size must be a non-negative safe integer.");
    }
    if (descriptor.sizeBytes > limits.maxFileBytes) {
      throw protocolError(413, "File size exceeds policy.");
    }
    totalBytes += descriptor.sizeBytes;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > limits.maxImportBytes) {
      throw protocolError(413, "Import size exceeds policy.");
    }
    const relativePath = descriptor.relativePath
      ? normalizeRelativePath(descriptor.relativePath, maxDepth, maxNameBytes)
      : undefined;
    const fileName = relativePath
      ? relativePath.slice(relativePath.lastIndexOf("/") + 1)
      : normalizeDisplayFileName(descriptor.fileName, maxNameBytes);
    const declaredMediaType = normalizeMediaType(descriptor.declaredMediaType);
    const clientSha256 = descriptor.clientSha256?.trim().toLowerCase();
    if (clientSha256 && !SHA256_PATTERN.test(clientSha256)) {
      throw protocolError(400, "Invalid client SHA-256 hint.");
    }
    return {
      fileName,
      relativePath,
      sizeBytes: descriptor.sizeBytes,
      declaredMediaType,
      clientSha256,
    };
  });
  const descriptorKeys = new Set<string>();
  for (const file of files) {
    const key = normalizeAlias(file.relativePath ?? file.fileName);
    if (descriptorKeys.has(key)) {
      throw protocolError(
        409,
        "File descriptors collide after safe path and filename normalization.",
      );
    }
    descriptorKeys.add(key);
  }
  if (input.imageEdit) {
    boundedText(input.imageEdit.expectedParentRevisionId, "expected parent revision id", 300);
    boundedText(input.imageEdit.documentBaseRevisionId, "document base revision id", 300);
    boundedText(input.imageEdit.basePrimaryResourceId, "base primary resource id", 300);
    if (
      files[0]?.declaredMediaType !== "image/png" ||
      files[1]?.declaredMediaType !== IMAGE_EDIT_DOCUMENT_MEDIA_TYPE
    ) {
      throw protocolError(
        400,
        "A saved image edit requires image/png followed by the versioned edit document media type.",
      );
    }
  }
  const requestedByteLimit = input.directoryLimits?.maxBytes;
  if (
    requestedByteLimit !== undefined &&
    totalBytes >
      Math.min(
        safePositiveInteger(requestedByteLimit, "directory byte limit"),
        limits.maxImportBytes,
      )
  ) {
    throw protocolError(413, "Directory import exceeds its declared byte limit.");
  }
  if (input.acquisitionChannel === "directory" && files.some((file) => !file.relativePath)) {
    throw protocolError(400, "Directory file descriptors require relative paths.");
  }
  if (input.canvasId !== undefined) boundedText(input.canvasId, "canvas id", 300);
  if (input.targetSourceItemId !== undefined) {
    boundedText(input.targetSourceItemId, "target source item id", 300);
  }
  if (input.position) {
    if (!Number.isFinite(input.position.x) || !Number.isFinite(input.position.y)) {
      throw protocolError(400, "Canvas import position must be finite.");
    }
  }
  if (input.batchLayout !== undefined && input.batchLayout !== "grid") {
    throw protocolError(400, "Invalid batch layout.");
  }
  const canonical = {
    acquisitionChannel: input.acquisitionChannel,
    files,
    trustLevel,
    sensitivity,
    mode,
    targetSourceItemId: input.targetSourceItemId,
    distinctSource: Boolean(input.distinctSource),
    canvasId: input.canvasId,
    position: input.position,
    batchLayout: input.batchLayout ?? "grid",
    directoryLimits: input.directoryLimits,
    imageEdit: input.imageEdit,
  };
  return {
    ...canonical,
    idempotencyKey,
    totalBytes,
    requestDigest: createHash("sha256").update(canonicalJson(canonical)).digest("hex"),
  };
}

export function normalizeDisplayFileName(value: string, maxBytes = 255) {
  let name = String(value ?? "")
    .normalize("NFC")
    .replace(BIDI_AND_CONTROL_PATTERN, "")
    .replace(/[\\/]/g, "_")
    .trim()
    .replace(/[. ]+$/g, "");
  if (!name || name === "." || name === "..") name = "file";
  if (WINDOWS_RESERVED_NAME.test(name)) name = `_${name}`;
  name = truncateUtf8(name, maxBytes);
  return name || "file";
}

export function normalizeRelativePath(value: string, maxDepth = 64, maxNameBytes = 255) {
  const path = String(value ?? "").normalize("NFC");
  if (!path || path.startsWith("/") || path.startsWith("\\") || /^[a-z]:/i.test(path)) {
    throw protocolError(400, "Relative path must not be absolute.");
  }
  if (path.includes("\\")) throw protocolError(400, "Relative paths must use forward slashes.");
  const rawSegments = path.split("/");
  if (
    rawSegments.some((segment) => !segment || segment === "." || segment === "..") ||
    rawSegments.length > maxDepth
  ) {
    throw protocolError(400, "Relative path escapes or exceeds directory policy.");
  }
  return rawSegments.map((segment) => normalizeDisplayFileName(segment, maxNameBytes)).join("/");
}

export function normalizeAlias(value: string) {
  return value.normalize("NFC").toLocaleLowerCase("en-US");
}

export function semanticFileFamily(fileName: string, mediaType?: string) {
  const type = mediaType?.toLowerCase() ?? "";
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("audio/")) return "audio";
  if (type.startsWith("video/")) return "video";
  if (type === "application/pdf" || /\.(?:docx?|odt|rtf)$/i.test(fileName)) return "document";
  if (
    type.includes("spreadsheet") ||
    type === "text/csv" ||
    /\.(?:xlsx?|ods|csv|tsv)$/i.test(fileName)
  ) {
    return "spreadsheet";
  }
  if (type.includes("presentation") || /\.(?:pptx?|odp)$/i.test(fileName)) {
    return "presentation";
  }
  if (
    type === "application/zip" ||
    type.includes("tar") ||
    /\.(?:zip|tar|tgz|gz|7z|rar)$/i.test(fileName)
  ) {
    return "archive";
  }
  if (type.startsWith("text/") || type === "application/json") return "text";
  return "file";
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function normalizeMediaType(value: string | undefined) {
  if (value === undefined || value.trim() === "") return undefined;
  const mediaType = value.split(";", 1)[0].trim().toLowerCase();
  if (mediaType.length > 200 || !MEDIA_TYPE_PATTERN.test(mediaType)) {
    throw protocolError(400, "Invalid declared media type.");
  }
  return mediaType;
}

function truncateUtf8(value: string, maximum: number) {
  let result = value;
  while (Buffer.byteLength(result, "utf8") > maximum) result = result.slice(0, -1);
  return result;
}

function safePositiveInteger(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 1) throw protocolError(400, `Invalid ${label}.`);
  return value;
}

function boundedText(value: string, label: string, maximum: number) {
  const text = String(value ?? "").trim();
  if (!text || text.length > maximum || /[\r\n\u0000]/.test(text)) {
    throw protocolError(400, `Invalid ${label}.`);
  }
  return text;
}

function protocolError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}
