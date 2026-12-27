const INLINE_MEDIA_TYPES = new Set([
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/plain",
  "application/json",
  "audio/aac",
  "audio/flac",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "video/mp4",
  "video/ogg",
  "video/webm",
]);

const ACTIVE_MEDIA_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/xml",
  "text/xml",
]);

export function resourceServingHeaders({
  fileName,
  declaredMediaType,
  detectedMediaType,
  isolatedPreview = false,
}: {
  fileName: string;
  declaredMediaType?: string;
  detectedMediaType?: string;
  isolatedPreview?: boolean;
}) {
  const declared = normalizeMediaType(declaredMediaType);
  const detected = normalizeMediaType(detectedMediaType);
  const mediaType = detected ?? declared ?? "application/octet-stream";
  const mismatched = Boolean(declared && detected && declared !== detected);
  const active =
    ACTIVE_MEDIA_TYPES.has(mediaType) || Boolean(declared && ACTIVE_MEDIA_TYPES.has(declared));
  const inline =
    !active &&
    !mismatched &&
    INLINE_MEDIA_TYPES.has(mediaType) &&
    (isolatedPreview || !mediaType.startsWith("application/"));
  return {
    "content-type": inline ? mediaType : "application/octet-stream",
    "content-disposition": contentDisposition(inline ? "inline" : "attachment", fileName),
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
    ...(isolatedPreview
      ? {
          "content-security-policy":
            "sandbox; default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'",
        }
      : {}),
  };
}

export function contentDisposition(kind: "inline" | "attachment", fileName: string) {
  const normalized = safeFileName(fileName);
  const ascii = normalized
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\]/g, "_");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(normalized)}`;
}

function safeFileName(value: string) {
  const leaf = value.split(/[\\/]/).pop() ?? "download";
  const normalized = leaf
    .replace(/[\0-\x1f\x7f]/g, "_")
    .trim()
    .slice(0, 255);
  return normalized || "download";
}

function normalizeMediaType(value: string | undefined) {
  if (!value) return undefined;
  const normalized = value.split(";", 1)[0]!.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(normalized)
    ? normalized
    : undefined;
}
