export type CanvasImagePreviewVariant = {
  dataUrl: string;
  mediaType: string;
  maximumDimension: number;
};

const INLINE_RASTER_MEDIA_TYPES = new Set([
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export function requiredImagePreviewDimension({
  width,
  height,
  zoom,
  devicePixelRatio,
}: {
  width: number;
  height: number;
  zoom: number;
  devicePixelRatio: number;
}) {
  return Math.ceil(
    Math.max(1, width, height) * finitePositive(zoom, 1) * finitePositive(devicePixelRatio, 1),
  );
}

export function selectAdaptiveImagePreview({
  variants,
  originalUrl,
  originalMediaType,
  fallbackUrl,
  requiredDimension,
}: {
  variants: CanvasImagePreviewVariant[];
  originalUrl: string;
  originalMediaType: string;
  fallbackUrl: string;
  requiredDimension: number;
}) {
  const ordered = variants
    .filter(
      (variant) =>
        variant.dataUrl &&
        variant.mediaType.startsWith("image/") &&
        Number.isFinite(variant.maximumDimension) &&
        variant.maximumDimension > 0,
    )
    .sort((left, right) => left.maximumDimension - right.maximumDimension);
  const sufficient = ordered.find((variant) => variant.maximumDimension >= requiredDimension);
  if (sufficient) return sufficient.dataUrl;
  if (originalUrl && INLINE_RASTER_MEDIA_TYPES.has(normalizedMediaType(originalMediaType))) {
    return originalUrl;
  }
  return ordered.at(-1)?.dataUrl ?? fallbackUrl;
}

function normalizedMediaType(value: string) {
  return value.split(";", 1)[0]!.trim().toLowerCase();
}

function finitePositive(value: number, fallback: number) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
