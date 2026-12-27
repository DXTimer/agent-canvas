import { describe, expect, test } from "bun:test";

import {
  normalizeTldrawPostItColor,
  tldrawPostItFontSizeAdjustment,
  tldrawPostItBorder,
  tldrawPostItInk,
  POST_IT_WIDTH,
  tldrawPostItObjectUpdate,
  tldrawPostItScale,
  tldrawPostItSwatch,
  tldrawPostItText,
} from "./tldraw-post-it";

describe("tldraw post-it persistence", () => {
  test("uses the local object identity while the canonical create is still in flight", () => {
    expect(tldrawPostItObjectUpdate(undefined, "local-object", "First line\nSecond line")).toEqual({
      type: "updateObject",
      id: "local-object",
      patch: {
        title: "First line",
        content: {
          type: "text",
          title: "First line",
          sub: "First line\nSecond line",
        },
      },
    });
  });

  test("prefers the canonical object and preserves its additional content", () => {
    expect(
      tldrawPostItObjectUpdate(
        { id: "canonical-object", content: { source: "canvas" } },
        "local-object",
        "",
      ),
    ).toEqual({
      type: "updateObject",
      id: "canonical-object",
      patch: {
        title: "Untitled note",
        content: {
          source: "canvas",
          type: "text",
          title: "Untitled note",
          sub: "",
        },
      },
    });
  });

  test("does not create an update without a known object identity", () => {
    expect(tldrawPostItObjectUpdate(undefined, undefined, "Draft")).toBeNull();
  });

  test("normalizes stored colors and derives the persisted paper scale", () => {
    expect(normalizeTldrawPostItColor("light-blue")).toBe("light-blue");
    expect(normalizeTldrawPostItColor("unsupported")).toBe("yellow");
    expect(tldrawPostItSwatch("light-blue")).toBe("#9bc4fd");
    expect(tldrawPostItSwatch("light-blue", "dark")).toBe("#243f66");
    expect(tldrawPostItInk("light-green", "dark")).toBe("#e4f6e1");
    expect(tldrawPostItInk("light-green", "light")).toBe("#22252a");
    expect(tldrawPostItBorder("dark")).toBe("rgba(255, 255, 255, .18)");
    expect(tldrawPostItSwatch("unsupported")).toBe("#fed49a");
    expect(tldrawPostItScale(POST_IT_WIDTH * 1.25)).toBe(1.25);
    expect(tldrawPostItScale(undefined)).toBe(1);
  });

  test("shrinks overflowing text instead of growing the paper", () => {
    expect(tldrawPostItFontSizeAdjustment(1, 0)).toBe(1);
    expect(tldrawPostItFontSizeAdjustment(0.8, undefined)).toBe(0.8);
    expect(tldrawPostItFontSizeAdjustment(1, 152)).toBeCloseTo(Math.SQRT1_2);
    expect(tldrawPostItFontSizeAdjustment(0.5, 456)).toBe(0.25);
    expect(tldrawPostItFontSizeAdjustment(1, 1_000_000)).toBe(0.1);
  });

  test("does not repeat the title when the stored body already contains it", () => {
    expect(tldrawPostItText("Plan the launch", "Plan the launch\nThree interviews")).toBe(
      "Plan the launch\nThree interviews",
    );
    expect(tldrawPostItText("Title", "Supporting detail")).toBe("Title\nSupporting detail");
  });
});
