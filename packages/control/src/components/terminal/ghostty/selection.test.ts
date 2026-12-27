import { expect, test } from "bun:test";
import { terminalSelectionRange } from "./surface";

test("drag boundaries select the same characters in either direction", () => {
  const start = { x: 6, y: 4 };
  const end = { x: 12, y: 4 };
  const range = { start, end: { x: 11, y: 4 } };
  expect(terminalSelectionRange(start, end, 80)).toEqual(range);
  expect(terminalSelectionRange(end, start, 80)).toEqual(range);
});

test("drag boundaries cross row edges without adding adjacent characters", () => {
  expect(terminalSelectionRange({ x: 80, y: 4 }, { x: 3, y: 6 }, 80)).toEqual({
    start: { x: 0, y: 5 },
    end: { x: 2, y: 6 },
  });
  expect(terminalSelectionRange({ x: 4, y: 4 }, { x: 0, y: 5 }, 80)).toEqual({
    start: { x: 4, y: 4 },
    end: { x: 79, y: 4 },
  });
});

test("coincident drag boundaries select no character", () => {
  expect(terminalSelectionRange({ x: 6, y: 4 }, { x: 6, y: 4 }, 80)).toBeNull();
  expect(terminalSelectionRange({ x: 80, y: 4 }, { x: 0, y: 5 }, 80)).toBeNull();
});
