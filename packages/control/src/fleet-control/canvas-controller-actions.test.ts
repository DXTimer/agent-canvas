/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect, test } from "bun:test";
import { currentCanvasId, switchCanvas, syncCanvasFromStore } from "./canvas-controller-actions";
import type { CanvasSyncState } from "./canvas-store-sync";

test("a restored canvas survives the empty snapshot until the inventory loads", () => {
  const controller = {
    state: { selectedCanvasId: "saved-canvas" },
    store: { loaded: false, snapshot: { canvases: [] as Array<{ id: string }> } },
  };
  expect(currentCanvasId(controller)).toBe("saved-canvas");
  controller.store.snapshot.canvases = [{ id: "first-canvas" }, { id: "saved-canvas" }];
  controller.store.loaded = true;
  expect(currentCanvasId(controller)).toBe("saved-canvas");
});

test("a loaded inventory falls back when the saved canvas no longer exists", () => {
  const controller = {
    state: { selectedCanvasId: "removed-canvas" },
    store: { loaded: true, snapshot: { canvases: [{ id: "first-canvas" }] } },
  };
  expect(currentCanvasId(controller)).toBe("first-canvas");
  controller.store.snapshot.canvases = [];
  expect(currentCanvasId(controller)).toBe("local-phase-1");
});

function testController(loadCanvasGraph: (canvasId: string) => Promise<void>) {
  const syncStates: string[] = [];
  const controller = {
    state: {
      selectedCanvasId: "canvas-a",
      tick: 0,
      canvasSel: null,
      detailId: null,
    },
    canvasSyncState: {
      canvasId: "canvas-a",
      canvasNodes: [],
      canvasLinks: [],
      canvasFrames: [],
      nodesForCanvas: [],
      sessionDigest: "",
    } as CanvasSyncState | null,
    canvasPromptSaveTimers: new Map(),
    store: { loadCanvasGraph },
    currentCanvasId() {
      return this.state.selectedCanvasId;
    },
    setState(update: unknown, callback?: () => void) {
      const patch = typeof update === "function" ? update(this.state) : update;
      Object.assign(this.state, patch);
      callback?.();
    },
    syncCanvasFromStore() {
      syncStates.push(this.state.selectedCanvasId);
    },
  };
  return { controller, syncStates };
}

test("switching canvases hydrates the selected canvas graph before the final sync", async () => {
  const loaded: string[] = [];
  const { controller, syncStates } = testController(async (canvasId) => {
    loaded.push(canvasId);
  });

  await switchCanvas(controller, "canvas-b");

  expect(loaded).toEqual(["canvas-b"]);
  expect(syncStates).toEqual(["canvas-b", "canvas-b"]);
  expect(controller.canvasSyncState).toBeNull();
});

test("a late graph response does not resync a canvas that is no longer selected", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { controller, syncStates } = testController(() => pending);

  const switching = switchCanvas(controller, "canvas-b");
  await Promise.resolve();
  controller.state.selectedCanvasId = "canvas-c";
  release();
  await switching;

  expect(syncStates).toEqual(["canvas-b"]);
});

test("switching canvases hydrates the canonical projection for the destination", async () => {
  const nodeRecord = (id: string, canvasId: string) => ({
    id,
    canvasId,
    nodeType: "text" as const,
    x: 0,
    y: 0,
    width: 252,
    height: 132,
    content: { title: id },
  });
  const controller: any = {
    state: { selectedCanvasId: "canvas-a", tick: 0, canvasPromptSaving: false },
    canvasSyncState: null,
    canvasPromptSaveTimers: new Map(),
    nodes: [],
    nodePos: {},
    nodeSize: {},
    links: [],
    frames: [],
    statusMeta: { unknown: { glyph: "?", color: "#888" } },
    currentSessions: () => [],
    currentCanvasId() {
      return this.state.selectedCanvasId;
    },
    setState(update: any, callback?: () => void) {
      Object.assign(this.state, typeof update === "function" ? update(this.state) : update);
      callback?.();
    },
    syncCanvasFromStore() {
      syncCanvasFromStore(this);
    },
    store: {
      loaded: true,
      snapshot: {
        canvases: [
          { id: "canvas-a", title: "A", createdAt: "", updatedAt: "" },
          { id: "canvas-b", title: "B", createdAt: "", updatedAt: "" },
        ],
        canvasNodes: [nodeRecord("node-a", "canvas-a")],
        canvasLinks: [],
        canvasFrames: [],
      },
      async loadCanvasGraph() {
        this.snapshot = {
          ...this.snapshot,
          canvasNodes: [nodeRecord("node-a", "canvas-a"), nodeRecord("node-b", "canvas-b")],
        };
      },
    },
  };

  await switchCanvas(controller, "canvas-b");

  expect(controller.nodes.map((node: { id: string }) => node.id)).toEqual(["node-b"]);
});
