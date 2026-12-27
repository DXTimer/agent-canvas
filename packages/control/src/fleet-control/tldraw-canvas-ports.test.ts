import { expect, test } from "bun:test";

import {
  tldrawCanvasArrowPlacement,
  tldrawCanvasCardPorts,
  tldrawCanvasInputPortCursor,
  tldrawCanvasOutputCapabilities,
  tldrawCanvasPortAnchor,
} from "./tldraw-canvas-ports";

test("canonical arrows are seeded with the actual page-space port vector", () => {
  expect(tldrawCanvasArrowPlacement({ x: 1171, y: 411 }, { x: 1359, y: 497 })).toEqual({
    x: 1171,
    y: 411,
    start: { x: 0, y: 0 },
    end: { x: 188, y: 86 },
  });
});

test("output capabilities are independent of existing edges", () => {
  expect(tldrawCanvasOutputCapabilities(false)).toEqual({
    hasGreenOutput: false,
    hasBlueOutput: true,
  });
  expect(tldrawCanvasOutputCapabilities(true)).toEqual({
    hasGreenOutput: true,
    hasBlueOutput: true,
  });
});

test("input cursor only advertises a native reroute when exactly one arrow is bound", () => {
  expect(tldrawCanvasInputPortCursor(0, false)).toBe("default");
  expect(tldrawCanvasInputPortCursor(1, false)).toBe("grab");
  expect(tldrawCanvasInputPortCursor(1, true)).toBe("grabbing");
  expect(tldrawCanvasInputPortCursor(2, false)).toBe("default");
  expect(tldrawCanvasInputPortCursor(2, true)).toBe("default");
});

test("simple mode exposes one general-purpose interactive output", () => {
  expect(
    tldrawCanvasCardPorts({
      width: 252,
      height: 166,
      inputColor: "#5a5a63",
      ...tldrawCanvasOutputCapabilities(false),
    }).map(({ id, label }) => ({ id, label })),
  ).toEqual([
    { id: "input", label: "Input connection" },
    { id: "output-blue", label: "Connect" },
  ]);
});

test("card ports straddle the card boundary and keep distinct semantic outputs", () => {
  expect(
    tldrawCanvasCardPorts({
      width: 252,
      height: 166,
      inputColor: "#5a5a63",
      hasGreenOutput: true,
      hasBlueOutput: true,
    }),
  ).toEqual([
    {
      id: "input",
      terminal: "end",
      semantic: "blue",
      x: 0,
      y: 28,
      color: "#5a5a63",
      label: "Input connection",
    },
    {
      id: "output-green",
      terminal: "start",
      semantic: "green",
      x: 252,
      y: 20,
      color: "#3fb950",
      label: "Connect output",
    },
    {
      id: "output-blue",
      terminal: "start",
      semantic: "blue",
      x: 252,
      y: 38,
      color: "#4493f8",
      label: "Connect full context",
    },
  ]);
});

test("visual-first ports center on the media boundary without losing semantic outputs", () => {
  expect(
    tldrawCanvasCardPorts({
      width: 520,
      height: 347,
      inputColor: "#5a5a63",
      hasGreenOutput: true,
      hasBlueOutput: true,
      visualFirst: true,
    }).map(({ id, x, y }) => ({ id, x, y })),
  ).toEqual([
    { id: "input", x: 0, y: 173.5 },
    { id: "output-green", x: 520, y: 161.5 },
    { id: "output-blue", x: 520, y: 185.5 },
  ]);
});

test("port anchors use precise tldraw binding coordinates without degenerate edges", () => {
  expect(tldrawCanvasPortAnchor({ x: 0, y: 28 }, 252, 166)).toEqual({
    x: 0.001,
    y: 28 / 166,
  });
  expect(tldrawCanvasPortAnchor({ x: 252, y: 38 }, 252, 166)).toEqual({
    x: 0.999,
    y: 38 / 166,
  });
});
