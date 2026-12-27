import { expect, test } from "bun:test";
import { react, type Editor } from "tldraw";

import { canvasCardContentSignal, setCanvasCardContent } from "./canvas-card-content-signal";

// The signal only ever uses the editor as a WeakMap key, so a bare object is
// the whole surface it needs.
function fakeEditor() {
  return {} as unknown as Editor;
}

test("each editor gets its own content signal, created once", () => {
  const editor = fakeEditor();
  const other = fakeEditor();

  expect(canvasCardContentSignal(editor)).toBe(canvasCardContentSignal(editor));
  expect(canvasCardContentSignal(other)).not.toBe(canvasCardContentSignal(editor));
});

test("a card with no published content reads undefined, so the shape renders empty content", () => {
  const editor = fakeEditor();

  expect(canvasCardContentSignal(editor).get().get("node-a")).toBeUndefined();

  setCanvasCardContent(editor, [{ id: "node-a", richCard: { title: "Node A" } }]);

  expect(canvasCardContentSignal(editor).get().get("node-b")).toBeUndefined();
});

test("published content is the card model itself, by reference", () => {
  const editor = fakeEditor();
  const richCard = { title: "Node A" };

  setCanvasCardContent(editor, [{ id: "node-a", richCard }]);

  expect(canvasCardContentSignal(editor).get().get("node-a")).toBe(richCard);
});

test("nodes without content, and duplicate ids after the first, are skipped", () => {
  const editor = fakeEditor();
  const first = { title: "First" };

  setCanvasCardContent(editor, [
    { id: "node-a", richCard: first },
    { id: "node-a", richCard: { title: "Duplicate" } },
    { id: "node-b" },
    { id: "", richCard: { title: "No id" } },
  ]);

  const contents = canvasCardContentSignal(editor).get();
  expect(contents.get("node-a")).toBe(first);
  expect([...contents.keys()]).toEqual(["node-a"]);
});

test("a publish is a single atom write that every card observes", () => {
  const editor = fakeEditor();
  const contents = canvasCardContentSignal(editor);
  const seen: (string | undefined)[] = [];
  const stop = react("card content reader", () => {
    const card = contents.get().get("node-a");
    seen.push(typeof card?.title === "string" ? card.title : undefined);
  });

  setCanvasCardContent(editor, [{ id: "node-a", richCard: { title: "Node A" } }]);
  setCanvasCardContent(editor, [{ id: "node-a", richCard: { title: "Renamed" } }]);
  stop();

  expect(seen).toEqual([undefined, "Node A", "Renamed"]);
});

test("republishing keeps the identity of the cards that did not change", () => {
  // The whole point of the signal: a card's `useValue` re-renders only when the
  // selected model changes by reference, so an unchanged model must survive a
  // publish untouched. `buildCanvasCardModels` is what preserves that identity;
  // this asserts the signal passes it through rather than copying.
  const editor = fakeEditor();
  const unchanged = { title: "Node A" };

  setCanvasCardContent(editor, [
    { id: "node-a", richCard: unchanged },
    { id: "node-b", richCard: { title: "Node B" } },
  ]);
  const before = canvasCardContentSignal(editor).get();

  setCanvasCardContent(editor, [
    { id: "node-a", richCard: unchanged },
    { id: "node-b", richCard: { title: "Node B renamed" } },
  ]);
  const after = canvasCardContentSignal(editor).get();

  expect(after).not.toBe(before);
  expect(after.get("node-a")).toBe(before.get("node-a"));
  expect(after.get("node-b")).not.toBe(before.get("node-b"));
});
