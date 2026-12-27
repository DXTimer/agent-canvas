import { afterEach, beforeEach, expect, test } from "bun:test";
import type { TLShapeId } from "tldraw";

import { reconcileCanvasSnapshot, type CanvasReconcileEditor } from "./tldraw-canvas-reconcile";
import { CANVAS_CARD_TYPE, type CanvasCardShape } from "./TldrawCanvasCardShape";
import {
  arrowShapeId,
  cardPresentation,
  cardProps,
  frameShapeId,
  nodeShapeId,
} from "./tldraw-canvas-shape-identity";
import { tldrawCanvasCardPorts, tldrawCanvasPortAnchor } from "./tldraw-canvas-ports";
import { canvasCardPresentationSignal } from "./canvas-card-presentation-signal";
import type {
  TldrawCanvasFrameInput,
  TldrawCanvasLinkSnapshot,
  TldrawCanvasNodeSnapshot,
} from "./tldraw-canvas-model";

// Bun's test runtime has no `requestAnimationFrame` global (it is a browser/
// tldraw-editor API). reconcileCanvasSnapshot's missing-frame path schedules a
// double-rAF re-entry through `globalThis.requestAnimationFrame`, so tests that
// exercise it need a synchronous stand-in. Installed for the whole file since
// any snapshot containing a frame not yet on the fake page takes this path.
let originalRequestAnimationFrame: typeof globalThis.requestAnimationFrame | undefined;

beforeEach(() => {
  originalRequestAnimationFrame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  }) as typeof globalThis.requestAnimationFrame;
});

afterEach(() => {
  globalThis.requestAnimationFrame =
    originalRequestAnimationFrame as typeof globalThis.requestAnimationFrame;
});

const FAKE_PAGE_ID = "page:fake";

type FakeBindingProps = {
  terminal: "start" | "end";
  normalizedAnchor: { x: number; y: number };
  isExact: boolean;
  isPrecise: boolean;
  snap: string;
  [key: string]: unknown;
};

type FakeBinding = {
  id: string;
  type: "arrow";
  fromId: TLShapeId;
  toId: TLShapeId;
  props: FakeBindingProps;
};

type FakeShape = {
  id: TLShapeId;
  type: string;
  parentId: string;
  x: number;
  y: number;
  rotation: number;
  index?: string;
  meta: Record<string, unknown>;
  props: Record<string, unknown>;
};

// An in-memory stand-in for the tldraw Editor, restricted to exactly the
// surface reconcileCanvasSnapshot's CanvasReconcileEditor seam declares.
// Methods are intentionally loosely typed internally — the only place this
// needs to line up with the real Editor's generics is the `asEditor()` cast
// boundary, which goes through `unknown` like any other test double.
class FakeCanvasReconcileEditor {
  private shapes = new Map<TLShapeId, FakeShape>();
  private bindings: FakeBinding[] = [];
  private editingShapeId: TLShapeId | null = null;
  private bindingSeq = 0;
  mergeRemoteChangesCalls = 0;
  updateBindingCalls = 0;

  readonly store = {
    mergeRemoteChanges: (fn: () => void) => {
      this.mergeRemoteChangesCalls += 1;
      fn();
    },
  };

  seed(...shapes: FakeShape[]): this {
    for (const shape of shapes) this.shapes.set(shape.id, shape);
    return this;
  }

  seedBinding(binding: FakeBinding): this {
    this.bindings.push(binding);
    return this;
  }

  setEditingShapeId(id: TLShapeId | null): this {
    this.editingShapeId = id;
    return this;
  }

  shape(id: TLShapeId): FakeShape | undefined {
    return this.shapes.get(id);
  }

  hasShape(id: TLShapeId): boolean {
    return this.shapes.has(id);
  }

  allShapeIds(): TLShapeId[] {
    return [...this.shapes.keys()];
  }

  bindingsFor(shapeId: TLShapeId): FakeBinding[] {
    return this.bindings.filter((binding) => binding.fromId === shapeId);
  }

  getShape<T = FakeShape>(id: TLShapeId): T | undefined {
    return this.shapes.get(id) as unknown as T | undefined;
  }

  getCurrentPageShapes(): FakeShape[] {
    return [...this.shapes.values()];
  }

  getCurrentPageId(): string {
    return FAKE_PAGE_ID;
  }

  createShape(partial: Record<string, unknown> & { id: TLShapeId; type: string }): this {
    this.shapes.set(partial.id, {
      id: partial.id,
      type: partial.type,
      parentId: typeof partial.parentId === "string" ? partial.parentId : FAKE_PAGE_ID,
      x: typeof partial.x === "number" ? partial.x : 0,
      y: typeof partial.y === "number" ? partial.y : 0,
      rotation: typeof partial.rotation === "number" ? partial.rotation : 0,
      index: typeof partial.index === "string" ? partial.index : undefined,
      meta: { ...((partial.meta as Record<string, unknown> | undefined) ?? {}) },
      props: { ...((partial.props as Record<string, unknown> | undefined) ?? {}) },
    });
    return this;
  }

  updateShape(partial: Record<string, unknown> & { id: TLShapeId }): this {
    const existing = this.shapes.get(partial.id);
    if (!existing) return this;
    this.shapes.set(partial.id, {
      ...existing,
      ...(typeof partial.x === "number" ? { x: partial.x } : {}),
      ...(typeof partial.y === "number" ? { y: partial.y } : {}),
      ...(typeof partial.rotation === "number" ? { rotation: partial.rotation } : {}),
      ...(typeof partial.index === "string" ? { index: partial.index } : {}),
      props: {
        ...existing.props,
        ...((partial.props as Record<string, unknown> | undefined) ?? {}),
      },
      meta: { ...existing.meta, ...((partial.meta as Record<string, unknown> | undefined) ?? {}) },
    });
    return this;
  }

  deleteShape(idOrShape: TLShapeId | FakeShape): this {
    const id = typeof idOrShape === "string" ? idOrShape : idOrShape.id;
    this.shapes.delete(id);
    this.bindings = this.bindings.filter((binding) => binding.fromId !== id && binding.toId !== id);
    return this;
  }

  deleteShapes(entries: (TLShapeId | FakeShape)[]): this {
    for (const entry of entries) this.deleteShape(entry);
    return this;
  }

  reparentShapes(entries: (TLShapeId | FakeShape)[], parentId: string): this {
    for (const entry of entries) {
      const id = typeof entry === "string" ? entry : entry.id;
      const existing = this.shapes.get(id);
      if (existing) existing.parentId = parentId;
    }
    return this;
  }

  getEditingShapeId(): TLShapeId | null {
    return this.editingShapeId;
  }

  getBindingsFromShape(shapeId: TLShapeId | FakeShape, _type: string): FakeBinding[] {
    const id = typeof shapeId === "string" ? shapeId : shapeId.id;
    return this.bindingsFor(id);
  }

  createBindings(partials: Omit<FakeBinding, "id">[]): this {
    for (const partial of partials) {
      this.bindings.push({ ...partial, id: `binding:${this.bindingSeq++}` });
    }
    return this;
  }

  deleteBindings(entries: (TLShapeId | FakeBinding)[]): this {
    const ids = new Set(entries.map((entry) => (typeof entry === "string" ? entry : entry.id)));
    this.bindings = this.bindings.filter((binding) => !ids.has(binding.id));
    return this;
  }

  run(fn: () => void, _opts?: unknown): this {
    fn();
    return this;
  }

  getShapePageTransform(shape: TLShapeId | FakeShape) {
    const target = typeof shape === "string" ? this.shapes.get(shape) : shape;
    const originX = target?.x ?? 0;
    const originY = target?.y ?? 0;
    return {
      applyToPoint: (point: { x: number; y: number }) => ({
        x: originX + point.x,
        y: originY + point.y,
      }),
    };
  }

  getShapePageBounds(shape: TLShapeId | FakeShape) {
    const target = typeof shape === "string" ? this.shapes.get(shape) : shape;
    if (!target) return undefined;
    const width = typeof target.props.w === "number" ? target.props.w : 100;
    const height = typeof target.props.h === "number" ? target.props.h : 100;
    return { minX: target.x, maxX: target.x + width, midY: target.y + height / 2 };
  }

  updateBinding(
    partial: { id: string; props?: Partial<FakeBindingProps> } & Record<string, unknown>,
  ): this {
    this.updateBindingCalls += 1;
    const index = this.bindings.findIndex((binding) => binding.id === partial.id);
    if (index === -1) return this;
    const existing = this.bindings[index];
    this.bindings[index] = {
      ...existing,
      props: { ...existing.props, ...(partial.props ?? {}) },
    };
    return this;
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
    runLabel: "",
    runFg: "#444",
    runBg: "#555",
    showRunState: false,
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

function makeFrame(overrides: Partial<TldrawCanvasFrameInput> = {}): TldrawCanvasFrameInput {
  return {
    id: "frame-1",
    x: 0,
    y: 0,
    w: 400,
    h: 300,
    title: "Workspace",
    color: "blue",
    ...overrides,
  };
}

function makeLink(overrides: Partial<TldrawCanvasLinkSnapshot> = {}): TldrawCanvasLinkSnapshot {
  return {
    id: "link-1",
    from: "node-1",
    to: "node-2",
    port: "blue",
    style: "solid",
    routing: "arc",
    label: "",
    ...overrides,
  };
}

const emptySet = new Set<TLShapeId>();
const emptyStringSet = new Set<string>();

test("creates cards, notes, and a fresh arrow with bindings from an empty canvas", () => {
  const editor = new FakeCanvasReconcileEditor();
  const cardA = makeNode({ id: "card-a", x: 10, y: 10, title: "Card A" });
  const cardB = makeNode({ id: "card-b", x: 400, y: 10, title: "Card B" });
  const note = makeNode({
    id: "note-1",
    x: 10,
    y: 200,
    shapeType: "note",
    noteColor: "yellow",
    title: "Sticky",
    description: "note body",
  });
  const link = makeLink({ id: "link-1", from: "card-a", to: "card-b", port: "blue" });

  reconcileCanvasSnapshot(
    editor.asEditor(),
    { nodes: [cardA, cardB, note], links: [link], frames: [] },
    true,
    emptySet,
    emptySet,
    emptySet,
    false,
    emptyStringSet,
  );

  const cardAId = nodeShapeId(cardA);
  const cardBId = nodeShapeId(cardB);
  const noteId = nodeShapeId(note);
  const arrowId = arrowShapeId(link);

  const cardShape = editor.shape(cardAId);
  expect(cardShape?.type).toBe(CANVAS_CARD_TYPE);
  expect(cardShape?.parentId).toBe(FAKE_PAGE_ID);
  expect(cardShape?.x).toBe(10);
  expect(cardShape?.y).toBe(10);
  expect(cardShape?.props).toEqual(cardProps(cardA));

  const noteShape = editor.shape(noteId);
  expect(noteShape?.type).toBe("note");
  expect(noteShape?.parentId).toBe(FAKE_PAGE_ID);

  const arrowShape = editor.shape(arrowId);
  expect(arrowShape?.type).toBe("arrow");

  const bindings = editor.bindingsFor(arrowId);
  expect(bindings).toHaveLength(2);
  const start = bindings.find((binding) => binding.props.terminal === "start");
  const end = bindings.find((binding) => binding.props.terminal === "end");
  expect(start?.toId).toBe(cardAId);
  expect(end?.toId).toBe(cardBId);

  // Every mutation must route through mergeRemoteChanges so local writes are
  // never mistaken for remote/history-tracked edits.
  expect(editor.mergeRemoteChangesCalls).toBeGreaterThan(0);
});

test("publishes each node's presentation, honoring this client's advanced mode", () => {
  const editor = new FakeCanvasReconcileEditor();
  const card = makeNode({ id: "card-a", inCount: 2, outCount: 3, inputColor: "#3fb950" });

  reconcileCanvasSnapshot(
    editor.asEditor(),
    { nodes: [card], links: [], frames: [] },
    false,
    emptySet,
    emptySet,
    emptySet,
    false,
    emptyStringSet,
  );

  // The per-client half never reaches the record; the shape's own props are the document
  // half only.
  expect(editor.shape(nodeShapeId(card))?.props).toEqual(cardProps(card));
  expect(canvasCardPresentationSignal(editor).get().get("card-a")).toEqual(
    cardPresentation(card, false),
  );
  expect(canvasCardPresentationSignal(editor).get().get("card-a")).toMatchObject({
    inCount: 0,
    outCount: 0,
    inputColor: "#5a5a63",
    hasGreenOutput: false,
    hasBlueOutput: true,
  });
});

test("creates a missing frame through the double-rAF re-entry, then places its child inside it", () => {
  const editor = new FakeCanvasReconcileEditor();
  const frame = makeFrame({ id: "frame-1", x: 0, y: 0, w: 400, h: 300, title: "Workspace" });
  const child = makeNode({ id: "child-1", x: 50, y: 60, title: "Child" });

  reconcileCanvasSnapshot(
    editor.asEditor(),
    { nodes: [child], links: [], frames: [frame] },
    true,
    emptySet,
    emptySet,
    emptySet,
    false,
    emptyStringSet,
  );

  const frameId = frameShapeId(frame);
  const childId = nodeShapeId(child);

  const frameShape = editor.shape(frameId);
  expect(frameShape?.type).toBe("frame");
  expect(frameShape?.props).toMatchObject({ w: 400, h: 300, name: "Workspace" });

  const childShape = editor.shape(childId);
  expect(childShape?.parentId).toBe(frameId);
  // Child coordinates are frame-relative once parented.
  expect(childShape?.x).toBe(50);
  expect(childShape?.y).toBe(60);
});

test("garbage-collects shapes that fell out of the snapshot, but preserves a pending local shape", () => {
  const editor = new FakeCanvasReconcileEditor();
  const keepNode = makeNode({ id: "keep", x: 0, y: 0 });
  const keepId = nodeShapeId(keepNode);
  const staleId = "shape:stale-card" as TLShapeId;
  const pendingId = "shape:pending-card" as TLShapeId;

  editor.seed(
    {
      id: keepId,
      type: CANVAS_CARD_TYPE,
      parentId: FAKE_PAGE_ID,
      x: 0,
      y: 0,
      rotation: 0,
      meta: {},
      props: cardProps(keepNode),
    },
    {
      id: staleId,
      type: CANVAS_CARD_TYPE,
      parentId: FAKE_PAGE_ID,
      x: 0,
      y: 0,
      rotation: 0,
      meta: {},
      props: cardProps(makeNode({ id: "stale" })),
    },
    {
      id: pendingId,
      type: CANVAS_CARD_TYPE,
      parentId: FAKE_PAGE_ID,
      x: 0,
      y: 0,
      rotation: 0,
      meta: {},
      props: cardProps(makeNode({ id: "pending" })),
    },
  );

  reconcileCanvasSnapshot(
    editor.asEditor(),
    { nodes: [keepNode], links: [], frames: [] },
    true,
    new Set([pendingId]),
    emptySet,
    emptySet,
    false,
    emptyStringSet,
  );

  expect(editor.hasShape(keepId)).toBe(true);
  expect(editor.hasShape(staleId)).toBe(false);
  expect(editor.hasShape(pendingId)).toBe(true);
});

test("a stale arrow survives garbage collection while a native arrow gesture is active", () => {
  const editor = new FakeCanvasReconcileEditor();
  const staleArrowId = "shape:stale-arrow" as TLShapeId;
  editor.seed({
    id: staleArrowId,
    type: "arrow",
    parentId: FAKE_PAGE_ID,
    x: 0,
    y: 0,
    rotation: 0,
    meta: {},
    props: {},
  });

  reconcileCanvasSnapshot(
    editor.asEditor(),
    { nodes: [], links: [], frames: [] },
    true,
    emptySet,
    emptySet,
    emptySet,
    true, // nativeArrowGestureActive
    emptyStringSet,
  );
  expect(editor.hasShape(staleArrowId)).toBe(true);

  reconcileCanvasSnapshot(
    editor.asEditor(),
    { nodes: [], links: [], frames: [] },
    true,
    emptySet,
    emptySet,
    emptySet,
    false, // gesture ended: now eligible for GC
    emptyStringSet,
  );
  expect(editor.hasShape(staleArrowId)).toBe(false);
});

function seedTwoCards(editor: FakeCanvasReconcileEditor) {
  const cardA = makeNode({ id: "card-a", x: 0, y: 0, title: "Card A" });
  const cardB = makeNode({ id: "card-b", x: 300, y: 0, title: "Card B" });
  editor.seed(
    {
      id: nodeShapeId(cardA),
      type: CANVAS_CARD_TYPE,
      parentId: FAKE_PAGE_ID,
      x: cardA.x,
      y: cardA.y,
      rotation: 0,
      meta: {},
      props: cardProps(cardA),
    },
    {
      id: nodeShapeId(cardB),
      type: CANVAS_CARD_TYPE,
      parentId: FAKE_PAGE_ID,
      x: cardB.x,
      y: cardB.y,
      rotation: 0,
      meta: {},
      props: cardProps(cardB),
    },
  );
  return { cardA, cardB };
}

test("deletes an arrow marked deleting, even though its link is still present in the snapshot", () => {
  const editor = new FakeCanvasReconcileEditor();
  const { cardA, cardB } = seedTwoCards(editor);
  const link = makeLink({ id: "link-1", from: "card-a", to: "card-b" });
  const arrowId = arrowShapeId(link);
  editor.seed({
    id: arrowId,
    type: "arrow",
    parentId: FAKE_PAGE_ID,
    x: 0,
    y: 0,
    rotation: 0,
    meta: {},
    props: {},
  });

  reconcileCanvasSnapshot(
    editor.asEditor(),
    { nodes: [cardA, cardB], links: [link], frames: [] },
    true,
    emptySet,
    emptySet,
    new Set([arrowId]),
    false,
    emptyStringSet,
  );

  expect(editor.hasShape(arrowId)).toBe(false);
});

test("preserves a transient arrow exactly as-is instead of syncing it to the snapshot", () => {
  const editor = new FakeCanvasReconcileEditor();
  const { cardA, cardB } = seedTwoCards(editor);
  const link = makeLink({ id: "link-1", from: "card-a", to: "card-b" });
  const arrowId = arrowShapeId(link);
  editor.seed({
    id: arrowId,
    type: "arrow",
    parentId: FAKE_PAGE_ID,
    x: 999,
    y: 999,
    rotation: 0,
    meta: {},
    props: { marker: "untouched" },
  });

  reconcileCanvasSnapshot(
    editor.asEditor(),
    { nodes: [cardA, cardB], links: [link], frames: [] },
    true,
    emptySet,
    new Set([arrowId]),
    emptySet,
    false,
    emptyStringSet,
  );

  const arrowShape = editor.shape(arrowId);
  expect(arrowShape?.x).toBe(999);
  expect(arrowShape?.y).toBe(999);
  expect(arrowShape?.props).toEqual({ marker: "untouched" });
  expect(editor.bindingsFor(arrowId)).toHaveLength(0);
});

test("normalizes an existing arrow's bindings in place instead of recreating them", () => {
  const editor = new FakeCanvasReconcileEditor();
  const { cardA, cardB } = seedTwoCards(editor);
  const link = makeLink({ id: "link-1", from: "card-a", to: "card-b" });
  const arrowId = arrowShapeId(link);
  const fromId = nodeShapeId(cardA);
  const toId = nodeShapeId(cardB);
  editor.seed({
    id: arrowId,
    type: "arrow",
    parentId: FAKE_PAGE_ID,
    x: 0,
    y: 0,
    rotation: 0,
    meta: {},
    props: {},
  });
  editor
    .seedBinding({
      id: "binding:start",
      type: "arrow",
      fromId: arrowId,
      toId: fromId,
      props: {
        terminal: "start",
        normalizedAnchor: { x: 0, y: 0 },
        isExact: false,
        isPrecise: true,
        snap: "none",
      },
    })
    .seedBinding({
      id: "binding:end",
      type: "arrow",
      fromId: arrowId,
      toId,
      props: {
        terminal: "end",
        normalizedAnchor: { x: 0, y: 0 },
        isExact: false,
        isPrecise: true,
        snap: "none",
      },
    });

  reconcileCanvasSnapshot(
    editor.asEditor(),
    { nodes: [cardA, cardB], links: [link], frames: [] },
    true,
    emptySet,
    emptySet,
    emptySet,
    false,
    emptyStringSet,
  );

  // Same two bindings, not deleted and recreated.
  const bindings = editor.bindingsFor(arrowId);
  expect(bindings.map((binding) => binding.id).sort()).toEqual(["binding:end", "binding:start"]);

  const target = editor.getShape<CanvasCardShape>(toId)!;
  // Port capabilities are no longer on the record: reconciliation hands them to the port
  // layout from the snapshot it is applying.
  const expectedEndAnchor = tldrawCanvasPortAnchor(
    tldrawCanvasCardPorts({
      width: target.props.w,
      height: target.props.h,
      ...cardPresentation(cardB, true),
    }).find((port) => port.id === "input")!,
    target.props.w,
    target.props.h,
  );
  const endBinding = bindings.find((binding) => binding.id === "binding:end")!;
  expect(endBinding.props.normalizedAnchor).toEqual(expectedEndAnchor);
  expect(endBinding.props.isPrecise).toBe(true);
});

test("creates a fresh arrow with new bindings when no exclusion set and no prior shape apply", () => {
  const editor = new FakeCanvasReconcileEditor();
  const { cardA, cardB } = seedTwoCards(editor);
  const link = makeLink({ id: "link-1", from: "card-a", to: "card-b" });
  const arrowId = arrowShapeId(link);

  reconcileCanvasSnapshot(
    editor.asEditor(),
    { nodes: [cardA, cardB], links: [link], frames: [] },
    true,
    emptySet,
    emptySet,
    emptySet,
    false,
    emptyStringSet,
  );

  expect(editor.hasShape(arrowId)).toBe(true);
  expect(editor.bindingsFor(arrowId)).toHaveLength(2);
});

test("skips updating a post-it note whose object is marked dirty, then applies once it clears", () => {
  const editor = new FakeCanvasReconcileEditor();
  const note = makeNode({
    id: "note-1",
    objectId: "object-1",
    shapeType: "note",
    noteColor: "yellow",
    title: "Fresh title",
    description: "Fresh body",
    x: 0,
    y: 0,
  });
  const noteId = nodeShapeId(note);
  const localEditProps = { color: "light-blue", scale: 2, richText: { local: "unsynced-edit" } };
  editor.seed({
    id: noteId,
    type: "note",
    parentId: FAKE_PAGE_ID,
    x: 0,
    y: 0,
    rotation: 0,
    meta: {},
    props: localEditProps,
  });

  reconcileCanvasSnapshot(
    editor.asEditor(),
    { nodes: [note], links: [], frames: [] },
    true,
    emptySet,
    emptySet,
    emptySet,
    false,
    new Set(["object-1"]),
  );
  expect(editor.shape(noteId)?.props).toEqual(localEditProps);

  reconcileCanvasSnapshot(
    editor.asEditor(),
    { nodes: [note], links: [], frames: [] },
    true,
    emptySet,
    emptySet,
    emptySet,
    false,
    emptyStringSet,
  );
  const updated = editor.shape(noteId)?.props;
  expect(updated).not.toEqual(localEditProps);
  expect(updated?.color).toBe("yellow");
});

test("skips updating a post-it note that is currently being edited", () => {
  const editor = new FakeCanvasReconcileEditor();
  const note = makeNode({
    id: "note-1",
    shapeType: "note",
    noteColor: "yellow",
    x: 0,
    y: 0,
  });
  const noteId = nodeShapeId(note);
  const localEditProps = { color: "light-red", scale: 3, richText: { local: "typing" } };
  editor.seed({
    id: noteId,
    type: "note",
    parentId: FAKE_PAGE_ID,
    x: 0,
    y: 0,
    rotation: 0,
    meta: {},
    props: localEditProps,
  });
  editor.setEditingShapeId(noteId);

  reconcileCanvasSnapshot(
    editor.asEditor(),
    { nodes: [note], links: [], frames: [] },
    true,
    emptySet,
    emptySet,
    emptySet,
    false,
    emptyStringSet,
  );

  expect(editor.shape(noteId)?.props).toEqual(localEditProps);
});
