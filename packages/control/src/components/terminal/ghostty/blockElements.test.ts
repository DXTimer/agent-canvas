import { expect, test } from "bun:test";
import { drawBlockElement } from "./blockElements";

test("block elements cover the Unicode-defined fractions and quadrants", () => {
  const rectangles: number[][] = [];
  const context = {
    getTransform: () => ({ a: 1, d: 1, e: 0, f: 0 }),
    fillRect: (...args: number[]) => rectangles.push(args),
  } as unknown as CanvasRenderingContext2D;
  for (const [text, expected] of [
    ["█", [[0, 0, 8, 16]]],
    ["▀", [[0, 0, 8, 8]]],
    ["▄", [[0, 8, 8, 8]]],
    ["▁", [[0, 14, 8, 2]]],
    ["▇", [[0, 2, 8, 14]]],
    ["▉", [[0, 0, 7, 16]]],
    ["▏", [[0, 0, 1, 16]]],
    ["▐", [[4, 0, 4, 16]]],
    ["▔", [[0, 0, 8, 2]]],
    ["▕", [[7, 0, 1, 16]]],
    [
      "▚",
      [
        [0, 0, 4, 8],
        [4, 8, 4, 8],
      ],
    ],
    [
      "▞",
      [
        [4, 0, 4, 8],
        [0, 8, 4, 8],
      ],
    ],
    [
      "▛",
      [
        [0, 0, 4, 8],
        [4, 0, 4, 8],
        [0, 8, 4, 8],
      ],
    ],
    [
      "▜",
      [
        [0, 0, 4, 8],
        [4, 0, 4, 8],
        [4, 8, 4, 8],
      ],
    ],
  ] satisfies [string, number[][]][]) {
    rectangles.length = 0;
    expect(drawBlockElement(context, text, 0, 0, 8, 16)).toBe(true);
    expect(rectangles).toEqual(expected);
  }
  expect(drawBlockElement(context, "A", 0, 0, 8, 16)).toBe(false);
  expect(drawBlockElement(context, "█\u0301", 0, 0, 8, 16)).toBe(false);
  expect(drawBlockElement(context, "界", 0, 0, 8, 16)).toBe(false);
});
