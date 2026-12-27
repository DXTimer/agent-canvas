export const DEFAULT_IMAGE_PRESENTATION_SIZE = { width: 440, height: 300 } as const;

// Keep this policy aligned with the control projection path so newly imported
// and legacy images receive the same presentation geometry on either side.
export function imagePresentationSize(pixelWidth?: number, pixelHeight?: number) {
  if (
    !Number.isFinite(pixelWidth) ||
    !Number.isFinite(pixelHeight) ||
    !pixelWidth ||
    !pixelHeight ||
    pixelWidth <= 0 ||
    pixelHeight <= 0
  ) {
    return { ...DEFAULT_IMAGE_PRESENTATION_SIZE };
  }
  const intrinsicLongEdge = Math.max(pixelWidth, pixelHeight);
  const displayLongEdge = Math.min(520, Math.max(320, intrinsicLongEdge));
  const displayRatio = Math.min(3, Math.max(1 / 3, pixelWidth / pixelHeight));
  if (displayRatio >= 1) {
    return {
      width: Math.round(displayLongEdge),
      height: Math.round(displayLongEdge / displayRatio),
    };
  }
  return {
    width: Math.round(displayLongEdge * displayRatio),
    height: Math.round(displayLongEdge),
  };
}
