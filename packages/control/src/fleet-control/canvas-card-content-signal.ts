import { useMemo } from "react";
import { atom, useEditor, useValue, type Atom, type Editor } from "tldraw";

/**
 * A card's display content, as built by `buildCanvasCardModels`
 * (canvas-card-model.ts). Read-only for consumers.
 */
export type CanvasCardContent = Record<string, unknown>;

/** The shape fields the lookup needs. `CanvasCardShape` satisfies this. */
type CanvasCardContentShape = {
  props: { nodeId: string };
};

/** The node fields the writer needs. The card models satisfy this. */
type CanvasCardContentNode = {
  id: string;
  richCard?: CanvasCardContent;
};

const EMPTY_CONTENT: ReadonlyMap<string, CanvasCardContent> = new Map();

/**
 * The content a card renders with when the signal has no entry for its node. A single frozen
 * object rather than a fresh `{}`, because it feeds `useMemo` deps downstream and must keep a
 * stable identity across re-renders.
 */
const NO_CARD_CONTENT: CanvasCardContent = Object.freeze({});

/**
 * One shared content signal per editor, rather than one copy of the payload per shape.
 *
 * This follows `canvasCardDetailSignal` (TldrawCanvasCardShape.tsx): a per-editor atom held in
 * a `WeakMap`, written from exactly one place, and read through PURE `useValue` computations.
 * The purity is the part that matters — a computation that writes state is evaluated an
 * unspecified number of times, and the result then depends on how often it ran. So the write
 * side here is a single effect in TldrawCanvasView (effects are where side effects belong) and
 * every card only selects out of the map.
 *
 * The map's values are the card models, whose identity is preserved across a sync for every
 * card that did not change (see `buildCanvasCardModels`). That is what makes the read cheap:
 * `useValue` re-renders only when the selected value changes by reference, so replacing the map
 * wakes every card's computation but re-renders only the cards whose model is actually new.
 */
const canvasCardContentByEditor = new WeakMap<
  Editor,
  Atom<ReadonlyMap<string, CanvasCardContent>>
>();

export function canvasCardContentSignal(
  editor: Editor,
): Atom<ReadonlyMap<string, CanvasCardContent>> {
  const existing = canvasCardContentByEditor.get(editor);
  if (existing) return existing;
  // Not disposed: the atom's lifetime is the editor's, and the WeakMap releases both together.
  const contents = atom<ReadonlyMap<string, CanvasCardContent>>(
    "canvas card content",
    EMPTY_CONTENT,
  );
  canvasCardContentByEditor.set(editor, contents);
  return contents;
}

/**
 * Publish the card content for a whole node batch. The single writer: called from one effect in
 * TldrawCanvasView whenever the memoized card-model array changes.
 */
export function setCanvasCardContent(
  editor: Editor,
  nodes: readonly CanvasCardContentNode[],
): void {
  const contents = new Map<string, CanvasCardContent>();
  for (const node of nodes) {
    // First occurrence wins on a duplicate id, matching the dedupe in
    // `buildTldrawCanvasSnapshot` (tldraw-canvas-model.ts) — the same node that ends up
    // supplying the card shape.
    if (!node.id || !node.richCard || contents.has(node.id)) continue;
    contents.set(node.id, node.richCard);
  }
  canvasCardContentSignal(editor).set(contents);
}

/**
 * The content for one card shape.
 *
 * The signal is now the only carrier: the payload no longer has a copy in the shape record to
 * fall back on. A shape whose node is gone, or one rendered before the first publish, gets
 * empty content and renders its plain title/description body. The publish effect in
 * TldrawCanvasView runs ahead of the reconcile effect that creates the shapes, so a card is
 * never mounted before its content is available.
 */
export function useCanvasCardContent(shape: CanvasCardContentShape): CanvasCardContent {
  const editor = useEditor();
  const contents = useMemo(() => canvasCardContentSignal(editor), [editor]);
  const nodeId = shape.props.nodeId;
  const content = useValue("canvas card content", () => contents.get().get(nodeId), [
    contents,
    nodeId,
  ]);
  return content ?? NO_CARD_CONTENT;
}
