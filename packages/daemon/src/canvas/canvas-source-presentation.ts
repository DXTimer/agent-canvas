export type CanvasSourcePresentationFamily =
  | "image"
  | "text"
  | "json"
  | "csv"
  | "pdf"
  | "office"
  | "audio"
  | "video"
  | "directory"
  | "archive"
  | "unknown";

export type CanvasSourceResourceProjection = {
  id: string;
  fileName: string;
  mediaType: string;
  kind: "revision" | "derived";
  role: string;
  processor?: string;
};

const INLINE_IMAGE_MEDIA_TYPES = new Set([
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const IMAGE_PREVIEW_DIMENSIONS = new Set([640, 1024, 1280, 2560]);

const ARCHIVE_MEDIA_TYPES = new Set([
  "application/zip",
  "application/x-7z-compressed",
  "application/x-rar-compressed",
  "application/x-tar",
  "application/gzip",
]);

export function canvasSourcePresentationMetadata(
  sourceKind: string | undefined,
  primary: CanvasSourceResourceProjection,
  derived: CanvasSourceResourceProjection[],
) {
  const family = canvasSourcePresentationFamily(sourceKind, primary.fileName, primary.mediaType);
  const imagePreviewVariants = family === "image" ? canvasImagePreviewVariants(derived) : [];
  const preview = imagePreviewVariants[0]?.resource ?? selectPreview(family, primary, derived);
  const metadata: Record<string, unknown> = {
    canvasPresentationFamily: family,
    canvasPrimaryResourceId: primary.id,
    canvasPrimaryResourceKind: primary.kind,
    canvasPrimaryMediaType: primary.mediaType,
  };
  if (imagePreviewVariants.length) {
    metadata.canvasImagePreviewVariants = imagePreviewVariants.map(
      ({ resource, maximumDimension }) => ({
        resourceId: resource.id,
        resourceKind: resource.kind,
        mediaType: resource.mediaType,
        maximumDimension,
      }),
    );
  }
  if (preview) {
    metadata.canvasPreviewResourceId = preview.id;
    metadata.canvasPreviewResourceKind = preview.kind;
    metadata.canvasPreviewMediaType = preview.mediaType;
    metadata.canvasPreviewRole = preview.role;
    if (preview.processor) metadata.canvasPreviewProcessor = preview.processor;
  }
  if (
    family === "image" &&
    preview?.kind === "revision" &&
    INLINE_IMAGE_MEDIA_TYPES.has(preview.mediaType)
  ) {
    metadata.primaryResourceId = preview.id;
  }
  return metadata;
}

function canvasImagePreviewVariants(derived: CanvasSourceResourceProjection[]) {
  const byDimension = new Map<
    number,
    { resource: CanvasSourceResourceProjection; maximumDimension: number }
  >();
  for (const resource of derived) {
    if (
      resource.mediaType !== "image/png" ||
      (resource.processor !== "raster-thumbnail" && resource.processor !== "svg-safe-preview")
    ) {
      continue;
    }
    const maximumDimension = imagePreviewMaximumDimension(resource);
    if (!maximumDimension || byDimension.has(maximumDimension)) continue;
    byDimension.set(maximumDimension, { resource, maximumDimension });
  }
  return [...byDimension.values()].sort(
    (left, right) => left.maximumDimension - right.maximumDimension,
  );
}

function imagePreviewMaximumDimension(resource: CanvasSourceResourceProjection) {
  const tierMatch = resource.fileName.match(/\.(?:thumbnail|safe)-(\d+)\.png$/i);
  if (tierMatch) {
    const value = Number(tierMatch[1]);
    return IMAGE_PREVIEW_DIMENSIONS.has(value) ? value : undefined;
  }
  if (/\.thumbnail\.png$/i.test(resource.fileName)) return 640;
  if (/\.safe\.png$/i.test(resource.fileName)) return 1024;
  return undefined;
}

export function canvasSourcePresentationFamily(
  sourceKind: string | undefined,
  fileName: string,
  mediaType: string,
): CanvasSourcePresentationFamily {
  const normalizedName = fileName.toLowerCase();
  const normalizedType = mediaType.split(";", 1)[0]!.trim().toLowerCase();
  if (
    sourceKind === "directory" ||
    normalizedType === "application/vnd.agent-canvas.directory+json"
  ) {
    return "directory";
  }
  if (normalizedType === "application/pdf" || /\.pdf$/.test(normalizedName)) return "pdf";
  if (isOffice(normalizedName, normalizedType)) return "office";
  if (
    ARCHIVE_MEDIA_TYPES.has(normalizedType) ||
    /\.(?:zip|tar|tgz|tar\.gz|gz|7z|rar)$/.test(normalizedName)
  ) {
    return "archive";
  }
  if (normalizedType.startsWith("image/")) return "image";
  if (normalizedType.startsWith("audio/")) return "audio";
  if (normalizedType.startsWith("video/")) return "video";
  if (
    normalizedType === "text/csv" ||
    normalizedType === "text/tab-separated-values" ||
    /\.(?:csv|tsv)$/.test(normalizedName)
  ) {
    return "csv";
  }
  if (
    normalizedType === "application/json" ||
    normalizedType === "application/x-ndjson" ||
    /\.(?:json|jsonl|ndjson)$/.test(normalizedName)
  ) {
    return "json";
  }
  if (
    normalizedType.startsWith("text/") ||
    /\.(?:txt|md|mdx|js|jsx|ts|tsx|css|py|rs|go|java|c|cc|cpp|h|hpp|sh|sql|ya?ml)$/.test(
      normalizedName,
    )
  ) {
    return "text";
  }
  return "unknown";
}

export function canvasSourcePresentationSize(family: CanvasSourcePresentationFamily) {
  switch (family) {
    case "video":
      return { width: 480, height: 270 };
    case "pdf":
      return { width: 360, height: 480 };
    case "office":
      return { width: 380, height: 480 };
    case "audio":
      return { width: 460, height: 150 };
    case "text":
      return { width: 400, height: 280 };
    case "json":
    case "csv":
      return { width: 480, height: 270 };
    case "directory":
      return { width: 420, height: 280 };
    case "archive":
      return { width: 420, height: 260 };
    case "image":
      return { width: 440, height: 300 };
    case "unknown":
      return { width: 300, height: 132 };
  }
}

function selectPreview(
  family: CanvasSourcePresentationFamily,
  primary: CanvasSourceResourceProjection,
  derived: CanvasSourceResourceProjection[],
) {
  const preferred = (processor: string, role: string, mediaType?: string) =>
    derived.find(
      (resource) =>
        resource.processor === processor &&
        normalizedRole(resource.role) === normalizedRole(role) &&
        (!mediaType || resource.mediaType === mediaType),
    );
  switch (family) {
    case "image":
      return (
        preferred("raster-thumbnail", "preview") ??
        preferred("svg-safe-preview", "preview") ??
        (INLINE_IMAGE_MEDIA_TYPES.has(primary.mediaType) ? primary : undefined)
      );
    case "text":
      return preferred("bounded-text-preview", "extracted_text") ?? primary;
    case "json":
    case "csv":
      return (
        preferred("structured-table-sample", "preview") ??
        preferred("bounded-text-preview", "extracted_text") ??
        primary
      );
    case "pdf":
      return preferred("pdf-page-preview", "preview");
    case "office":
      return (
        preferred("office-safe-preview", "canvas_preview", "image/png") ??
        preferred("office-safe-preview", "table", "text/csv") ??
        preferred("office-safe-preview", "extracted_text")
      );
    case "video":
      return preferred("media-poster", "preview");
    case "audio":
      return preferred("media-waveform", "preview");
    case "directory":
      return (
        preferred("directory-contact-sheet", "preview", "image/png") ??
        preferred("directory-manifest", "metadata") ??
        primary
      );
    case "archive":
      return preferred("archive-inventory", "metadata");
    case "unknown":
      return preferred("generic-metadata", "metadata");
  }
}

function isOffice(fileName: string, mediaType: string) {
  return (
    /\.(?:docx?|xlsx?|pptx?|odt|ods|odp|rtf)$/.test(fileName) ||
    mediaType.includes("officedocument") ||
    mediaType.includes("msword") ||
    mediaType.includes("ms-excel") ||
    mediaType.includes("ms-powerpoint") ||
    mediaType.includes("opendocument")
  );
}

function normalizedRole(role: string) {
  return role.trim().toLowerCase().replaceAll("-", "_");
}
