import { expect, test } from "bun:test";

import {
  arrowAppearanceProps,
  canonicalMutationTargetExists,
  canvasContentFamily,
  canvasLinkStyleFromDash,
  canvasMutationKey,
  canvasShapeIds,
  cardPresentation,
  cardProps,
  hasRichCardBody,
  isArrowPoint,
  nativeNoteText,
  persistedBindingProps,
  tldrawFrameColor,
  tldrawShapeIndex,
} from "./tldraw-canvas-shape-identity";
import type { TldrawCanvasNodeSnapshot } from "./tldraw-canvas-model";

test("canvasShapeIds derives shape ids from tldraw ids when present", () => {
  const ids = canvasShapeIds({
    nodes: [{ id: "n1", tldrawShapeId: "shape:custom-node" }],
    frames: [{ id: "f1", tldrawShapeId: "shape:custom-frame" }],
    links: [{ id: "l1", tldrawShapeId: "shape:custom-link" }],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  expect(ids.has("shape:custom-node" as never)).toBe(true);
  expect(ids.has("shape:custom-frame" as never)).toBe(true);
  expect(ids.has("shape:custom-link" as never)).toBe(true);
});

test("nativeNoteText builds a note body from title and description", () => {
  expect(nativeNoteText({ title: "Hello", description: "World" })).toContain("Hello");
});

test("tldrawShapeIndex returns an index prop only for valid fractional indices", () => {
  expect(tldrawShapeIndex(undefined)).toEqual({});
  expect(tldrawShapeIndex("not-an-index")).toEqual({});
});

test("tldrawFrameColor maps known named colors and hex swatches", () => {
  expect(tldrawFrameColor("blue")).toBe("blue");
  expect(tldrawFrameColor("black")).toBe("grey");
  expect(tldrawFrameColor("#ef4444")).toBe("red");
  expect(tldrawFrameColor("#unknown")).toBe("grey");
});

test("isArrowPoint validates x/y numeric shape", () => {
  expect(isArrowPoint({ x: 1, y: 2 })).toBe(true);
  expect(isArrowPoint({ x: 1 })).toBe(false);
  expect(isArrowPoint(null)).toBe(false);
});

test("arrowAppearanceProps defaults bend by routing when no persisted props exist", () => {
  expect(arrowAppearanceProps({ style: "solid", routing: "arc" })).toMatchObject({
    dash: "solid",
    kind: "arc",
    bend: 44,
  });
  expect(arrowAppearanceProps({ style: "dashed", routing: "elbow" })).toMatchObject({
    dash: "dashed",
    kind: "elbow",
    bend: 0,
  });
});

test("persistedBindingProps finds the binding matching the requested terminal", () => {
  const link = {
    arrowProps: {
      bindings: [
        { props: { terminal: "start", isPrecise: true } },
        { props: { terminal: "end", isPrecise: false } },
      ],
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
  expect(persistedBindingProps(link, "end")).toEqual({ terminal: "end", isPrecise: false });
  expect(persistedBindingProps({ arrowProps: undefined }, "end")).toEqual({});
});

test("canvasLinkStyleFromDash falls back to solid for unrecognized dash values", () => {
  expect(canvasLinkStyleFromDash("dashed")).toBe("dashed");
  expect(canvasLinkStyleFromDash("dotted")).toBe("dotted");
  expect(canvasLinkStyleFromDash("draw")).toBe("solid");
});

test("canvasMutationKey builds a stable key per mutation kind", () => {
  expect(
    canvasMutationKey({ type: "createPresentation", presentation: { id: "p1" } } as never),
  ).toBe("presentation:p1");
  expect(canvasMutationKey({ type: "updateObject", id: "o1" } as never)).toBe("object:o1");
});

test("canonicalMutationTargetExists checks presence in the loaded document", () => {
  const document = {
    presentations: [{ id: "p1" }],
    edgePresentations: [],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
  expect(
    canonicalMutationTargetExists(document, {
      type: "createPresentation",
      presentation: { id: "p1" },
    } as never),
  ).toBe(true);
  expect(
    canonicalMutationTargetExists(document, {
      type: "createPresentation",
      presentation: { id: "missing" },
    } as never),
  ).toBe(false);
  expect(canonicalMutationTargetExists(null, { type: "createPresentation" } as never)).toBe(false);
});

test("hasRichCardBody detects known rich-card flags", () => {
  // The card model arrives already built, off the content signal — nothing parses it.
  expect(hasRichCardBody({})).toBe(false);
  expect(hasRichCardBody({ isText: true })).toBe(true);
  expect(hasRichCardBody({ isSession: true, liveSourceCount: 0 })).toBe(false);
  expect(hasRichCardBody({ isSession: true, liveSourceCount: 2 })).toBe(true);
});

function snapshotNode(overrides: Partial<TldrawCanvasNodeSnapshot> = {}): TldrawCanvasNodeSnapshot {
  return {
    id: "node-1",
    x: 0,
    y: 0,
    w: 240,
    h: 140,
    title: "Node",
    description: "A description",
    glyph: "N",
    kindLabel: "Card",
    accent: "#111",
    accentSoft: "#222",
    tool: "tool",
    toolDot: "#333",
    runLabel: "running",
    runFg: "#444",
    runBg: "#555",
    showRunState: true,
    isImage: false,
    presentationFamily: "unknown",
    isVisualFirst: false,
    imageDataUrl: "data:image/png;base64,xx",
    inCount: 2,
    outCount: 3,
    inputColor: "#3fb950",
    hasGreenOutput: true,
    hasBlueOutput: true,
    rotation: 0,
    ...overrides,
  };
}

// The split is the point of the shape's v3 props: the record carries document fact and
// geometry, and nothing that a per-client daemon connection or UI toggle produces.
test("cardProps carries only geometry, identity, and document-adjacent text", () => {
  expect(cardProps(snapshotNode())).toEqual({
    w: 240,
    h: 140,
    nodeId: "node-1",
    title: "Node",
    description: "A description",
    isImage: false,
    presentationFamily: "unknown",
    isVisualFirst: false,
  });
});

test("cardProps is independent of the advanced toggle and of run state", () => {
  // Nothing per-client reaches the record any more, so a card that is mid-run in advanced
  // mode has byte-identical props to the same card idle in simple mode.
  const idle = cardProps(snapshotNode({ runLabel: "", showRunState: false, inCount: 0 }));
  expect(cardProps(snapshotNode())).toEqual(idle);
});

test("cardPresentation carries the derived, styled, and live half", () => {
  expect(cardPresentation(snapshotNode(), true)).toEqual({
    glyph: "N",
    kindLabel: "Card",
    accent: "#111",
    accentSoft: "#222",
    tool: "tool",
    toolDot: "#333",
    runLabel: "running",
    runFg: "#444",
    runBg: "#555",
    showRunState: true,
    imageDataUrl: "data:image/png;base64,xx",
    inCount: 2,
    outCount: 3,
    inputColor: "#3fb950",
    hasGreenOutput: true,
    hasBlueOutput: true,
  });
});

test("simple mode hides connection counts and the semantic green output", () => {
  expect(cardPresentation(snapshotNode(), false)).toMatchObject({
    inCount: 0,
    outCount: 0,
    inputColor: "#5a5a63",
    hasGreenOutput: false,
    hasBlueOutput: true,
  });
});

test("canvasContentFamily only accepts known family values", () => {
  expect(canvasContentFamily("image")).toBe("image");
  expect(canvasContentFamily("bogus")).toBeUndefined();
});
