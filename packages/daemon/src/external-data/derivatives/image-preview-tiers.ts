export const IMAGE_PREVIEW_DIMENSIONS = [640, 1280, 2560] as const;

export type ImagePreviewDimension = (typeof IMAGE_PREVIEW_DIMENSIONS)[number];

export function imagePreviewDimension(
  configuration: Record<string, unknown>,
): ImagePreviewDimension {
  const value = configuration.maximumDimension ?? IMAGE_PREVIEW_DIMENSIONS[0];
  if (
    typeof value !== "number" ||
    !IMAGE_PREVIEW_DIMENSIONS.includes(value as ImagePreviewDimension)
  ) {
    throw new Error(
      `Image preview maximumDimension must be one of ${IMAGE_PREVIEW_DIMENSIONS.join(", ")}.`,
    );
  }
  return value as ImagePreviewDimension;
}
