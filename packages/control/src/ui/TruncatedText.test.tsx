import { expect, test } from "bun:test";

import { truncationStyle } from "./TruncatedText";

test("maxLines of 0 or less means no truncation, matching the base components", () => {
  // Regression guard. truncationStyle used to fall through to the multi-line branch for
  // 0, emitting `-webkit-line-clamp: 0`, which hides the text outright. Astryx's Text
  // defaults maxLines to 0 and treats it as "no truncation", so a call site migrating an
  // expression like maxLines={someCount} would have silently blanked its content.
  for (const value of [0, -1]) {
    const style = truncationStyle(value);
    expect(style.WebkitLineClamp).toBeUndefined();
    expect(style.display).toBeUndefined();
    expect(style.overflow).toBeUndefined();
  }
});

test("single-line truncation clips with ellipsis and can shrink inside a flex row", () => {
  const style = truncationStyle(1);
  expect(style.whiteSpace).toBe("nowrap");
  expect(style.textOverflow).toBe("ellipsis");
  // minWidth:0 is the one addition over astryx's own styles. Without it a nowrap flex
  // item resolves min-width:auto to the full string and squeezes its siblings instead of
  // ellipsizing. Pinned because it is a real rendering change, not a copy.
  expect(style.minWidth).toBe(0);
});

test("multi-line truncation clamps to the requested line count", () => {
  const style = truncationStyle(3);
  expect(style.display).toBe("-webkit-box");
  expect(style.WebkitLineClamp).toBe(3);
});
