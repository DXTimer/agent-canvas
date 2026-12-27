import { expect, test } from "bun:test";
import {
  createTLStore,
  defaultBindingUtils,
  defaultShapeUtils,
  type TLRecord,
  type TLShapeId,
  type TLStore,
} from "tldraw";

import { reconcileCanvasSnapshot, type CanvasReconcileEditor } from "./tldraw-canvas-reconcile";
import { shapeUtils } from "./TldrawCanvasCardShape";
import { nodeShapeId } from "./tldraw-canvas-shape-identity";
import { canvasCardPresentationSignal } from "./canvas-card-presentation-signal";
import type { TldrawCanvasNodeSnapshot } from "./tldraw-canvas-model";

const FAKE_PAGE_ID = "page:liveness";

/**
 * The reconcile seam backed by a REAL tldraw store, so the assertion below is about what
 * tldraw actually records rather than about a hand-written double's bookkeeping. A real
 * store validates every write and, crucially, recognizes a structurally identical record as
 * no change at all — which is exactly the property this phase is buying.
 *
 * Only the members reconciliation calls are implemented, and only far enough for a snapshot
 * of plain cards: this file deliberately uses no links, notes, or frames.
 */
class StoreBackedCanvasReconcileEditor {
  readonly store: TLStore;

  constructor() {
    const overridden = new Set(shapeUtils.map((util) => util.type));
    this.store = createTLStore({
      shapeUtils: [
        ...defaultShapeUtils.filter((util) => !overridden.has(util.type)),
        ...shapeUtils,
      ],
      bindingUtils: defaultBindingUtils,
    });
  }

  private shapeRecords() {
    return this.store.allRecords().filter((record) => record.typeName === "shape");
  }

  getShape<T = TLRecord>(id: TLShapeId): T | undefined {
    return this.store.get(id) as T | undefined;
  }

  getCurrentPageShapes() {
    return this.shapeRecords();
  }

  getCurrentPageId() {
    return FAKE_PAGE_ID;
  }

  createShape(partial: Record<string, unknown> & { id: TLShapeId; type: string }) {
    this.store.put([
      {
        typeName: "shape",
        parentId: FAKE_PAGE_ID,
        index: "a1",
        x: 0,
        y: 0,
        rotation: 0,
        isLocked: false,
        opacity: 1,
        meta: {},
        ...partial,
      } as unknown as TLRecord,
    ]);
  }

  updateShape(partial: Record<string, unknown> & { id: TLShapeId }) {
    const existing = this.store.get(partial.id) as Record<string, unknown> | undefined;
    if (!existing) return;
    this.store.put([
      {
        ...existing,
        ...partial,
        props: {
          ...(existing.props as Record<string, unknown>),
          ...((partial.props as Record<string, unknown> | undefined) ?? {}),
        },
        meta: {
          ...(existing.meta as Record<string, unknown>),
          ...((partial.meta as Record<string, unknown> | undefined) ?? {}),
        },
      } as unknown as TLRecord,
    ]);
  }

  deleteShape(id: TLShapeId) {
    this.store.remove([id]);
  }

  deleteShapes(ids: TLShapeId[]) {
    this.store.remove(ids);
  }

  reparentShapes() {
    // Frameless snapshots never reparent.
  }

  getEditingShapeId(): TLShapeId | null {
    return null;
  }

  getBindingsFromShape() {
    return [];
  }

  createBindings() {}

  deleteBindings() {}

  updateBinding() {}

  run(fn: () => void) {
    fn();
  }

  getShapePageTransform(shape: { x: number; y: number }) {
    return {
      applyToPoint: (point: { x: number; y: number }) => ({
        x: shape.x + point.x,
        y: shape.y + point.y,
      }),
    };
  }

  getShapePageBounds() {
    return undefined;
  }

  asEditor(): CanvasReconcileEditor {
    return this as unknown as CanvasReconcileEditor;
  }
}

function makeNode(overrides: Partial<TldrawCanvasNodeSnapshot> = {}): TldrawCanvasNodeSnapshot {
  return {
    id: "node-1",
    x: 0,
    y: 0,
    w: 240,
    h: 140,
    title: "Node",
    description: "A description",
    glyph: "N",
    kindLabel: "Card",
    accent: "#111",
    accentSoft: "#222",
    tool: "tool",
    toolDot: "#333",
    runLabel: "queued",
    runFg: "#444",
    runBg: "#555",
    showRunState: true,
    isImage: false,
    presentationFamily: "unknown",
    isVisualFirst: false,
    imageDataUrl: "",
    inCount: 0,
    outCount: 0,
    inputColor: "#5a5a63",
    hasGreenOutput: false,
    hasBlueOutput: true,
    rotation: 0,
    ...overrides,
  };
}

const emptySet = new Set<TLShapeId>();
const emptyStringSet = new Set<string>();

function reconcile(editor: StoreBackedCanvasReconcileEditor, node: TldrawCanvasNodeSnapshot) {
  reconcileCanvasSnapshot(
    editor.asEditor(),
    { nodes: [node], links: [], frames: [] },
    true,
    emptySet,
    emptySet,
    emptySet,
    false,
    emptyStringSet,
  );
}

function countRecordWrites(store: TLStore) {
  const counted = { writes: 0 };
  const stop = store.listen(
    (entry) => {
      counted.writes +=
        Object.keys(entry.changes.added).length +
        Object.keys(entry.changes.updated).length +
        Object.keys(entry.changes.removed).length;
    },
    { scope: "all" },
  );
  return { counted, stop };
}

// This is the point of the whole phase. A run badge is the fastest-moving thing on a card:
// while it lived in the shape record, every status tick rewrote the record, which invalidated
// tldraw's per-shape derivations and repainted the card through the store. It now travels on
// a per-editor signal, so the store must not see it at all.
test("a run-badge change updates the presentation signal and writes nothing to the store", () => {
  const editor = new StoreBackedCanvasReconcileEditor();
  const node = makeNode();
  reconcile(editor, node);
  expect(editor.getShape(nodeShapeId(node))).toBeDefined();

  const { counted, stop } = countRecordWrites(editor.store);
  reconcile(
    editor,
    makeNode({ runLabel: "running", runFg: "#0a7", runBg: "#eff", showRunState: true }),
  );
  stop();

  expect(counted.writes).toBe(0);
  expect(canvasCardPresentationSignal(editor).get().get("node-1")).toMatchObject({
    runLabel: "running",
    runFg: "#0a7",
    runBg: "#eff",
    showRunState: true,
  });
});

test("the other per-client fields are just as quiet", () => {
  const editor = new StoreBackedCanvasReconcileEditor();
  reconcile(editor, makeNode());

  const { counted, stop } = countRecordWrites(editor.store);
  reconcile(
    editor,
    makeNode({
      glyph: "Z",
      kindLabel: "Report",
      accent: "#abc",
      accentSoft: "#def",
      tool: "claude",
      toolDot: "#123",
      imageDataUrl: "data:image/png;base64,xx",
      inCount: 4,
      outCount: 5,
      inputColor: "#3fb950",
      hasGreenOutput: true,
    }),
  );
  stop();

  expect(counted.writes).toBe(0);
  expect(canvasCardPresentationSignal(editor).get().get("node-1")).toMatchObject({
    glyph: "Z",
    kindLabel: "Report",
    inCount: 4,
    hasGreenOutput: true,
  });
});

// The control: the listener is wired up correctly and a genuine document change still lands
// in the store, so the two assertions above are not vacuously zero.
test("a document change still writes the record", () => {
  const editor = new StoreBackedCanvasReconcileEditor();
  reconcile(editor, makeNode());

  const { counted, stop } = countRecordWrites(editor.store);
  reconcile(editor, makeNode({ title: "Renamed" }));
  stop();

  expect(counted.writes).toBeGreaterThan(0);
  expect(editor.getShape<{ props: { title: string } }>(nodeShapeId(makeNode()))?.props.title).toBe(
    "Renamed",
  );
});
