import { expect, test } from "bun:test";
import { atom, type Editor } from "tldraw";

import {
  CANVAS_CARD_DETAIL_ZOOM_ENTER,
  CANVAS_CARD_DETAIL_ZOOM_EXIT,
  canvasCardDetailSignal,
} from "./TldrawCanvasCardShape";

// Minimal reactive stand-in for the two editor reads the detail signal makes. Using real
// tldraw atoms keeps the reactivity honest: the signal must re-evaluate when either changes.
function fakeEditor(zoom: number, cameraState: "idle" | "moving") {
  const zoomAtom = atom("zoom", zoom);
  const stateAtom = atom("camera state", cameraState);
  const editor = {
    getEfficientZoomLevel: () => zoomAtom.get(),
    getZoomLevel: () => zoomAtom.get(),
    getCameraState: () => stateAtom.get(),
  } as unknown as Editor;
  return { editor, zoomAtom, stateAtom };
}

test("cards start detailed when the camera opens above the threshold", () => {
  const { editor } = fakeEditor(1, "idle");
  expect(canvasCardDetailSignal(editor).get()).toBe(true);
});

test("cards start low-detail when the camera opens below the threshold", () => {
  const { editor } = fakeEditor(0.2, "idle");
  expect(canvasCardDetailSignal(editor).get()).toBe(false);
});

test("detail does not switch while the camera is still moving", () => {
  // The whole point: switching mid-gesture remounts every visible card inside one frame of
  // an in-progress zoom, which is what showed up as a scripting spike.
  const { editor, zoomAtom, stateAtom } = fakeEditor(1, "idle");
  const detailed = canvasCardDetailSignal(editor);
  expect(detailed.get()).toBe(true);

  stateAtom.set("moving");
  zoomAtom.set(0.2);
  expect(detailed.get()).toBe(true);

  stateAtom.set("idle");
  expect(detailed.get()).toBe(false);
});

test("the hysteresis band keeps the level stable between the two thresholds", () => {
  const { editor, zoomAtom } = fakeEditor(1, "idle");
  const detailed = canvasCardDetailSignal(editor);

  // Drop below ENTER to go low-detail...
  zoomAtom.set(CANVAS_CARD_DETAIL_ZOOM_ENTER - 0.01);
  expect(detailed.get()).toBe(false);

  // ...and coming back up, anything inside the band must NOT flip it back.
  zoomAtom.set(CANVAS_CARD_DETAIL_ZOOM_EXIT - 0.01);
  expect(detailed.get()).toBe(false);

  zoomAtom.set(CANVAS_CARD_DETAIL_ZOOM_EXIT);
  expect(detailed.get()).toBe(true);

  // Back inside the band from above must not flip it down either.
  zoomAtom.set(CANVAS_CARD_DETAIL_ZOOM_ENTER);
  expect(detailed.get()).toBe(true);
});

test("each editor gets its own signal", () => {
  const a = fakeEditor(1, "idle");
  const b = fakeEditor(1, "idle");
  expect(canvasCardDetailSignal(a.editor)).not.toBe(canvasCardDetailSignal(b.editor));
  expect(canvasCardDetailSignal(a.editor)).toBe(canvasCardDetailSignal(a.editor));
});
