import { expect, test } from "bun:test";
import { terminalWheelDeltaRows } from "./surface";

test("gentle scrolling responds immediately without multiplying the gesture distance", () => {
  for (const direction of [-1, 1]) {
    let remainder = 0;
    let total = 0;
    for (let pixel = 1; pixel <= 180; pixel++) {
      const delta = terminalWheelDeltaRows({ deltaY: direction, deltaMode: 0 }, 18, 40, remainder);
      total += delta.rows;
      remainder = delta.remainder;
      expect(total).toBe(direction * Math.ceil(pixel / 18));
    }
    expect(remainder).toBeCloseTo(0);
  }
});

test("line and page wheel deltas retain their requested distance", () => {
  expect(terminalWheelDeltaRows({ deltaY: -3, deltaMode: 1 }, 18, 40, 0)).toEqual({
    rows: -3,
    remainder: 0,
  });
  expect(terminalWheelDeltaRows({ deltaY: 1, deltaMode: 2 }, 18, 40, 0)).toEqual({
    rows: 40,
    remainder: 0,
  });
});
