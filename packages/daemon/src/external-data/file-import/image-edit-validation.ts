import type {
  CreateSavedImageEditRequest,
  ImageEditDocumentV1,
  ImageEditShapeV1,
} from "@agent-canvas/shared";
import {
  IMAGE_EDIT_DOCUMENT_MEDIA_TYPE,
  IMAGE_EDIT_DOCUMENT_SCHEMA_VERSION,
} from "@agent-canvas/shared";

const SHA256 = /^[a-f0-9]{64}$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._+:/-]*$/;
const EDITOR_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+/-]*$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;
const MAX_EXPORT_DIMENSION = 16_384;
const MAX_EXPORT_PIXELS = 100_000_000;
const MAX_SHAPES = 10_000;
const MAX_POINTS = 100_000;

export function validateCreateSavedImageEditRequest(
  value: CreateSavedImageEditRequest,
): Required<Omit<CreateSavedImageEditRequest, "rendered" | "editDocument">> &
  Pick<CreateSavedImageEditRequest, "rendered" | "editDocument"> {
  record(value, "saved image edit request");
  exactKeys(value, [
    "idempotencyKey",
    "sourceItemId",
    "expectedParentRevisionId",
    "documentBaseRevisionId",
    "basePrimaryResourceId",
    "saveMode",
    "rendered",
    "editDocument",
  ]);
  const idempotencyKey = text(value.idempotencyKey, "idempotency key", 512);
  const sourceItemId = token(value.sourceItemId, "source item id", 300);
  const expectedParentRevisionId = token(
    value.expectedParentRevisionId,
    "expected parent revision id",
    300,
  );
  const documentBaseRevisionId = token(
    value.documentBaseRevisionId,
    "document base revision id",
    300,
  );
  const basePrimaryResourceId = token(value.basePrimaryResourceId, "base primary resource id", 300);
  const saveMode = value.saveMode ?? "update_source";
  if (saveMode !== "update_source" && saveMode !== "create_copy") {
    throw protocolError(400, "Invalid saved image edit mode.");
  }
  const rendered = descriptor(value.rendered, "rendered image");
  const editDocument = descriptor(value.editDocument, "edit document");
  if (rendered.mediaType !== "image/png") {
    throw protocolError(400, "Saved image edits require an image/png rendered file.");
  }
  if (editDocument.mediaType !== IMAGE_EDIT_DOCUMENT_MEDIA_TYPE) {
    throw protocolError(400, "Saved image edits require the versioned edit document media type.");
  }
  if (editDocument.sizeBytes > MAX_DOCUMENT_BYTES) {
    throw protocolError(413, "Saved image edit document exceeds the 16 MiB limit.");
  }
  return {
    idempotencyKey,
    sourceItemId,
    expectedParentRevisionId,
    documentBaseRevisionId,
    basePrimaryResourceId,
    saveMode,
    rendered,
    editDocument,
  };
}

export function validateImageEditDocument(
  value: unknown,
  expected: {
    baseRevisionId: string;
    baseResourceId: string;
    baseWidth: number;
    baseHeight: number;
    exportWidth: number;
    exportHeight: number;
  },
): ImageEditDocumentV1 {
  const document = record(value, "image edit document");
  exactKeys(document, ["schemaVersion", "editorVersion", "base", "canvas", "shapes"]);
  if (document.schemaVersion !== IMAGE_EDIT_DOCUMENT_SCHEMA_VERSION) {
    throw protocolError(422, "Unsupported image edit document schema version.");
  }
  const editorVersion = text(document.editorVersion, "editor version", 100);
  if (!EDITOR_VERSION.test(editorVersion)) throw protocolError(422, "Invalid editor version.");
  const base = record(document.base, "image edit base");
  exactKeys(base, ["sourceRevisionId", "resourceId", "transform"]);
  if (
    base.sourceRevisionId !== expected.baseRevisionId ||
    base.resourceId !== expected.baseResourceId
  ) {
    throw protocolError(422, "Image edit document base lineage does not match the request.");
  }
  const transform = record(base.transform, "base transform");
  exactKeys(transform, ["x", "y", "width", "height", "rotation", "flipX", "flipY", "crop"]);
  const transformX = boundedCoordinate(transform.x, "base transform x", expected.exportWidth);
  const transformY = boundedCoordinate(transform.y, "base transform y", expected.exportHeight);
  const transformWidth = positiveDimension(transform.width, "base transform width");
  const transformHeight = positiveDimension(transform.height, "base transform height");
  const transformRotation = rotation(transform.rotation, "base transform rotation");
  boolean(transform.flipX, "base transform flipX");
  boolean(transform.flipY, "base transform flipY");
  let cropLeft = 0;
  let cropTop = 0;
  let cropRight = 0;
  let cropBottom = 0;
  if (transform.crop !== null) {
    const crop = record(transform.crop, "base transform crop");
    exactKeys(crop, ["left", "top", "right", "bottom"]);
    cropLeft = nonNegativeFinite(crop.left, "crop left");
    cropTop = nonNegativeFinite(crop.top, "crop top");
    cropRight = nonNegativeFinite(crop.right, "crop right");
    cropBottom = nonNegativeFinite(crop.bottom, "crop bottom");
    if (cropLeft + cropRight >= expected.baseWidth || cropTop + cropBottom >= expected.baseHeight) {
      throw protocolError(422, "Image edit crop removes the complete base image.");
    }
  }
  const visibleBaseWidth = expected.baseWidth - cropLeft - cropRight;
  const visibleBaseHeight = expected.baseHeight - cropTop - cropBottom;
  if (
    !sameGeometryDimension(transformWidth, visibleBaseWidth) ||
    !sameGeometryDimension(transformHeight, visibleBaseHeight)
  ) {
    throw protocolError(422, "Image edit base transform does not match its source crop geometry.");
  }
  const canvas = record(document.canvas, "image edit canvas");
  exactKeys(canvas, ["width", "height"]);
  const width = positiveDimension(canvas.width, "canvas width");
  const height = positiveDimension(canvas.height, "canvas height");
  if (width !== expected.exportWidth || height !== expected.exportHeight) {
    throw protocolError(422, "Image edit canvas does not match the rendered PNG dimensions.");
  }
  assertBaseTransformCanvasGeometry(
    {
      x: transformX,
      y: transformY,
      width: transformWidth,
      height: transformHeight,
      rotation: transformRotation,
    },
    width,
    height,
  );
  if (!Array.isArray(document.shapes) || document.shapes.length > MAX_SHAPES) {
    throw protocolError(422, "Image edit shapes exceed the schema limit.");
  }
  const ids = new Set<string>();
  let pointCount = 0;
  const shapes = document.shapes.map((shape, index) => {
    const validated = validateShape(shape, index, width, height);
    if (ids.has(validated.id)) throw protocolError(422, "Image edit shape ids must be unique.");
    ids.add(validated.id);
    if (validated.type === "freehand" || validated.type === "line") {
      pointCount += validated.points.length;
    } else if (validated.type === "arrow") pointCount += 2;
    if (pointCount > MAX_POINTS) throw protocolError(422, "Image edit point count exceeds policy.");
    return validated;
  });
  for (const shape of shapes) {
    if (shape.type !== "arrow") continue;
    for (const boundId of [shape.bindings.startShapeId, shape.bindings.endShapeId]) {
      if (boundId && (!ids.has(boundId) || boundId === shape.id)) {
        throw protocolError(422, "Image edit arrow binding references an invalid shape.");
      }
    }
  }
  return value as ImageEditDocumentV1;
}

export function assertImageEditExportDimensions(width: number, height: number) {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_EXPORT_DIMENSION ||
    height > MAX_EXPORT_DIMENSION ||
    width * height > MAX_EXPORT_PIXELS
  ) {
    throw protocolError(422, "Rendered image dimensions exceed saved-edit policy.");
  }
}

function assertBaseTransformCanvasGeometry(
  transform: { x: number; y: number; width: number; height: number; rotation: number },
  canvasWidth: number,
  canvasHeight: number,
) {
  const radians = (transform.rotation * Math.PI) / 180;
  const cosine = Math.cos(radians);
  const sine = Math.sin(radians);
  const points = [
    [0, 0],
    [transform.width, 0],
    [transform.width, transform.height],
    [0, transform.height],
  ].map(([x, y]) => ({
    x: snapNearInteger(transform.x + x! * cosine - y! * sine),
    y: snapNearInteger(transform.y + x! * sine + y! * cosine),
  }));
  const left = Math.floor(Math.min(...points.map((point) => point.x)));
  const top = Math.floor(Math.min(...points.map((point) => point.y)));
  const right = Math.ceil(Math.max(...points.map((point) => point.x)));
  const bottom = Math.ceil(Math.max(...points.map((point) => point.y)));
  if (left !== 0 || top !== 0 || right !== canvasWidth || bottom !== canvasHeight) {
    throw protocolError(
      422,
      "Image edit base transform does not reproduce the rendered PNG canvas geometry.",
    );
  }
}

function sameGeometryDimension(left: number, right: number) {
  return Math.abs(left - right) <= Math.max(1, Math.abs(left), Math.abs(right)) * 1e-8;
}

function snapNearInteger(value: number) {
  const rounded = Math.round(value);
  return Math.abs(value - rounded) < 1e-8 ? rounded : value;
}

function descriptor(value: unknown, label: string) {
  const item = record(value, label);
  exactKeys(item, ["fileName", "mediaType", "sizeBytes", "sha256"]);
  const fileName = text(item.fileName, `${label} filename`, 255);
  const mediaType = text(item.mediaType, `${label} media type`, 200);
  if (!Number.isSafeInteger(item.sizeBytes) || Number(item.sizeBytes) < 1) {
    throw protocolError(400, `Invalid ${label} size.`);
  }
  const sha256 = item.sha256 === undefined ? undefined : String(item.sha256).toLowerCase();
  if (sha256 && !SHA256.test(sha256)) throw protocolError(400, `Invalid ${label} SHA-256.`);
  return { fileName, mediaType, sizeBytes: Number(item.sizeBytes), sha256 };
}

function validateShape(
  value: unknown,
  index: number,
  canvasWidth: number,
  canvasHeight: number,
): ImageEditShapeV1 {
  const shape = record(value, `shape ${index}`);
  const id = token(shape.id, `shape ${index} id`, 120);
  const groupId =
    shape.groupId === undefined ? undefined : token(shape.groupId, `shape ${index} groupId`, 120);
  const x = boundedCoordinate(shape.x, `shape ${index} x`, canvasWidth);
  const y = boundedCoordinate(shape.y, `shape ${index} y`, canvasHeight);
  switch (shape.type) {
    case "geo": {
      exactKeys(shape, [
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
      ]);
      if (shape.geo !== "rectangle" && shape.geo !== "ellipse") {
        throw protocolError(422, "Image edit geo shape is unsupported.");
      }
      if (shape.purpose !== "annotation" && shape.purpose !== "redaction") {
        throw protocolError(422, "Image edit geo purpose is unsupported.");
      }
      const style = solidStyle(shape.style, index);
      if (
        shape.purpose === "redaction" &&
        (shape.geo !== "rectangle" ||
          style.color !== "#000000" ||
          style.fillColor !== "#000000" ||
          style.opacity !== 1 ||
          style.strokeWidth !== 0)
      ) {
        throw protocolError(422, "Redactions must be opaque black filled rectangles.");
      }
      return {
        id,
        type: "geo",
        geo: shape.geo,
        purpose: shape.purpose,
        x,
        y,
        width: positiveDimension(shape.width, `shape ${index} width`),
        height: positiveDimension(shape.height, `shape ${index} height`),
        rotation: rotation(shape.rotation, `shape ${index} rotation`),
        ...(groupId ? { groupId } : {}),
        style,
      };
    }
    case "freehand": {
      exactKeys(shape, ["id", "type", "x", "y", "points", "closed", "groupId", "style"]);
      if (!Array.isArray(shape.points) || shape.points.length < 2 || shape.points.length > 10_000) {
        throw protocolError(422, "Freehand shape point count is invalid.");
      }
      return {
        id,
        type: "freehand",
        x,
        y,
        points: shape.points.map((point, pointIndex) =>
          editPoint(point, `shape ${index} point ${pointIndex}`, true, canvasWidth, canvasHeight),
        ),
        closed: boolean(shape.closed, `shape ${index} closed`),
        ...(groupId ? { groupId } : {}),
        style: freehandStyle(shape.style, index),
      };
    }
    case "text": {
      exactKeys(shape, [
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
      ]);
      const content = String(shape.text ?? "");
      if (!content || content.length > 20_000 || /\u0000/.test(content)) {
        throw protocolError(422, "Image edit text is invalid.");
      }
      if (!["sans", "serif", "mono"].includes(String(shape.fontFamily))) {
        throw protocolError(422, "Image edit font family is unsupported.");
      }
      if (shape.fontWeight !== "normal" && shape.fontWeight !== "bold") {
        throw protocolError(422, "Image edit font weight is unsupported.");
      }
      if (!["left", "center", "right"].includes(String(shape.align))) {
        throw protocolError(422, "Image edit text alignment is unsupported.");
      }
      const fontSize = finite(shape.fontSize, `shape ${index} font size`);
      if (fontSize < 1 || fontSize > 512)
        throw protocolError(422, "Image edit font size is invalid.");
      return {
        id,
        type: "text",
        x,
        y,
        width: positiveDimension(shape.width, `shape ${index} width`),
        rotation: rotation(shape.rotation, `shape ${index} rotation`),
        text: content,
        fontSize,
        fontFamily: shape.fontFamily as "sans" | "serif" | "mono",
        fontWeight: shape.fontWeight,
        align: shape.align as "left" | "center" | "right",
        ...(groupId ? { groupId } : {}),
        style: textStyle(shape.style, index),
      };
    }
    case "line": {
      exactKeys(shape, ["id", "type", "x", "y", "points", "groupId", "style"]);
      if (!Array.isArray(shape.points) || shape.points.length < 2 || shape.points.length > 1_024) {
        throw protocolError(422, "Line shape point count is invalid.");
      }
      return {
        id,
        type: "line",
        x,
        y,
        points: shape.points.map((point, pointIndex) =>
          editPoint(point, `shape ${index} point ${pointIndex}`, false, canvasWidth, canvasHeight),
        ),
        ...(groupId ? { groupId } : {}),
        style: lineStyle(shape.style, index),
      };
    }
    case "arrow": {
      exactKeys(shape, [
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
      ]);
      if (!Array.isArray(shape.points) || shape.points.length !== 2) {
        throw protocolError(422, "Arrow shape requires exactly two points.");
      }
      const arrowheads = ["none", "arrow", "triangle", "diamond"] as const;
      if (
        !arrowheads.includes(shape.arrowheadStart as (typeof arrowheads)[number]) ||
        !arrowheads.includes(shape.arrowheadEnd as (typeof arrowheads)[number])
      ) {
        throw protocolError(422, "Image edit arrowhead is unsupported.");
      }
      const bindings = record(shape.bindings, `shape ${index} bindings`);
      exactKeys(bindings, ["startShapeId", "endShapeId"]);
      const startShapeId =
        bindings.startShapeId === undefined
          ? undefined
          : token(bindings.startShapeId, `shape ${index} start binding`, 120);
      const endShapeId =
        bindings.endShapeId === undefined
          ? undefined
          : token(bindings.endShapeId, `shape ${index} end binding`, 120);
      return {
        id,
        type: "arrow",
        x,
        y,
        points: [
          editPoint(shape.points[0], `shape ${index} start`, false, canvasWidth, canvasHeight),
          editPoint(shape.points[1], `shape ${index} end`, false, canvasWidth, canvasHeight),
        ],
        arrowheadStart: shape.arrowheadStart as (typeof arrowheads)[number],
        arrowheadEnd: shape.arrowheadEnd as (typeof arrowheads)[number],
        bindings: {
          ...(startShapeId ? { startShapeId } : {}),
          ...(endShapeId ? { endShapeId } : {}),
        },
        ...(groupId ? { groupId } : {}),
        style: lineStyle(shape.style, index),
      };
    }
    default:
      throw protocolError(422, "Image edit shape type is unsupported.");
  }
}

function solidStyle(value: unknown, index: number) {
  const style = record(value, `shape ${index} style`);
  exactKeys(style, ["kind", "color", "fillColor", "opacity", "strokeWidth"]);
  if (style.kind !== "solid") throw protocolError(422, "Invalid geo shape style kind.");
  const fillColor = style.fillColor === null ? null : color(style.fillColor, "fill color");
  return {
    kind: "solid" as const,
    color: color(style.color, "stroke color"),
    fillColor,
    opacity: unit(style.opacity, "shape opacity"),
    strokeWidth: range(style.strokeWidth, "shape stroke width", 0, 256),
  };
}

function freehandStyle(value: unknown, index: number) {
  const style = record(value, `shape ${index} style`);
  exactKeys(style, ["kind", "color", "opacity", "strokeWidth"]);
  if (style.kind !== "draw" && style.kind !== "highlight") {
    throw protocolError(422, "Invalid freehand style kind.");
  }
  return {
    kind: style.kind as "draw" | "highlight",
    color: color(style.color, "freehand color"),
    opacity: unit(style.opacity, "freehand opacity"),
    strokeWidth: range(style.strokeWidth, "freehand stroke width", 0.25, 256),
  };
}

function textStyle(value: unknown, index: number) {
  const style = record(value, `shape ${index} style`);
  exactKeys(style, ["kind", "color", "opacity"]);
  if (style.kind !== "text") throw protocolError(422, "Invalid text style kind.");
  return {
    kind: "text" as const,
    color: color(style.color, "text color"),
    opacity: unit(style.opacity, "text opacity"),
  };
}

function lineStyle(value: unknown, index: number) {
  const style = record(value, `shape ${index} style`);
  exactKeys(style, ["kind", "color", "opacity", "strokeWidth", "dash"]);
  if (style.kind !== "line" || !["solid", "dashed", "dotted"].includes(String(style.dash))) {
    throw protocolError(422, "Invalid line style.");
  }
  return {
    kind: "line" as const,
    color: color(style.color, "line color"),
    opacity: unit(style.opacity, "line opacity"),
    strokeWidth: range(style.strokeWidth, "line stroke width", 0.25, 256),
    dash: style.dash as "solid" | "dashed" | "dotted",
  };
}

function editPoint(
  value: unknown,
  label: string,
  pressure: boolean,
  width: number,
  height: number,
) {
  const point = record(value, label);
  exactKeys(point, pressure ? ["x", "y", "pressure"] : ["x", "y"]);
  return {
    x: boundedCoordinate(point.x, `${label} x`, width),
    y: boundedCoordinate(point.y, `${label} y`, height),
    ...(pressure && point.pressure !== undefined
      ? { pressure: unit(point.pressure, `${label} pressure`) }
      : {}),
  };
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw protocolError(422, `Invalid ${label}.`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]) {
  const accepted = new Set(allowed);
  if (Object.keys(value).some((key) => !accepted.has(key))) {
    throw protocolError(422, "Image edit document contains an unsupported field.");
  }
}

function text(value: unknown, label: string, maximum: number) {
  if (typeof value !== "string") throw protocolError(400, `Invalid ${label}.`);
  const result = value.trim();
  if (!result || result.length > maximum || /[\u0000\r\n]/.test(result)) {
    throw protocolError(400, `Invalid ${label}.`);
  }
  return result;
}

function token(value: unknown, label: string, maximum: number) {
  const result = text(value, label, maximum);
  if (!TOKEN.test(result)) throw protocolError(400, `Invalid ${label}.`);
  return result;
}

function color(value: unknown, label: string) {
  if (typeof value !== "string" || !COLOR.test(value))
    throw protocolError(422, `Invalid ${label}.`);
  return value.toUpperCase();
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw protocolError(422, `Invalid ${label}.`);
  return value;
}

function finite(value: unknown, label: string) {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw protocolError(422, `Invalid ${label}.`);
  return value;
}

function nonNegativeFinite(value: unknown, label: string) {
  const result = finite(value, label);
  if (result < 0) throw protocolError(422, `Invalid ${label}.`);
  return result;
}

function positiveDimension(value: unknown, label: string) {
  const result = finite(value, label);
  if (result <= 0 || result > MAX_EXPORT_DIMENSION * 4)
    throw protocolError(422, `Invalid ${label}.`);
  return result;
}

function boundedCoordinate(value: unknown, label: string, dimension: number) {
  return range(value, label, -dimension * 4, dimension * 4);
}

function rotation(value: unknown, label: string) {
  return range(value, label, -360, 360);
}

function unit(value: unknown, label: string) {
  return range(value, label, 0, 1);
}

function range(value: unknown, label: string, minimum: number, maximum: number) {
  const result = finite(value, label);
  if (result < minimum || result > maximum) throw protocolError(422, `Invalid ${label}.`);
  return result;
}

function protocolError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}
