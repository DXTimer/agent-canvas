import { expect, test } from "bun:test";
import type { CanvasNode } from "./types";
import { runnableCanvasNode } from "./canvasRunMetadata";

function dataNode(kind: string): CanvasNode {
  return {
    id: kind,
    type: "data",
    kind,
    glyph: "▤",
    glyphColor: "#7aa7e0",
    title: kind,
    port: "blue",
  };
}

test("captured sources compose context instead of exposing the generic run action", () => {
  expect(runnableCanvasNode(dataNode("source"))).toBe(false);
  expect(runnableCanvasNode(dataNode("data"))).toBe(true);
});
