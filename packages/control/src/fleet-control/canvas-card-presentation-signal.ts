import { useMemo } from "react";
import { atom, useEditor, useValue, type Atom } from "tldraw";

/**
 * Everything a card DISPLAYS that is not a document fact.
 *
 * The card shape record keeps geometry (`w`/`h`), identity (`nodeId`), the text the
 * non-reactive `getText`/`getAriaDescriptor` readers need (`title`/`description`), and the
 * facts that decide port layout (`isImage`/`presentationFamily`/`isVisualFirst`). Everything
 * here is derived, styled, or live: it is recomputed from this client's own daemon connection
 * and its own UI mode, so it is per-client by nature and has no business in a record that is
 * meant to describe the shared document.
 *
 * `hasGreenOutput`/`hasBlueOutput` are the clearest case: they encode the local `advanced`
 * toggle, so while they lived in props, flipping a per-client UI switch rewrote every card
 * record on the page.
 */
export type CanvasCardPresentation = {
  glyph: string;
  kindLabel: string;
  accent: string;
  accentSoft: string;
  tool: string;
  toolDot: string;
  runLabel: string;
  runFg: string;
  runBg: string;
  showRunState: boolean;
  imageDataUrl: string;
  inCount: number;
  outCount: number;
  inputColor: string;
  hasGreenOutput: boolean;
  hasBlueOutput: boolean;
};

/** The subset that decides where a card's ports sit and what they look like. */
export type CanvasCardPortCapabilities = Pick<
  CanvasCardPresentation,
  "inputColor" | "hasGreenOutput" | "hasBlueOutput"
>;

export type CanvasCardPresentationEntry = {
  id: string;
  presentation: CanvasCardPresentation;
};

/**
 * What a card renders with before its node has been published, or after its node is gone.
 *
 * These are the values the shape's `getDefaultProps` used to carry for the same fields, so a
 * card with no published presentation looks exactly as it did when these were props.
 */
export const CANVAS_CARD_PRESENTATION_DEFAULTS: CanvasCardPresentation = {
  glyph: "◆",
  kindLabel: "Note",
  accent: "#d8a9c4",
  accentSoft: "rgba(224,138,167,.12)",
  tool: "agent",
  toolDot: "#667085",
  runLabel: "",
  runFg: "#475467",
  runBg: "#f2f4f7",
  showRunState: false,
  imageDataUrl: "",
  inCount: 0,
  outCount: 0,
  inputColor: "#667085",
  hasGreenOutput: false,
  hasBlueOutput: false,
};

const CANVAS_CARD_PRESENTATION_KEYS = Object.keys(
  CANVAS_CARD_PRESENTATION_DEFAULTS,
) as (keyof CanvasCardPresentation)[];

/**
 * The signal only ever uses the editor as a `WeakMap` key, so anything editor-shaped works:
 * the real `Editor` on the render side, the narrow `CanvasReconcileEditor` seam on the write
 * side, or a test double.
 */
export type CanvasCardPresentationHost = object;

const EMPTY_PRESENTATIONS: ReadonlyMap<string, CanvasCardPresentation> = new Map();

/**
 * One shared presentation signal per editor, alongside `canvasCardContentSignal`
 * (canvas-card-content-signal.ts) and `canvasCardDetailSignal` (TldrawCanvasCardShape.tsx):
 * a per-editor atom held in a `WeakMap`, written from exactly one place, and read through
 * PURE `useValue` computations.
 *
 * Two signals rather than one because their write patterns differ. The content signal
 * republishes the card models by reference, which are large and change rarely; this one is
 * rebuilt from the snapshot on every reconcile, so it does its own per-entry identity
 * preservation below.
 */
const canvasCardPresentationByEditor = new WeakMap<
  CanvasCardPresentationHost,
  Atom<ReadonlyMap<string, CanvasCardPresentation>>
>();

export function canvasCardPresentationSignal(
  host: CanvasCardPresentationHost,
): Atom<ReadonlyMap<string, CanvasCardPresentation>> {
  const existing = canvasCardPresentationByEditor.get(host);
  if (existing) return existing;
  // Not disposed: the atom's lifetime is the editor's, and the WeakMap releases both together.
  const presentations = atom<ReadonlyMap<string, CanvasCardPresentation>>(
    "canvas card presentation",
    EMPTY_PRESENTATIONS,
  );
  canvasCardPresentationByEditor.set(host, presentations);
  return presentations;
}

function samePresentation(a: CanvasCardPresentation, b: CanvasCardPresentation) {
  return CANVAS_CARD_PRESENTATION_KEYS.every((key) => a[key] === b[key]);
}

/**
 * Publish the presentation for a whole node batch. The single writer: called from
 * `reconcileCanvasSnapshot`, which is the one place that holds both the snapshot's derived
 * per-node values and this client's `advanced` mode.
 *
 * Unchanged entries keep their previous object, and a batch in which nothing moved does not
 * write the atom at all. That is what keeps the read cheap: `useValue` re-renders a card only
 * when the value it selected changes by reference, so one card's run badge flipping must not
 * hand every other card a fresh object.
 */
export function setCanvasCardPresentation(
  host: CanvasCardPresentationHost,
  entries: readonly CanvasCardPresentationEntry[],
): void {
  const signal = canvasCardPresentationSignal(host);
  // Read without capturing so this writer never becomes a dependency of whatever reactive
  // context happens to be driving it — reading the signal it is about to set would make it
  // depend on its own output. Note this runs BEFORE reconcile opens its
  // mergeRemoteChanges/editor.run transaction, so the write is not batched with the shape
  // updates; that is harmless (the atom is not a tldraw record) but worth knowing.
  const previous = signal.__unsafe__getWithoutCapture();
  const next = new Map<string, CanvasCardPresentation>();
  let changed = false;
  for (const entry of entries) {
    // First occurrence wins on a duplicate id, matching the dedupe in
    // `buildTldrawCanvasSnapshot` (tldraw-canvas-model.ts).
    if (!entry.id || next.has(entry.id)) continue;
    const before = previous.get(entry.id);
    if (before && samePresentation(before, entry.presentation)) {
      next.set(entry.id, before);
      continue;
    }
    changed = true;
    next.set(entry.id, entry.presentation);
  }
  if (!changed && next.size === previous.size) return;
  signal.set(next);
}

/**
 * The presentation for one node id, for readers that are not React components — the shape
 * util's `getIndicatorPath` and `getAriaDescriptor`, and arrow-anchor normalization.
 *
 * This read captures when it happens inside a reactive computation, which is what keeps
 * tldraw's selection indicator live: the port geometry it draws no longer changes the shape
 * record, so the atom is the only thing left to depend on.
 */
export function canvasCardPresentation(
  host: CanvasCardPresentationHost,
  nodeId: string,
): CanvasCardPresentation {
  return canvasCardPresentationSignal(host).get().get(nodeId) ?? CANVAS_CARD_PRESENTATION_DEFAULTS;
}

/** The port capabilities for one node id, narrowed to exactly what port layout consumes. */
export function canvasCardPortCapabilities(
  host: CanvasCardPresentationHost,
  nodeId: string,
): CanvasCardPortCapabilities {
  const { inputColor, hasGreenOutput, hasBlueOutput } = canvasCardPresentation(host, nodeId);
  return { inputColor, hasGreenOutput, hasBlueOutput };
}

/** The presentation for one card shape, as a reactive read. */
export function useCanvasCardPresentation(shape: {
  props: { nodeId: string };
}): CanvasCardPresentation {
  const editor = useEditor();
  const presentations = useMemo(() => canvasCardPresentationSignal(editor), [editor]);
  const nodeId = shape.props.nodeId;
  const presentation = useValue("canvas card presentation", () => presentations.get().get(nodeId), [
    presentations,
    nodeId,
  ]);
  return presentation ?? CANVAS_CARD_PRESENTATION_DEFAULTS;
}
