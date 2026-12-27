import { describe, expect, test } from "bun:test";
import type { ImageEditDocumentV1 } from "@agent-canvas/shared";
import { Mat, b64Vecs } from "tldraw";

import {
  IMAGE_EDITOR_SOURCE_SHAPE_ID,
  IMAGE_EDITOR_REDACTION_STYLE,
  IMAGE_EDITOR_VERSION,
  buildImageEditorDocument,
  imageEditorDocumentToTldraw,
  imageEditorDocumentValidationIssue,
  imageEditorExportGeometry,
  imageEditorToolForShortcut,
  imageEditorToolFromTldraw,
  isManagedImageEditorSourceShape,
  imageEditorVisibleStyleControls,
  readPngDimensions,
  sanitizeImageEditorDocument,
  validateImageEditorSource,
  type ImageEditorSource,
} from "./image-editor-model";

const source: ImageEditorSource = {
  sourceRevisionId: "revision:one",
  resourceId: "resource:base",
  sourceUrl: "https://canvas.example/api/source-revision-resources/resource%3Abase/content",
  blob: new Blob([new Uint8Array([1])], { type: "image/png" }),
  width: 1200,
  height: 800,
  name: "base.png",
  mimeType: "image/png",
  isAnimated: false,
};

function document(): ImageEditDocumentV1 {
  return {
    schemaVersion: 1,
    editorVersion: IMAGE_EDITOR_VERSION,
    base: {
      sourceRevisionId: source.sourceRevisionId,
      resourceId: source.resourceId,
      transform: {
        x: 0,
        y: 0,
        width: 1200,
        height: 800,
        rotation: 0,
        flipX: false,
        flipY: false,
        crop: null,
      },
    },
    canvas: { width: 1200, height: 800 },
    shapes: [],
  };
}

describe("image editor geometry", () => {
  test("keeps source geometry without a transform", () => {
    expect(
      imageEditorExportGeometry({ x: 0, y: 0, width: 1200, height: 800, rotation: 0 }),
    ).toEqual({
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      width: 1200,
      height: 800,
    });
  });

  test("uses cropped visible geometry", () => {
    expect(
      imageEditorExportGeometry({ x: 120, y: 80, width: 900, height: 600, rotation: 0 }),
    ).toEqual({
      bounds: { x: 120, y: 80, width: 900, height: 600 },
      width: 900,
      height: 600,
    });
  });

  test("swaps and rebases geometry after a 90 degree rotation", () => {
    expect(
      imageEditorExportGeometry({ x: 1200, y: 0, width: 1200, height: 800, rotation: Math.PI / 2 }),
    ).toEqual({
      bounds: { x: 400, y: 0, width: 800, height: 1200 },
      width: 800,
      height: 1200,
    });
  });

  test("does not add a pixel from floating point noise at right-angle rotations", () => {
    expect(
      imageEditorExportGeometry({ x: 0, y: 0, width: 1200, height: 800, rotation: Math.PI / 2 }),
    ).toMatchObject({ width: 800, height: 1200 });
    expect(
      imageEditorExportGeometry({ x: 0, y: 0, width: 1200, height: 800, rotation: Math.PI }),
    ).toMatchObject({ width: 1200, height: 800 });
  });
});

describe("image edit document boundary", () => {
  test("maps protocol pixel crop insets back to native normalized crop", () => {
    const saved = document();
    saved.base.transform = {
      ...saved.base.transform,
      x: 0,
      y: 0,
      width: 900,
      height: 600,
      crop: { left: 120, top: 80, right: 180, bottom: 120 },
    };
    saved.canvas = { width: 900, height: 600 };
    const sanitized = sanitizeImageEditorDocument(saved, source);
    expect(sanitized).not.toBeNull();
    const native = imageEditorDocumentToTldraw(sanitized!, source);
    const base = native.shapes.find((shape) => shape.id === IMAGE_EDITOR_SOURCE_SHAPE_ID)!;
    expect(base.props).toMatchObject({
      crop: {
        topLeft: { x: 0.1, y: 0.1 },
        bottomRight: { x: 0.85, y: 0.85 },
      },
    });
  });

  test("rejects unknown fields and arbitrary external references", () => {
    const saved = document() as ImageEditDocumentV1 & { persistenceKey?: string };
    saved.persistenceKey = "should-not-survive";
    expect(sanitizeImageEditorDocument(saved, source)).toBeNull();

    const withUrl = document();
    withUrl.shapes.push({
      id: "shape:text",
      type: "text",
      x: 1,
      y: 1,
      width: 100,
      rotation: 0,
      text: "safe text",
      fontSize: 18,
      fontFamily: "sans",
      fontWeight: "normal",
      align: "left",
      style: { kind: "text", color: "#000000", opacity: 1 },
      url: "https://example.com",
    } as never);
    expect(sanitizeImageEditorDocument(withUrl, source)).toBeNull();
  });

  test("enforces honest opaque black visual redaction", () => {
    const saved = document();
    saved.shapes.push({
      id: "shape:redaction",
      type: "geo",
      geo: "rectangle",
      purpose: "redaction",
      x: 10,
      y: 10,
      width: 100,
      height: 40,
      rotation: 0,
      style: {
        kind: "solid",
        color: "#000000",
        fillColor: "#000000",
        opacity: 0.5,
        strokeWidth: 0,
      },
    });
    expect(sanitizeImageEditorDocument(saved, source)).toBeNull();
  });

  test("rejects arrow references outside the bounded document", () => {
    const saved = document();
    saved.shapes.push({
      id: "shape:arrow",
      type: "arrow",
      x: 0,
      y: 0,
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 10 },
      ],
      arrowheadStart: "none",
      arrowheadEnd: "arrow",
      bindings: { endShapeId: "shape:external" },
      style: { kind: "line", color: "#000000", opacity: 1, strokeWidth: 2, dash: "solid" },
    });
    expect(sanitizeImageEditorDocument(saved, source)).toBeNull();
  });
});

test("reads PNG IHDR geometry", () => {
  const bytes = new Uint8Array(24);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  bytes.set([73, 72, 68, 82], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, 640, false);
  view.setUint32(20, 480, false);
  expect(readPngDimensions(bytes.buffer)).toEqual({ width: 640, height: 480 });
});

test("accepts AVIF now that the saved-edit boundary parses its geometry", () => {
  expect(
    validateImageEditorSource({
      ...source,
      mimeType: "image/avif",
      blob: new Blob([new Uint8Array([1])], { type: "image/avif" }),
    }),
  ).toBeNull();
});

test("requires an absolute HTTP(S) resource URL for tldraw rendering", () => {
  expect(validateImageEditorSource({ ...source, sourceUrl: "/relative/content" })).toBe(
    "The managed image source URL is invalid.",
  );
  expect(validateImageEditorSource({ ...source, sourceUrl: "data:image/png;base64,AA==" })).toBe(
    "The managed image source URL is invalid.",
  );
});

test("identifies only the exact managed base shape for mutation guards", () => {
  expect(isManagedImageEditorSourceShape(IMAGE_EDITOR_SOURCE_SHAPE_ID)).toBe(true);
  expect(isManagedImageEditorSourceShape("shape:user-annotation")).toBe(false);
});

test("locks redaction to an opaque black fill and exposes only relevant tool options", () => {
  expect(IMAGE_EDITOR_REDACTION_STYLE).toEqual({
    geo: "rectangle",
    fill: "fill",
    color: "black",
  });
  expect(imageEditorVisibleStyleControls("select")).toEqual([]);
  expect(imageEditorVisibleStyleControls("redact")).toEqual([]);
  expect(imageEditorVisibleStyleControls("draw")).toEqual(["color", "size"]);
  expect(imageEditorVisibleStyleControls("line")).toEqual(["color", "size", "dash"]);
  expect(imageEditorVisibleStyleControls("geo")).toEqual(["color", "size", "geo", "fill", "dash"]);
  expect(imageEditorVisibleStyleControls("text")).toEqual(["color", "size", "font", "align"]);
});

test("maps editor shortcuts without overriding unknown keys", () => {
  expect(imageEditorToolForShortcut("v")).toBe("select");
  expect(imageEditorToolForShortcut("S")).toBe("geo");
  expect(imageEditorToolForShortcut("r")).toBe("redact");
  expect(imageEditorToolForShortcut("1")).toBeNull();
});

test("reconciles one-shot native tools while preserving the redaction alias", () => {
  expect(imageEditorToolFromTldraw("select.idle", "geo")).toBe("select");
  expect(imageEditorToolFromTldraw("geo.idle", "redact")).toBe("redact");
  expect(imageEditorToolFromTldraw("draw.drawing", "select")).toBe("draw");
});

test("rehydrates redactions with tldraw's genuinely opaque fill variant", () => {
  const saved = document();
  saved.shapes.push({
    id: "shape:redaction",
    type: "geo",
    geo: "rectangle",
    purpose: "redaction",
    x: 10,
    y: 10,
    width: 100,
    height: 40,
    rotation: 0,
    style: {
      kind: "solid",
      color: "#000000",
      fillColor: "#000000",
      opacity: 1,
      strokeWidth: 0,
    },
  });
  const native = imageEditorDocumentToTldraw(saved, source);
  const redaction = native.shapes.find((shape) => shape.id === "shape:redaction");
  expect(redaction?.props).toMatchObject({ color: "black", fill: "fill" });
});

test("identifies the strict boundary that rejected an internally-built document", () => {
  const invalidShape = document();
  invalidShape.shapes.push({
    id: "shape:redaction",
    type: "geo",
    geo: "rectangle",
    purpose: "redaction",
    x: 10,
    y: 10,
    width: 0,
    height: 40,
    rotation: 0,
    style: {
      kind: "solid",
      color: "#000000",
      fillColor: "#000000",
      opacity: 1,
      strokeWidth: 0,
    },
  });
  expect(imageEditorDocumentValidationIssue(invalidShape, source)).toBe("shape 1 (geo) is invalid");

  const invalidCanvas = document();
  invalidCanvas.canvas.width = 0;
  expect(imageEditorDocumentValidationIssue(invalidCanvas, source)).toBe(
    "the source transform or export canvas is invalid",
  );
});

test("serializes freehand points without leaking tldraw's internal z coordinate", () => {
  const base = {
    id: IMAGE_EDITOR_SOURCE_SHAPE_ID,
    type: "image",
    x: 0,
    y: 0,
    rotation: 0,
    props: {
      w: source.width,
      h: source.height,
      crop: null,
      flipX: false,
      flipY: false,
    },
  };
  const freehand = {
    id: "shape:freehand",
    type: "draw",
    opacity: 1,
    props: {
      color: "red",
      size: "m",
      scale: 1,
      scaleX: 1,
      scaleY: 1,
      isClosed: false,
      segments: [
        {
          type: "free",
          path: b64Vecs.encodePoints([
            { x: 10, y: 20, z: 0.4 },
            { x: 30, y: 40, z: 0.6 },
          ]),
        },
      ],
    },
  };
  const saved = buildImageEditorDocument(
    source,
    { getShapePageTransform: () => Mat.Identity() } as never,
    [base, freehand] as never,
    [],
    { bounds: { x: 0, y: 0, width: source.width, height: source.height }, ...source },
  );
  const savedFreehand = saved.shapes[0];
  expect(savedFreehand).toMatchObject({ id: "shape:freehand", type: "freehand" });
  expect(savedFreehand?.type).toBe("freehand");
  if (savedFreehand?.type !== "freehand") throw new Error("Expected a freehand shape.");
  expect(savedFreehand.points.map(({ x, y }) => ({ x, y }))).toEqual([
    { x: 10, y: 20 },
    { x: 30, y: 40 },
  ]);
  expect(savedFreehand.points[0]?.pressure).toBeCloseTo(0.4);
  expect(savedFreehand.points[1]?.pressure).toBeCloseTo(0.6);
  expect(Object.keys(savedFreehand.points[0]!)).toEqual(["x", "y", "pressure"]);
});
