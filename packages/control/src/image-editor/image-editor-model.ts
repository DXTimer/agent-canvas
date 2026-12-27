import type {
  ImageEditArrowShapeV1,
  ImageEditBaseTransformV1,
  ImageEditDocumentV1,
  ImageEditFreehandStyleV1,
  ImageEditShapeV1,
} from "@agent-canvas/shared";
import {
  b64Vecs,
  toRichText,
  renderPlaintextFromRichText,
  type Editor,
  type TLArrowBinding,
  type TLArrowShape,
  type TLDrawShape,
  type TLGeoShape,
  type TLHighlightShape,
  type TLImageShape,
  type TLLineShape,
  type TLShape,
  type TLTextShape,
} from "tldraw";
import { getIndices } from "@tldraw/utils";

export const IMAGE_EDITOR_VERSION = "tldraw-5.1.1" as const;
export const IMAGE_EDITOR_SOURCE_SHAPE_ID = "shape:agent-canvas-image-editor-source" as const;
export const IMAGE_EDITOR_REDACTION_STYLE = {
  geo: "rectangle",
  // In tldraw, `solid` uses the theme's semi-tone color. `fill` is the
  // genuinely opaque color variant required for an honest visual redaction.
  fill: "fill",
  color: "black",
} as const;

export const IMAGE_EDITOR_LIMITS = {
  maxBlobBytes: 100 * 1024 * 1024,
  maxDocumentBytes: 16 * 1024 * 1024,
  maxDimension: 16_384,
  maxPixels: 100_000_000,
  maxShapes: 10_000,
  maxPoints: 100_000,
  maxFreehandPoints: 10_000,
  maxLinePoints: 1_024,
} as const;

const ALLOWED_RASTER_TYPES = new Set([
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const COLOR_BY_STYLE: Record<string, string> = {
  black: "#1D1D1D",
  blue: "#4465E9",
  green: "#099268",
  grey: "#9FA8B2",
  "light-blue": "#4BA1F1",
  "light-green": "#4CB05E",
  "light-red": "#F87777",
  "light-violet": "#E085F4",
  orange: "#E16919",
  red: "#E03131",
  violet: "#AE3EC9",
  white: "#FFFFFF",
  yellow: "#F1AC4B",
};

const STYLE_BY_COLOR = Object.fromEntries(
  Object.entries(COLOR_BY_STYLE).map(([style, color]) => [color, style]),
);

export type ImageEditorSource = {
  sourceRevisionId: string;
  resourceId: string;
  /** The exact same-origin HTTP resource URL rendered by tldraw. */
  sourceUrl: string;
  /** The exact historical managed raster bytes used as this document's base. */
  blob: Blob;
  width: number;
  height: number;
  name: string;
  mimeType: string;
  isAnimated: boolean;
};

export type ImageEditorDocument = ImageEditDocumentV1;

export type ImageEditorSaveResult = {
  blob: Blob;
  width: number;
  height: number;
  document: ImageEditDocumentV1;
};

export type ImageEditorSourceWarning =
  | { kind: "static"; message: null }
  | { kind: "animated"; message: string };

export type ImageEditorExportGeometry = {
  bounds: { x: number; y: number; width: number; height: number };
  width: number;
  height: number;
};

export function isManagedImageEditorSourceShape(shapeId: string) {
  return shapeId === IMAGE_EDITOR_SOURCE_SHAPE_ID;
}

export type ImageEditorStyleControl = "color" | "size" | "geo" | "fill" | "dash" | "font" | "align";

export type ImageEditorTool =
  | "select"
  | "draw"
  | "highlight"
  | "arrow"
  | "line"
  | "geo"
  | "text"
  | "redact"
  | "eraser";

const IMAGE_EDITOR_TOOL_SHORTCUTS: Readonly<Record<string, ImageEditorTool>> = {
  v: "select",
  d: "draw",
  h: "highlight",
  a: "arrow",
  l: "line",
  s: "geo",
  t: "text",
  r: "redact",
  e: "eraser",
};

export function imageEditorToolForShortcut(key: string): ImageEditorTool | null {
  return IMAGE_EDITOR_TOOL_SHORTCUTS[key.toLowerCase()] ?? null;
}

/** Reconciles the toolbar with tldraw after one-shot tools return to selection. */
export function imageEditorToolFromTldraw(
  currentToolId: string,
  requestedTool: ImageEditorTool,
): ImageEditorTool {
  const nativeTool = currentToolId.split(".", 1)[0];
  if (nativeTool === "select") return "select";
  if (nativeTool === "geo") return requestedTool === "redact" ? "redact" : "geo";
  if (
    nativeTool === "draw" ||
    nativeTool === "highlight" ||
    nativeTool === "arrow" ||
    nativeTool === "line" ||
    nativeTool === "text" ||
    nativeTool === "eraser"
  ) {
    return nativeTool;
  }
  return requestedTool;
}

export function imageEditorVisibleStyleControls(
  tool: ImageEditorTool,
): readonly ImageEditorStyleControl[] {
  switch (tool) {
    case "draw":
    case "highlight":
      return ["color", "size"];
    case "arrow":
    case "line":
      return ["color", "size", "dash"];
    case "geo":
      return ["color", "size", "geo", "fill", "dash"];
    case "text":
      return ["color", "size", "font", "align"];
    default:
      return [];
  }
}

export function imageEditorSourceWarning(
  source: Pick<ImageEditorSource, "isAnimated">,
): ImageEditorSourceWarning {
  if (!source.isAnimated) return { kind: "static", message: null };
  return {
    kind: "animated",
    message: "This image is animated. Editing and PNG export preserve a single static frame.",
  };
}

export function validateImageEditorSource(source: ImageEditorSource): string | null {
  if (!validToken(source.sourceRevisionId, 300) || !validToken(source.resourceId, 300)) {
    return "The managed image lineage is invalid.";
  }
  try {
    const sourceUrl = new URL(source.sourceUrl);
    if (sourceUrl.protocol !== "http:" && sourceUrl.protocol !== "https:") {
      return "The managed image source URL is invalid.";
    }
  } catch {
    return "The managed image source URL is invalid.";
  }
  if (!ALLOWED_RASTER_TYPES.has(source.mimeType.toLowerCase())) {
    return "The managed image is not a supported raster format.";
  }
  if (source.blob.size <= 0 || source.blob.size > IMAGE_EDITOR_LIMITS.maxBlobBytes) {
    return "The managed image file size is outside the editor limit.";
  }
  if (source.blob.type && source.blob.type.toLowerCase() !== source.mimeType.toLowerCase()) {
    return "The managed image MIME type does not match its blob.";
  }
  if (!validDimension(source.width) || !validDimension(source.height)) {
    return "The managed image dimensions are invalid.";
  }
  if (source.width * source.height > IMAGE_EDITOR_LIMITS.maxPixels) {
    return "The managed image has too many pixels for the editor.";
  }
  return null;
}

/** Returns integer export bounds that completely contain the visible, rotated base raster. */
export function imageEditorExportGeometry(transform: {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
}): ImageEditorExportGeometry {
  const cosine = Math.cos(transform.rotation);
  const sine = Math.sin(transform.rotation);
  const points = [
    [0, 0],
    [transform.width, 0],
    [transform.width, transform.height],
    [0, transform.height],
  ].map(([x, y]) => ({
    x: snapNearInteger(transform.x + x * cosine - y * sine),
    y: snapNearInteger(transform.y + x * sine + y * cosine),
  }));
  const left = Math.floor(Math.min(...points.map((point) => point.x)));
  const top = Math.floor(Math.min(...points.map((point) => point.y)));
  const right = Math.ceil(Math.max(...points.map((point) => point.x)));
  const bottom = Math.ceil(Math.max(...points.map((point) => point.y)));
  const width = Math.max(1, right - left);
  const height = Math.max(1, bottom - top);
  if (!validCanvas(width, height)) throw new Error("The transformed image exceeds export limits.");
  return { bounds: { x: left, y: top, width, height }, width, height };
}

export function buildImageEditorDocument(
  source: Pick<ImageEditorSource, "sourceRevisionId" | "resourceId" | "width" | "height">,
  editor: Editor,
  shapes: readonly TLShape[],
  bindings: readonly TLArrowBinding[],
  geometry: ImageEditorExportGeometry,
): ImageEditDocumentV1 {
  const sourceShape = shapes.find(
    (shape): shape is TLImageShape =>
      shape.id === IMAGE_EDITOR_SOURCE_SHAPE_ID && shape.type === "image",
  );
  if (!sourceShape) throw new Error("The managed source image is missing from the edit document.");
  const offset = { x: geometry.bounds.x, y: geometry.bounds.y };
  const bindingByTerminal = new Map<string, string>();
  for (const binding of bindings) {
    // The immutable base is represented by `base`, not a protocol shape reference.
    if (binding.toId !== sourceShape.id) {
      bindingByTerminal.set(`${binding.fromId}:${binding.props.terminal}`, binding.toId);
    }
  }
  const protocolShapes: ImageEditShapeV1[] = [];
  let pointCount = 0;
  for (const shape of shapes) {
    if (shape.id === sourceShape.id) continue;
    const converted = convertTldrawShape(editor, shape, offset, bindingByTerminal);
    if (!converted) throw new Error(`Unsupported image edit shape: ${shape.type}.`);
    if (converted.type === "freehand" || converted.type === "line")
      pointCount += converted.points.length;
    else if (converted.type === "arrow") pointCount += 2;
    if (pointCount > IMAGE_EDITOR_LIMITS.maxPoints) {
      throw new Error("The image edit contains too many points to save safely.");
    }
    protocolShapes.push(converted);
  }
  if (protocolShapes.length > IMAGE_EDITOR_LIMITS.maxShapes) {
    throw new Error("The image edit contains too many shapes to save safely.");
  }

  const document: ImageEditDocumentV1 = {
    schemaVersion: 1,
    editorVersion: IMAGE_EDITOR_VERSION,
    base: {
      sourceRevisionId: source.sourceRevisionId,
      resourceId: source.resourceId,
      transform: sourceTransformToDocument(source, sourceShape, offset),
    },
    canvas: { width: geometry.width, height: geometry.height },
    shapes: protocolShapes,
  };
  const sanitized = sanitizeImageEditorDocument(document, source);
  if (!sanitized) {
    throw new Error(
      `The image edit document failed strict validation: ${imageEditorDocumentValidationIssue(document, source)}.`,
    );
  }
  return sanitized;
}

/**
 * Narrows an internally-built document failure without exposing the document's content.
 * This is deliberately coarse: it identifies the invalid boundary while keeping source
 * identifiers, annotation text, and geometry out of UI errors and logs.
 */
export function imageEditorDocumentValidationIssue(
  document: ImageEditDocumentV1,
  source: Pick<ImageEditorSource, "sourceRevisionId" | "resourceId" | "width" | "height">,
) {
  if (sanitizeImageEditorDocument(document, source)) return null;

  const withoutShapes: ImageEditDocumentV1 = { ...document, shapes: [] };
  if (!sanitizeImageEditorDocument(withoutShapes, source)) {
    return "the source transform or export canvas is invalid";
  }

  for (const [index, shape] of document.shapes.entries()) {
    const isolatedShape = shape.type === "arrow" ? { ...shape, bindings: {} } : shape;
    const isolated: ImageEditDocumentV1 = { ...document, shapes: [isolatedShape] };
    if (!sanitizeImageEditorDocument(isolated, source)) {
      return `shape ${index + 1} (${shape.type}) is invalid`;
    }
  }

  const ids = new Set<string>();
  for (const shape of document.shapes) {
    if (ids.has(shape.id)) return "two shapes have the same identifier";
    ids.add(shape.id);
  }
  return "a shape binding or aggregate document limit is invalid";
}

export function imageEditorDocumentToTldraw(
  document: ImageEditDocumentV1,
  source: Pick<ImageEditorSource, "width" | "height">,
) {
  const transform = document.base.transform;
  const crop = transform.crop;
  const shapes: Array<Record<string, unknown>> = [
    {
      id: IMAGE_EDITOR_SOURCE_SHAPE_ID,
      type: "image",
      x: transform.x,
      y: transform.y,
      rotation: degreesToRadians(transform.rotation),
      opacity: 1,
      props: {
        w: transform.width,
        h: transform.height,
        playing: false,
        url: "",
        assetId: "asset:agent-canvas-image-editor-source",
        crop: crop
          ? {
              topLeft: { x: crop.left / source.width, y: crop.top / source.height },
              bottomRight: {
                x: 1 - crop.right / source.width,
                y: 1 - crop.bottom / source.height,
              },
            }
          : null,
        flipX: transform.flipX,
        flipY: transform.flipY,
        altText: "Managed source image",
      },
    },
  ];
  const bindings: Array<Record<string, unknown>> = [];
  for (const shape of document.shapes) {
    if (shape.type === "geo") {
      const redaction = shape.purpose === "redaction";
      shapes.push({
        id: shape.id,
        type: "geo",
        x: shape.x,
        y: shape.y,
        rotation: degreesToRadians(shape.rotation),
        opacity: shape.style.opacity,
        props: {
          geo: shape.geo,
          w: shape.width,
          h: shape.height,
          color: redaction ? "black" : tldrawColorStyle(shape.style.color),
          fill: redaction
            ? IMAGE_EDITOR_REDACTION_STYLE.fill
            : shape.style.fillColor
              ? "solid"
              : "none",
          dash: "solid",
          size: tldrawSizeStyle(shape.style.strokeWidth),
          url: "",
          growY: 0,
          scale: 1,
          richText: toRichText(""),
        },
      });
    } else if (shape.type === "freehand") {
      const isHighlight = shape.style.kind === "highlight";
      const points = shape.points.map((point) => ({
        x: point.x,
        y: point.y,
        z: point.pressure ?? 0.5,
      }));
      shapes.push({
        id: shape.id,
        type: isHighlight ? "highlight" : "draw",
        x: shape.x,
        y: shape.y,
        opacity: shape.style.opacity,
        props: {
          color: isHighlight ? "yellow" : tldrawColorStyle(shape.style.color),
          size: tldrawSizeStyle(shape.style.strokeWidth),
          segments: [{ type: "free", path: b64Vecs.encodePoints(points) }],
          isComplete: true,
          isPen: shape.points.some((point) => point.pressure !== undefined),
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          ...(isHighlight ? {} : { fill: "none", dash: "draw", isClosed: shape.closed }),
        },
      });
    } else if (shape.type === "line") {
      const indices = getIndices(shape.points.length);
      shapes.push({
        id: shape.id,
        type: "line",
        x: shape.x,
        y: shape.y,
        opacity: shape.style.opacity,
        props: {
          color: tldrawColorStyle(shape.style.color),
          dash: shape.style.dash,
          size: tldrawSizeStyle(shape.style.strokeWidth),
          spline: "line",
          points: Object.fromEntries(
            shape.points.map((point, index) => [
              `p${index}`,
              { id: `p${index}`, index: indices[index], x: point.x, y: point.y },
            ]),
          ),
          scale: 1,
        },
      });
    } else if (shape.type === "arrow") {
      shapes.push({
        id: shape.id,
        type: "arrow",
        x: shape.x,
        y: shape.y,
        opacity: shape.style.opacity,
        props: {
          color: tldrawColorStyle(shape.style.color),
          dash: shape.style.dash,
          size: tldrawSizeStyle(shape.style.strokeWidth),
          start: shape.points[0],
          end: shape.points[1],
          arrowheadStart: shape.arrowheadStart,
          arrowheadEnd: shape.arrowheadEnd,
          richText: toRichText(""),
        },
      });
      for (const [terminal, toShapeId] of [
        ["start", shape.bindings.startShapeId],
        ["end", shape.bindings.endShapeId],
      ] as const) {
        if (!toShapeId) continue;
        bindings.push({
          id: `binding:${shape.id.slice(6)}-${terminal}`,
          type: "arrow",
          fromId: shape.id,
          toId: toShapeId,
          props: {
            terminal,
            normalizedAnchor: { x: 0.5, y: 0.5 },
            isExact: false,
            isPrecise: false,
            snap: "edge",
          },
        });
      }
    } else {
      const size = tldrawTextSize(shape.fontSize);
      const scale = shape.fontSize / nativeFontSize(size);
      shapes.push({
        id: shape.id,
        type: "text",
        x: shape.x,
        y: shape.y,
        rotation: degreesToRadians(shape.rotation),
        opacity: shape.style.opacity,
        props: {
          color: tldrawColorStyle(shape.style.color),
          size,
          font: shape.fontFamily,
          textAlign:
            shape.align === "center" ? "middle" : shape.align === "right" ? "end" : "start",
          w: shape.width / scale,
          richText: toRichText(shape.text),
          scale,
          autoSize: false,
        },
      });
    }
  }
  return { shapes, bindings };
}

/** Strictly clones a V1 document, rejecting unknown fields, unbounded data, and external refs. */
export function sanitizeImageEditorDocument(
  input: unknown,
  source: Pick<ImageEditorSource, "sourceRevisionId" | "resourceId" | "width" | "height">,
): ImageEditDocumentV1 | null {
  if (!isExactRecord(input, ["schemaVersion", "editorVersion", "base", "canvas", "shapes"]))
    return null;
  if (input.schemaVersion !== 1 || input.editorVersion !== IMAGE_EDITOR_VERSION) return null;
  if (!isExactRecord(input.base, ["sourceRevisionId", "resourceId", "transform"])) return null;
  if (
    input.base.sourceRevisionId !== source.sourceRevisionId ||
    input.base.resourceId !== source.resourceId ||
    !isExactRecord(input.canvas, ["width", "height"]) ||
    !validDimension(input.canvas.width) ||
    !validDimension(input.canvas.height) ||
    !validCanvas(input.canvas.width, input.canvas.height) ||
    !Array.isArray(input.shapes) ||
    input.shapes.length > IMAGE_EDITOR_LIMITS.maxShapes
  ) {
    return null;
  }
  const transform = sanitizeBaseTransform(input.base.transform, source);
  if (!transform) return null;
  const ids = new Set<string>();
  const shapes: ImageEditShapeV1[] = [];
  let pointCount = 0;
  for (const value of input.shapes) {
    const shape = sanitizeProtocolShape(value, input.canvas.width, input.canvas.height);
    if (!shape || ids.has(shape.id)) return null;
    ids.add(shape.id);
    if (shape.type === "freehand" || shape.type === "line") pointCount += shape.points.length;
    else if (shape.type === "arrow") pointCount += 2;
    if (pointCount > IMAGE_EDITOR_LIMITS.maxPoints) return null;
    shapes.push(shape);
  }
  for (const shape of shapes) {
    if (shape.type !== "arrow") continue;
    const refs = [shape.bindings.startShapeId, shape.bindings.endShapeId];
    if (refs.some((id) => id && (!ids.has(id) || id === shape.id))) return null;
  }
  const result: ImageEditDocumentV1 = {
    schemaVersion: 1,
    editorVersion: IMAGE_EDITOR_VERSION,
    base: {
      sourceRevisionId: source.sourceRevisionId,
      resourceId: source.resourceId,
      transform,
    },
    canvas: { width: input.canvas.width, height: input.canvas.height },
    shapes,
  };
  return encodedSize(result) <= IMAGE_EDITOR_LIMITS.maxDocumentBytes ? result : null;
}

export async function assertPngGeometry(blob: Blob, expectedWidth: number, expectedHeight: number) {
  if (blob.type !== "image/png") throw new Error("The image editor did not return a PNG.");
  const dimensions = readPngDimensions(await blob.arrayBuffer());
  if (!dimensions || dimensions.width !== expectedWidth || dimensions.height !== expectedHeight) {
    throw new Error(
      `PNG geometry mismatch: expected ${expectedWidth}×${expectedHeight}, received ${dimensions?.width ?? "unknown"}×${dimensions?.height ?? "unknown"}.`,
    );
  }
}

export function readPngDimensions(buffer: ArrayBuffer): { width: number; height: number } | null {
  if (buffer.byteLength < 24) return null;
  const bytes = new Uint8Array(buffer);
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (!signature.every((value, index) => bytes[index] === value)) return null;
  if (String.fromCharCode(...bytes.slice(12, 16)) !== "IHDR") return null;
  const view = new DataView(buffer);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return width > 0 && height > 0 ? { width, height } : null;
}

function sourceTransformToDocument(
  source: Pick<ImageEditorSource, "width" | "height">,
  shape: TLImageShape,
  offset: { x: number; y: number },
): ImageEditBaseTransformV1 {
  const crop = shape.props.crop;
  return {
    x: shape.x - offset.x,
    y: shape.y - offset.y,
    width: shape.props.w,
    height: shape.props.h,
    rotation: radiansToDegrees(shape.rotation),
    flipX: shape.props.flipX,
    flipY: shape.props.flipY,
    crop: crop
      ? {
          left: crop.topLeft.x * source.width,
          top: crop.topLeft.y * source.height,
          right: (1 - crop.bottomRight.x) * source.width,
          bottom: (1 - crop.bottomRight.y) * source.height,
        }
      : null,
  };
}

function convertTldrawShape(
  editor: Editor,
  shape: TLShape,
  offset: { x: number; y: number },
  bindingByTerminal: Map<string, string>,
): ImageEditShapeV1 | null {
  const pageTransform = editor.getShapePageTransform(shape);
  const origin = pageTransform.applyToPoint({ x: 0, y: 0 });
  const x = origin.x - offset.x;
  const y = origin.y - offset.y;
  switch (shape.type) {
    case "geo": {
      const geo = shape as TLGeoShape;
      if (geo.props.geo !== "rectangle" && geo.props.geo !== "ellipse") return null;
      const redaction =
        geo.props.geo === "rectangle" &&
        geo.props.fill === IMAGE_EDITOR_REDACTION_STYLE.fill &&
        geo.props.color === "black" &&
        geo.opacity === 1;
      return {
        id: geo.id,
        type: "geo",
        geo: geo.props.geo,
        purpose: redaction ? "redaction" : "annotation",
        x,
        y,
        width: geo.props.w * geo.props.scale,
        height: geo.props.h * geo.props.scale,
        rotation: radiansToDegrees(pageTransform.rotation()),
        style: redaction
          ? { kind: "solid", color: "#000000", fillColor: "#000000", opacity: 1, strokeWidth: 0 }
          : {
              kind: "solid",
              color: nativeColor(geo.props.color),
              fillColor: geo.props.fill === "none" ? null : nativeColor(geo.props.color),
              opacity: geo.opacity,
              strokeWidth: nativeStrokeWidth(geo.props.size),
            },
      };
    }
    case "draw":
    case "highlight": {
      const freehand = shape as TLDrawShape | TLHighlightShape;
      const points = freehand.props.segments.flatMap((segment) =>
        b64Vecs.decodePoints(segment.path),
      );
      if (points.length < 2 || points.length > IMAGE_EDITOR_LIMITS.maxFreehandPoints) return null;
      return {
        id: freehand.id,
        type: "freehand",
        x: 0,
        y: 0,
        points: points.map((point) => {
          const transformed = pageTransform.applyToPoint({
            x: point.x * freehand.props.scale * freehand.props.scaleX,
            y: point.y * freehand.props.scale * freehand.props.scaleY,
          });
          // Mat.applyToPoint returns a Vec whose enumerable `z` coordinate is
          // internal to tldraw. Serialize only protocol-owned point fields.
          return {
            x: transformed.x - offset.x,
            y: transformed.y - offset.y,
            ...(point.z === undefined ? {} : { pressure: clamp(point.z, 0, 1) }),
          };
        }),
        closed: shape.type === "draw" ? (shape as TLDrawShape).props.isClosed : false,
        style: {
          kind: shape.type === "highlight" ? "highlight" : "draw",
          color:
            shape.type === "highlight"
              ? highlightColor(freehand.props.color)
              : nativeColor(freehand.props.color),
          opacity: freehand.opacity,
          strokeWidth: nativeStrokeWidth(freehand.props.size),
        },
      };
    }
    case "line": {
      const line = shape as TLLineShape;
      const points = Object.values(line.props.points)
        .sort((a, b) => String(a.index).localeCompare(String(b.index)))
        .map((point) =>
          pageTransform.applyToPoint({
            x: point.x * line.props.scale,
            y: point.y * line.props.scale,
          }),
        )
        .map((point) => ({ x: point.x - offset.x, y: point.y - offset.y }));
      if (points.length < 2 || points.length > IMAGE_EDITOR_LIMITS.maxLinePoints) return null;
      return {
        id: line.id,
        type: "line",
        x: 0,
        y: 0,
        points,
        style: lineStyle(line.props.color, line.opacity, line.props.size, line.props.dash),
      };
    }
    case "arrow": {
      const arrow = shape as TLArrowShape;
      const start = pageTransform.applyToPoint({
        x: arrow.props.start.x * arrow.props.scale,
        y: arrow.props.start.y * arrow.props.scale,
      });
      const end = pageTransform.applyToPoint({
        x: arrow.props.end.x * arrow.props.scale,
        y: arrow.props.end.y * arrow.props.scale,
      });
      return {
        id: arrow.id,
        type: "arrow",
        x: 0,
        y: 0,
        points: [
          { x: start.x - offset.x, y: start.y - offset.y },
          { x: end.x - offset.x, y: end.y - offset.y },
        ],
        arrowheadStart: protocolArrowhead(arrow.props.arrowheadStart),
        arrowheadEnd: protocolArrowhead(arrow.props.arrowheadEnd),
        bindings: {
          ...(bindingByTerminal.get(`${arrow.id}:start`)
            ? { startShapeId: bindingByTerminal.get(`${arrow.id}:start`) }
            : {}),
          ...(bindingByTerminal.get(`${arrow.id}:end`)
            ? { endShapeId: bindingByTerminal.get(`${arrow.id}:end`) }
            : {}),
        },
        style: lineStyle(arrow.props.color, arrow.opacity, arrow.props.size, arrow.props.dash),
      };
    }
    case "text": {
      const text = shape as TLTextShape;
      const content = renderPlaintextFromRichText(editor, text.props.richText).slice(0, 20_000);
      if (!content) return null;
      return {
        id: text.id,
        type: "text",
        x,
        y,
        width: text.props.w * text.props.scale,
        rotation: radiansToDegrees(pageTransform.rotation()),
        text: content,
        fontSize: nativeFontSize(text.props.size) * text.props.scale,
        fontFamily:
          text.props.font === "serif" ? "serif" : text.props.font === "mono" ? "mono" : "sans",
        fontWeight: "normal",
        align:
          text.props.textAlign === "middle"
            ? "center"
            : text.props.textAlign === "end"
              ? "right"
              : "left",
        style: { kind: "text", color: nativeColor(text.props.color), opacity: text.opacity },
      };
    }
    default:
      return null;
  }
}

function sanitizeBaseTransform(
  value: unknown,
  source: Pick<ImageEditorSource, "width" | "height">,
): ImageEditBaseTransformV1 | null {
  if (!isExactRecord(value, ["x", "y", "width", "height", "rotation", "flipX", "flipY", "crop"]))
    return null;
  if (
    !finite(value.x) ||
    !finite(value.y) ||
    !positiveDimension(value.width) ||
    !positiveDimension(value.height) ||
    !validRotation(value.rotation) ||
    typeof value.flipX !== "boolean" ||
    typeof value.flipY !== "boolean"
  )
    return null;
  let crop: ImageEditBaseTransformV1["crop"] = null;
  if (value.crop !== null) {
    if (!isExactRecord(value.crop, ["left", "top", "right", "bottom"])) return null;
    const { left, top, right, bottom } = value.crop;
    if (![left, top, right, bottom].every(nonNegativeFinite)) return null;
    if (
      (left as number) + (right as number) >= source.width ||
      (top as number) + (bottom as number) >= source.height
    )
      return null;
    crop = { left, top, right, bottom } as NonNullable<ImageEditBaseTransformV1["crop"]>;
  }
  return {
    x: value.x,
    y: value.y,
    width: value.width,
    height: value.height,
    rotation: value.rotation,
    flipX: value.flipX,
    flipY: value.flipY,
    crop,
  };
}

function sanitizeProtocolShape(
  value: unknown,
  width: number,
  height: number,
): ImageEditShapeV1 | null {
  if (
    !isRecord(value) ||
    !validToken(value.id, 120) ||
    !boundedCoordinate(value.x, width) ||
    !boundedCoordinate(value.y, height)
  )
    return null;
  if (value.type === "geo") {
    if (
      !isExactRecord(value, [
        "id",
        "type",
        "geo",
        "purpose",
        "x",
        "y",
        "width",
        "height",
        "rotation",
        "groupId",
        "style",
      ])
    )
      return null;
    if (
      (value.geo !== "rectangle" && value.geo !== "ellipse") ||
      (value.purpose !== "annotation" && value.purpose !== "redaction")
    )
      return null;
    const style = sanitizeSolidStyle(value.style);
    if (
      !style ||
      !positiveDimension(value.width) ||
      !positiveDimension(value.height) ||
      !validRotation(value.rotation) ||
      !validGroup(value.groupId)
    )
      return null;
    if (
      value.purpose === "redaction" &&
      (value.geo !== "rectangle" ||
        style.color !== "#000000" ||
        style.fillColor !== "#000000" ||
        style.opacity !== 1 ||
        style.strokeWidth !== 0)
    )
      return null;
    return {
      id: value.id,
      type: "geo",
      geo: value.geo,
      purpose: value.purpose,
      x: value.x,
      y: value.y,
      width: value.width,
      height: value.height,
      rotation: value.rotation,
      ...(value.groupId ? { groupId: value.groupId } : {}),
      style,
    };
  }
  if (value.type === "freehand") {
    if (
      !isExactRecord(value, ["id", "type", "x", "y", "points", "closed", "groupId", "style"]) ||
      !Array.isArray(value.points) ||
      value.points.length < 2 ||
      value.points.length > IMAGE_EDITOR_LIMITS.maxFreehandPoints ||
      typeof value.closed !== "boolean" ||
      !validGroup(value.groupId)
    )
      return null;
    const points = value.points.map((point) => sanitizePoint(point, width, height, true));
    const style = sanitizeFreehandStyle(value.style);
    if (points.some((point) => !point) || !style) return null;
    return {
      id: value.id,
      type: "freehand",
      x: value.x,
      y: value.y,
      points: points as Array<{ x: number; y: number; pressure?: number }>,
      closed: value.closed,
      ...(value.groupId ? { groupId: value.groupId } : {}),
      style,
    };
  }
  if (value.type === "text") {
    if (
      !isExactRecord(value, [
        "id",
        "type",
        "x",
        "y",
        "width",
        "rotation",
        "text",
        "fontSize",
        "fontFamily",
        "fontWeight",
        "align",
        "groupId",
        "style",
      ]) ||
      !positiveDimension(value.width) ||
      !validRotation(value.rotation) ||
      typeof value.text !== "string" ||
      !value.text ||
      value.text.length > 20_000 ||
      value.text.includes("\0") ||
      !["sans", "serif", "mono"].includes(String(value.fontFamily)) ||
      !["normal", "bold"].includes(String(value.fontWeight)) ||
      !["left", "center", "right"].includes(String(value.align)) ||
      !range(value.fontSize, 1, 512) ||
      !validGroup(value.groupId)
    )
      return null;
    const style = sanitizeTextStyle(value.style);
    if (!style) return null;
    return {
      id: value.id,
      type: "text",
      x: value.x,
      y: value.y,
      width: value.width,
      rotation: value.rotation,
      text: value.text,
      fontSize: value.fontSize,
      fontFamily: value.fontFamily as "sans" | "serif" | "mono",
      fontWeight: value.fontWeight as "normal" | "bold",
      align: value.align as "left" | "center" | "right",
      ...(value.groupId ? { groupId: value.groupId } : {}),
      style,
    };
  }
  if (value.type === "line" || value.type === "arrow") {
    const arrow = value.type === "arrow";
    const keys = arrow
      ? [
          "id",
          "type",
          "x",
          "y",
          "points",
          "arrowheadStart",
          "arrowheadEnd",
          "bindings",
          "groupId",
          "style",
        ]
      : ["id", "type", "x", "y", "points", "groupId", "style"];
    if (
      !isExactRecord(value, keys) ||
      !Array.isArray(value.points) ||
      value.points.length < 2 ||
      value.points.length > (arrow ? 2 : IMAGE_EDITOR_LIMITS.maxLinePoints) ||
      !validGroup(value.groupId)
    )
      return null;
    const points = value.points.map((point) => sanitizePoint(point, width, height, false));
    const style = sanitizeLineStyle(value.style);
    if (points.some((point) => !point) || !style) return null;
    if (!arrow)
      return {
        id: value.id,
        type: "line",
        x: value.x,
        y: value.y,
        points: points as Array<{ x: number; y: number }>,
        ...(value.groupId ? { groupId: value.groupId } : {}),
        style,
      };
    if (
      !["none", "arrow", "triangle", "diamond"].includes(String(value.arrowheadStart)) ||
      !["none", "arrow", "triangle", "diamond"].includes(String(value.arrowheadEnd)) ||
      !isExactRecord(value.bindings, ["startShapeId", "endShapeId"]) ||
      !validOptionalToken(value.bindings.startShapeId, 120) ||
      !validOptionalToken(value.bindings.endShapeId, 120)
    )
      return null;
    return {
      id: value.id,
      type: "arrow",
      x: value.x,
      y: value.y,
      points: points as [{ x: number; y: number }, { x: number; y: number }],
      arrowheadStart: value.arrowheadStart as ImageEditArrowShapeV1["arrowheadStart"],
      arrowheadEnd: value.arrowheadEnd as ImageEditArrowShapeV1["arrowheadEnd"],
      bindings: {
        ...(value.bindings.startShapeId ? { startShapeId: value.bindings.startShapeId } : {}),
        ...(value.bindings.endShapeId ? { endShapeId: value.bindings.endShapeId } : {}),
      },
      ...(value.groupId ? { groupId: value.groupId } : {}),
      style,
    };
  }
  return null;
}

function sanitizePoint(value: unknown, width: number, height: number, pressure: boolean) {
  if (
    !isExactRecord(value, pressure ? ["x", "y", "pressure"] : ["x", "y"]) ||
    !boundedCoordinate(value.x, width) ||
    !boundedCoordinate(value.y, height) ||
    (value.pressure !== undefined && (!pressure || !range(value.pressure, 0, 1)))
  )
    return null;
  return {
    x: value.x,
    y: value.y,
    ...(value.pressure === undefined ? {} : { pressure: value.pressure }),
  };
}

function sanitizeSolidStyle(value: unknown) {
  if (
    !isExactRecord(value, ["kind", "color", "fillColor", "opacity", "strokeWidth"]) ||
    value.kind !== "solid" ||
    !validColor(value.color) ||
    (value.fillColor !== null && !validColor(value.fillColor)) ||
    !range(value.opacity, 0, 1) ||
    !range(value.strokeWidth, 0, 256)
  )
    return null;
  return {
    kind: "solid" as const,
    color: value.color.toUpperCase(),
    fillColor: value.fillColor === null ? null : value.fillColor.toUpperCase(),
    opacity: value.opacity,
    strokeWidth: value.strokeWidth,
  };
}
function sanitizeFreehandStyle(value: unknown): ImageEditFreehandStyleV1 | null {
  if (
    !isExactRecord(value, ["kind", "color", "opacity", "strokeWidth"]) ||
    (value.kind !== "draw" && value.kind !== "highlight") ||
    !validColor(value.color) ||
    !range(value.opacity, 0, 1) ||
    !range(value.strokeWidth, 0.25, 256)
  )
    return null;
  return {
    kind: value.kind,
    color: value.color.toUpperCase(),
    opacity: value.opacity,
    strokeWidth: value.strokeWidth,
  };
}
function sanitizeTextStyle(value: unknown) {
  if (
    !isExactRecord(value, ["kind", "color", "opacity"]) ||
    value.kind !== "text" ||
    !validColor(value.color) ||
    !range(value.opacity, 0, 1)
  )
    return null;
  return { kind: "text" as const, color: value.color.toUpperCase(), opacity: value.opacity };
}
function sanitizeLineStyle(value: unknown) {
  if (
    !isExactRecord(value, ["kind", "color", "opacity", "strokeWidth", "dash"]) ||
    value.kind !== "line" ||
    !validColor(value.color) ||
    !range(value.opacity, 0, 1) ||
    !range(value.strokeWidth, 0.25, 256) ||
    !["solid", "dashed", "dotted"].includes(String(value.dash))
  )
    return null;
  return {
    kind: "line" as const,
    color: value.color.toUpperCase(),
    opacity: value.opacity,
    strokeWidth: value.strokeWidth,
    dash: value.dash as "solid" | "dashed" | "dotted",
  };
}

function lineStyle(color: string, opacity: number, size: string, dash: string) {
  return {
    kind: "line" as const,
    color: nativeColor(color),
    opacity,
    strokeWidth: nativeStrokeWidth(size),
    dash:
      dash === "dashed"
        ? ("dashed" as const)
        : dash === "dotted"
          ? ("dotted" as const)
          : ("solid" as const),
  };
}
function protocolArrowhead(value: string): ImageEditArrowShapeV1["arrowheadStart"] {
  return value === "none" || value === "triangle" || value === "diamond" ? value : "arrow";
}
function nativeColor(value: string) {
  return COLOR_BY_STYLE[value] ?? "#1D1D1D";
}
function highlightColor(value: string) {
  return value === "yellow" || value === "black" ? "#FDDD00" : nativeColor(value);
}
export function tldrawColorStyle(value: string) {
  return STYLE_BY_COLOR[value.toUpperCase()] ?? "black";
}
export function tldrawSizeStyle(width: number) {
  return width <= 1 ? "s" : width <= 2 ? "m" : width <= 4 ? "l" : "xl";
}
function nativeStrokeWidth(size: string) {
  return size === "s" ? 1 : size === "l" ? 4 : size === "xl" ? 8 : 2;
}
function nativeFontSize(size: string) {
  return size === "s" ? 18 : size === "l" ? 36 : size === "xl" ? 48 : 24;
}
export function tldrawTextSize(fontSize: number) {
  return fontSize <= 18 ? "s" : fontSize <= 24 ? "m" : fontSize <= 36 ? "l" : "xl";
}

function validToken(value: unknown, maximum: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximum &&
    /^[A-Za-z0-9][A-Za-z0-9._+:/-]*$/.test(value)
  );
}
function validOptionalToken(value: unknown, maximum: number): value is string | undefined {
  return value === undefined || validToken(value, maximum);
}
function validGroup(value: unknown) {
  return validOptionalToken(value, 120);
}
function validColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}
function validDimension(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    Number(value) > 0 &&
    Number(value) <= IMAGE_EDITOR_LIMITS.maxDimension
  );
}
function positiveDimension(value: unknown): value is number {
  return finite(value) && value > 0 && value <= IMAGE_EDITOR_LIMITS.maxDimension * 4;
}
function boundedCoordinate(value: unknown, dimension: number): value is number {
  return range(value, -dimension * 4, dimension * 4);
}
function validRotation(value: unknown): value is number {
  return range(value, -360, 360);
}
function nonNegativeFinite(value: unknown): value is number {
  return finite(value) && value >= 0;
}
function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
function range(value: unknown, min: number, max: number): value is number {
  return finite(value) && value >= min && value <= max;
}
function validCanvas(width: number, height: number) {
  return width * height <= IMAGE_EDITOR_LIMITS.maxPixels;
}
function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}
function snapNearInteger(value: number) {
  const rounded = Math.round(value);
  return Math.abs(value - rounded) < 1e-8 ? rounded : value;
}
function radiansToDegrees(value: number) {
  const degrees = (value * 180) / Math.PI;
  return Math.max(-360, Math.min(360, degrees));
}
function degreesToRadians(value: number) {
  return (value * Math.PI) / 180;
}
function encodedSize(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function isExactRecord(
  value: unknown,
  allowed: readonly string[],
): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).every((key) => allowed.includes(key));
}
