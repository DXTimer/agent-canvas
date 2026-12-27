import { expect, test } from "bun:test";
import {
  canvasSourcePresentationFamily,
  canvasSourcePresentationMetadata,
  canvasSourcePresentationSize,
  type CanvasSourceResourceProjection,
} from "./canvas-source-presentation";

const primary = (fileName: string, mediaType: string): CanvasSourceResourceProjection => ({
  id: "primary",
  fileName,
  mediaType,
  kind: "revision",
  role: "primary",
});

const derived = (
  processor: string,
  role: string,
  mediaType: string,
  fileName = "preview",
): CanvasSourceResourceProjection => ({
  id: fileName === "preview" ? `${processor}:${role}` : `${processor}:${role}:${fileName}`,
  fileName,
  mediaType,
  kind: "derived",
  role,
  processor,
});

test("classifies every supported canvas source family", () => {
  expect(canvasSourcePresentationFamily(undefined, "photo.png", "image/png")).toBe("image");
  expect(canvasSourcePresentationFamily(undefined, "README.md", "text/markdown")).toBe("text");
  expect(canvasSourcePresentationFamily(undefined, "rows.csv", "text/csv")).toBe("csv");
  expect(canvasSourcePresentationFamily(undefined, "data.json", "application/json")).toBe("json");
  expect(canvasSourcePresentationFamily(undefined, "paper.pdf", "application/pdf")).toBe("pdf");
  expect(canvasSourcePresentationFamily(undefined, "deck.pptx", "application/zip")).toBe("office");
  expect(canvasSourcePresentationFamily(undefined, "clip.mp4", "video/mp4")).toBe("video");
  expect(canvasSourcePresentationFamily(undefined, "voice.wav", "audio/wav")).toBe("audio");
  expect(canvasSourcePresentationFamily("directory", "folder", "application/json")).toBe(
    "directory",
  );
  expect(canvasSourcePresentationFamily(undefined, "bundle.zip", "application/zip")).toBe(
    "archive",
  );
  expect(canvasSourcePresentationFamily(undefined, "payload.bin", "application/octet-stream")).toBe(
    "unknown",
  );
  expect(canvasSourcePresentationSize("pdf")).toEqual({ width: 360, height: 480 });
});

test("selects the safe family-specific derived resource for canvas presentation", () => {
  expect(
    canvasSourcePresentationMetadata(undefined, primary("diagram.svg", "image/svg+xml"), [
      derived("svg-safe-preview", "preview", "image/png"),
    ]),
  ).toMatchObject({
    canvasPresentationFamily: "image",
    canvasPreviewResourceId: "svg-safe-preview:preview",
    canvasPreviewResourceKind: "derived",
    canvasPreviewMediaType: "image/png",
  });
  expect(
    canvasSourcePresentationMetadata(undefined, primary("paper.pdf", "application/pdf"), [
      derived("pdf-safe-preview", "extracted_text", "text/plain"),
      derived("pdf-page-preview", "preview", "image/png"),
    ]),
  ).toMatchObject({
    canvasPresentationFamily: "pdf",
    canvasPreviewResourceId: "pdf-page-preview:preview",
  });
  expect(
    canvasSourcePresentationMetadata(undefined, primary("voice.wav", "audio/wav"), [
      derived("media-waveform", "preview", "application/json"),
    ]),
  ).toMatchObject({
    canvasPresentationFamily: "audio",
    canvasPreviewResourceId: "media-waveform:preview",
  });
  expect(
    canvasSourcePresentationMetadata(
      "directory",
      primary("directory-manifest.json", "application/vnd.agent-canvas.directory+json"),
      [
        derived("directory-manifest", "metadata", "application/json"),
        derived("directory-contact-sheet", "preview", "image/png"),
      ],
    ),
  ).toMatchObject({
    canvasPresentationFamily: "directory",
    canvasPreviewResourceId: "directory-contact-sheet:preview",
    canvasPreviewMediaType: "image/png",
  });
});

test("projects adaptive image tiers in ascending order and retains legacy previews", () => {
  expect(
    canvasSourcePresentationMetadata(undefined, primary("photo.png", "image/png"), [
      derived("raster-thumbnail", "preview", "image/png", "photo.thumbnail-2560.png"),
      derived("raster-thumbnail", "preview", "image/png", "photo.thumbnail.png"),
      derived("raster-thumbnail", "preview", "image/png", "photo.thumbnail-1280.png"),
    ]),
  ).toMatchObject({
    canvasPreviewResourceId: "raster-thumbnail:preview:photo.thumbnail.png",
    canvasImagePreviewVariants: [
      {
        resourceId: "raster-thumbnail:preview:photo.thumbnail.png",
        resourceKind: "derived",
        mediaType: "image/png",
        maximumDimension: 640,
      },
      {
        resourceId: "raster-thumbnail:preview:photo.thumbnail-1280.png",
        maximumDimension: 1280,
      },
      {
        resourceId: "raster-thumbnail:preview:photo.thumbnail-2560.png",
        maximumDimension: 2560,
      },
    ],
  });
});

test("retains the legacy direct-image key only for safe original rasters", () => {
  expect(
    canvasSourcePresentationMetadata(undefined, primary("photo.png", "image/png"), []),
  ).toMatchObject({
    primaryResourceId: "primary",
    canvasPreviewResourceId: "primary",
    canvasPreviewResourceKind: "revision",
  });
  expect(
    canvasSourcePresentationMetadata(undefined, primary("diagram.svg", "image/svg+xml"), []),
  ).not.toHaveProperty("primaryResourceId");
});
