import { expect, test } from "bun:test";
import {
  requiredImagePreviewDimension,
  selectAdaptiveImagePreview,
  type CanvasImagePreviewVariant,
} from "./adaptive-image-preview";

const variants: CanvasImagePreviewVariant[] = [
  { dataUrl: "/640", mediaType: "image/png", maximumDimension: 640 },
  { dataUrl: "/1280", mediaType: "image/png", maximumDimension: 1280 },
  { dataUrl: "/2560", mediaType: "image/png", maximumDimension: 2560 },
];

test("required preview resolution includes canvas zoom and device pixel ratio", () => {
  expect(
    requiredImagePreviewDimension({
      width: 520,
      height: 400,
      zoom: 2,
      devicePixelRatio: 2,
    }),
  ).toBe(2080);
});

test("selects the smallest sufficient derivative and uses the raster original above it", () => {
  expect(
    selectAdaptiveImagePreview({
      variants,
      originalUrl: "/original",
      originalMediaType: "image/jpeg",
      fallbackUrl: "/fallback",
      requiredDimension: 600,
    }),
  ).toBe("/640");
  expect(
    selectAdaptiveImagePreview({
      variants,
      originalUrl: "/original",
      originalMediaType: "image/jpeg",
      fallbackUrl: "/fallback",
      requiredDimension: 2080,
    }),
  ).toBe("/2560");
  expect(
    selectAdaptiveImagePreview({
      variants,
      originalUrl: "/original",
      originalMediaType: "image/jpeg",
      fallbackUrl: "/fallback",
      requiredDimension: 3000,
    }),
  ).toBe("/original");
});

test("never falls back to an active or SVG original", () => {
  expect(
    selectAdaptiveImagePreview({
      variants: variants.slice(0, 2),
      originalUrl: "/unsafe-original",
      originalMediaType: "image/svg+xml",
      fallbackUrl: "/fallback",
      requiredDimension: 2400,
    }),
  ).toBe("/1280");
});
