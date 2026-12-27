import type { CanvasContentFamily } from "./types";

const CONTENT_PRESENTATION_SIZES: Record<CanvasContentFamily, { width: number; height: number }> = {
  image: { width: 440, height: 300 },
  video: { width: 480, height: 270 },
  pdf: { width: 360, height: 480 },
  office: { width: 380, height: 480 },
  audio: { width: 460, height: 150 },
  text: { width: 400, height: 280 },
  json: { width: 480, height: 270 },
  csv: { width: 480, height: 270 },
  directory: { width: 420, height: 280 },
  archive: { width: 420, height: 260 },
  unknown: { width: 252, height: 166 },
};

export function contentPresentationSize(family: CanvasContentFamily) {
  return { ...CONTENT_PRESENTATION_SIZES[family] };
}

export function contentPresentationLocksAspectRatio(family: CanvasContentFamily) {
  return family === "image" || family === "video" || family === "pdf" || family === "office";
}

export function contentPresentationIsVisualFirst(family: CanvasContentFamily | undefined) {
  return Boolean(family && family !== "unknown");
}
