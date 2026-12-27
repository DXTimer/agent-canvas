import { expect, test } from "bun:test";
import { react } from "tldraw";

import {
  CANVAS_CARD_PRESENTATION_DEFAULTS,
  canvasCardPortCapabilities,
  canvasCardPresentation,
  canvasCardPresentationSignal,
  setCanvasCardPresentation,
  type CanvasCardPresentation,
} from "./canvas-card-presentation-signal";

// The signal only ever uses the editor as a WeakMap key, so a bare object is the whole
// surface it needs.
function fakeEditor() {
  return {};
}

function presentation(overrides: Partial<CanvasCardPresentation> = {}): CanvasCardPresentation {
  return { ...CANVAS_CARD_PRESENTATION_DEFAULTS, ...overrides };
}

test("each editor gets its own presentation signal, created once", () => {
  const editor = fakeEditor();
  const other = fakeEditor();

  expect(canvasCardPresentationSignal(editor)).toBe(canvasCardPresentationSignal(editor));
  expect(canvasCardPresentationSignal(other)).not.toBe(canvasCardPresentationSignal(editor));
});

test("a card with no published presentation reads the defaults", () => {
  const editor = fakeEditor();

  expect(canvasCardPresentation(editor, "node-a")).toBe(CANVAS_CARD_PRESENTATION_DEFAULTS);
});

test("port capabilities are narrowed to exactly what port layout consumes", () => {
  const editor = fakeEditor();
  setCanvasCardPresentation(editor, [
    { id: "node-a", presentation: presentation({ inputColor: "#3fb950", hasGreenOutput: true }) },
  ]);

  expect(canvasCardPortCapabilities(editor, "node-a")).toEqual({
    inputColor: "#3fb950",
    hasGreenOutput: true,
    hasBlueOutput: false,
  });
});

test("nodes without an id, and duplicate ids after the first, are skipped", () => {
  const editor = fakeEditor();
  const first = presentation({ glyph: "1" });

  setCanvasCardPresentation(editor, [
    { id: "node-a", presentation: first },
    { id: "node-a", presentation: presentation({ glyph: "2" }) },
    { id: "", presentation: presentation({ glyph: "3" }) },
  ]);

  const published = canvasCardPresentationSignal(editor).get();
  expect(published.get("node-a")).toBe(first);
  expect([...published.keys()]).toEqual(["node-a"]);
});

// The reason this signal preserves identity itself: unlike the content signal, it is rebuilt
// from the snapshot on every reconcile, so every entry arrives as a fresh object. Handing an
// unchanged card a new object would re-render it whenever any OTHER card changed.
test("republishing keeps the identity of the cards that did not change", () => {
  const editor = fakeEditor();

  setCanvasCardPresentation(editor, [
    { id: "node-a", presentation: presentation({ glyph: "A" }) },
    { id: "node-b", presentation: presentation({ glyph: "B" }) },
  ]);
  const before = canvasCardPresentationSignal(editor).get();

  setCanvasCardPresentation(editor, [
    { id: "node-a", presentation: presentation({ glyph: "A" }) },
    { id: "node-b", presentation: presentation({ glyph: "B", runLabel: "running" }) },
  ]);
  const after = canvasCardPresentationSignal(editor).get();

  expect(after).not.toBe(before);
  expect(after.get("node-a")).toBe(before.get("node-a"));
  expect(after.get("node-b")).not.toBe(before.get("node-b"));
});

test("a batch in which nothing moved does not write the atom at all", () => {
  const editor = fakeEditor();
  setCanvasCardPresentation(editor, [{ id: "node-a", presentation: presentation() }]);

  let publishes = 0;
  const stop = react("presentation reader", () => {
    canvasCardPresentationSignal(editor).get();
    publishes += 1;
  });
  setCanvasCardPresentation(editor, [{ id: "node-a", presentation: presentation() }]);
  setCanvasCardPresentation(editor, [
    { id: "node-a", presentation: presentation({ runLabel: "running" }) },
  ]);
  stop();

  // One evaluation on subscribe, then one for the batch that actually changed something.
  expect(publishes).toBe(2);
});

test("dropping a node republishes even though no surviving entry changed", () => {
  const editor = fakeEditor();
  setCanvasCardPresentation(editor, [
    { id: "node-a", presentation: presentation() },
    { id: "node-b", presentation: presentation() },
  ]);

  setCanvasCardPresentation(editor, [{ id: "node-a", presentation: presentation() }]);

  expect([...canvasCardPresentationSignal(editor).get().keys()]).toEqual(["node-a"]);
});
