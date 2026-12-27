import { expect, test } from "bun:test";
import type { ImageEditDocumentV1 } from "@agent-canvas/shared";
import { validateImageEditDocument } from "./image-edit-validation";

const expected = {
  baseRevisionId: "revision-1",
  baseResourceId: "resource-1",
  baseWidth: 100,
  baseHeight: 80,
  exportWidth: 70,
  exportHeight: 90,
};

test("accepts bounded transform, line, arrow, freehand, text, and grouped callout shapes", () => {
  const document = baseDocument();
  document.shapes = [
    {
      id: "box",
      type: "geo",
      geo: "rectangle",
      purpose: "annotation",
      x: 4,
      y: 4,
      width: 20,
      height: 10,
      rotation: 0,
      groupId: "callout",
      style: { kind: "solid", color: "#112233", fillColor: null, opacity: 1, strokeWidth: 2 },
    },
    {
      id: "label",
      type: "text",
      x: 5,
      y: 5,
      width: 18,
      rotation: 0,
      text: "Callout",
      fontSize: 12,
      fontFamily: "sans",
      fontWeight: "bold",
      align: "left",
      groupId: "callout",
      style: { kind: "text", color: "#112233", opacity: 1 },
    },
    {
      id: "line",
      type: "line",
      x: 0,
      y: 0,
      points: [
        { x: 1, y: 1 },
        { x: 20, y: 20 },
      ],
      style: { kind: "line", color: "#445566", opacity: 1, strokeWidth: 2, dash: "dashed" },
    },
    {
      id: "arrow",
      type: "arrow",
      x: 0,
      y: 0,
      points: [
        { x: 2, y: 2 },
        { x: 10, y: 10 },
      ],
      arrowheadStart: "none",
      arrowheadEnd: "triangle",
      bindings: { endShapeId: "box" },
      style: { kind: "line", color: "#778899", opacity: 1, strokeWidth: 2, dash: "solid" },
    },
    {
      id: "highlight",
      type: "freehand",
      x: 0,
      y: 0,
      points: [
        { x: 2, y: 3, pressure: 0.5 },
        { x: 9, y: 3, pressure: 0.6 },
      ],
      closed: false,
      style: { kind: "highlight", color: "#FFFF00", opacity: 0.4, strokeWidth: 8 },
    },
  ];
  expect(validateImageEditDocument(document, expected)).toEqual(document);
});

test("rejects unknown fields, external or dangling refs, invalid crop, and weak redactions", () => {
  expect(() =>
    validateImageEditDocument({ ...baseDocument(), externalUrl: "https://example.test" }, expected),
  ).toThrow("unsupported field");
  const dangling = baseDocument();
  dangling.shapes = [
    {
      id: "arrow",
      type: "arrow",
      x: 0,
      y: 0,
      points: [
        { x: 0, y: 0 },
        { x: 1, y: 1 },
      ],
      arrowheadStart: "none",
      arrowheadEnd: "arrow",
      bindings: { endShapeId: "missing" },
      style: { kind: "line", color: "#000000", opacity: 1, strokeWidth: 1, dash: "solid" },
    },
  ];
  expect(() => validateImageEditDocument(dangling, expected)).toThrow("invalid shape");
  const cropped = baseDocument();
  cropped.base.transform.crop = { left: 60, top: 0, right: 40, bottom: 0 };
  expect(() => validateImageEditDocument(cropped, expected)).toThrow("complete base");
  const redaction = baseDocument();
  redaction.shapes = [
    {
      id: "redaction",
      type: "geo",
      geo: "rectangle",
      purpose: "redaction",
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      rotation: 0,
      style: {
        kind: "solid",
        color: "#000000",
        fillColor: "#000000",
        opacity: 0.5,
        strokeWidth: 0,
      },
    },
  ];
  expect(() => validateImageEditDocument(redaction, expected)).toThrow("opaque black");
});

test("rejects base crop dimensions and rotated bounds that cannot reproduce the PNG canvas", () => {
  const mismatchedCrop = baseDocument();
  mismatchedCrop.base.transform.crop = { left: 4, top: 5, right: 5, bottom: 5 };
  expect(() => validateImageEditDocument(mismatchedCrop, expected)).toThrow("source crop geometry");

  const mismatchedBounds = baseDocument();
  mismatchedBounds.base.transform.x = 69;
  expect(() => validateImageEditDocument(mismatchedBounds, expected)).toThrow(
    "rendered PNG canvas geometry",
  );
});

function baseDocument(): ImageEditDocumentV1 {
  return {
    schemaVersion: 1,
    editorVersion: "editor/1.0",
    base: {
      sourceRevisionId: expected.baseRevisionId,
      resourceId: expected.baseResourceId,
      transform: {
        x: 70,
        y: 0,
        width: 90,
        height: 70,
        rotation: 90,
        flipX: true,
        flipY: false,
        crop: { left: 5, top: 5, right: 5, bottom: 5 },
      },
    },
    canvas: { width: 70, height: 90 },
    shapes: [],
  };
}
