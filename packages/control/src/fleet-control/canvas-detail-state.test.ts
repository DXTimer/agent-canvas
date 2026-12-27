import { expect, test } from "bun:test";
import type { CanvasSourceDetail } from "./canvas-source-model";
import { canEditManagedImageDetail } from "./canvas-detail-state";

const sourceDetail = {
  connectionId: "system:uploads",
  mediaType: "image/png",
} as CanvasSourceDetail;

const node = {
  type: "image",
  primaryDataUrl: "/api/source-revision-resources/resource-1/content",
  primaryMediaType: "image/png",
  metadata: { canvasPrimaryResourceId: "resource-1" },
};

test("image detail editing uses the managed raster allowlist", () => {
  expect(canEditManagedImageDetail(node as never, sourceDetail)).toBe(true);
  expect(
    canEditManagedImageDetail({ ...node, primaryMediaType: "image/svg+xml" } as never, {
      ...sourceDetail,
      mediaType: "image/svg+xml",
    }),
  ).toBe(false);
  expect(
    canEditManagedImageDetail({ ...node, primaryMediaType: "image/tiff" } as never, {
      ...sourceDetail,
      mediaType: "image/tiff",
    }),
  ).toBe(false);
});
