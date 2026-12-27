import { toRichText, type Editor, type TLArrowBinding, type TLShapeId } from "tldraw";

import {
  tldrawNodesInsideFrame,
  type TldrawCanvasFrameInput,
  type TldrawCanvasSnapshot,
} from "./tldraw-canvas-model";
import { tldrawCanvasArrowReconcileAction } from "./tldraw-canvas-connector-lifecycle";
import { normalizeTldrawPostItColor, tldrawPostItScale } from "./tldraw-post-it";
import {
  tldrawCanvasArrowPlacement,
  tldrawCanvasCardPorts,
  tldrawCanvasPortAnchor,
} from "./tldraw-canvas-ports";
import { CANVAS_CARD_TYPE, type CanvasCardShape } from "./TldrawCanvasCardShape";
import {
  arrowAppearanceProps,
  arrowShapeId,
  canvasShapeIds,
  cardPresentation,
  cardProps,
  frameShapeId,
  nativeNoteText,
  nodeShapeId,
  persistedBindingProps,
  shapeIsVisualFirst,
  tldrawFrameColor,
  tldrawShapeIndex,
} from "./tldraw-canvas-shape-identity";
import {
  canvasCardPortCapabilities,
  setCanvasCardPresentation,
  type CanvasCardPortCapabilities,
} from "./canvas-card-presentation-signal";

// Narrow seam over the real tldraw Editor: only the members reconciliation
// actually calls. Lets this module's reconciliation logic run against a fake
// in-memory editor in tests, without dragging in a real tldraw store.
export type CanvasReconcileEditor = Pick<
  Editor,
  | "getShape"
  | "getCurrentPageShapes"
  | "getCurrentPageId"
  | "createShape"
  | "updateShape"
  | "deleteShape"
  | "deleteShapes"
  | "reparentShapes"
  | "getEditingShapeId"
  | "getBindingsFromShape"
  | "createBindings"
  | "deleteBindings"
  | "run"
  | "getShapePageTransform"
  | "getShapePageBounds"
  | "updateBinding"
> & { store: { mergeRemoteChanges(fn: () => void): void } };

/**
 * Port layout needs values that no longer live on the shape record. Callers that already
 * hold the snapshot pass them in; the rest (a native arrow gesture completing in
 * tldraw-canvas-store-sync.ts) look them up on the presentation signal, which this module
 * publishes before it touches a single shape.
 */
function cardPortCapabilities(
  editor: CanvasReconcileEditor,
  card: CanvasCardShape,
  capabilities: CanvasCardPortCapabilities | undefined,
) {
  return capabilities ?? canvasCardPortCapabilities(editor, card.props.nodeId);
}

export function canvasArrowPagePoint(
  editor: CanvasReconcileEditor,
  shapeId: TLShapeId,
  terminal: "start" | "end",
  semantic: "green" | "blue",
  capabilities?: CanvasCardPortCapabilities,
) {
  const shape = editor.getShape(shapeId);
  if (!shape) return null;
  if (shape.type === CANVAS_CARD_TYPE) {
    const card = shape as CanvasCardShape;
    const ports = tldrawCanvasCardPorts({
      width: card.props.w,
      height: card.props.h,
      ...cardPortCapabilities(editor, card, capabilities),
      visualFirst: shapeIsVisualFirst(card),
    });
    const port =
      terminal === "end"
        ? ports.find((candidate) => candidate.id === "input")
        : (ports.find((candidate) => candidate.id === `output-${semantic}`) ??
          ports.find((candidate) => candidate.terminal === "start"));
    if (port) return editor.getShapePageTransform(card).applyToPoint(port);
  }
  const bounds = editor.getShapePageBounds(shape);
  if (!bounds) return null;
  return {
    x: terminal === "start" ? bounds.maxX : bounds.minX,
    y: bounds.midY,
  };
}

export function reconcileCanvasSnapshot(
  editor: CanvasReconcileEditor,
  snapshot: TldrawCanvasSnapshot,
  advanced: boolean,
  pendingLocalShapeIds: ReadonlySet<TLShapeId>,
  transientArrowShapeIds: ReadonlySet<TLShapeId>,
  deletingArrowShapeIds: ReadonlySet<TLShapeId>,
  nativeArrowGestureActive: boolean,
  dirtyPostItObjectIds: ReadonlySet<string>,
) {
  // Published before any shape is touched, so a card created below already has its glyph,
  // accent, run badge and port capabilities on its first render — and so that a change to
  // any of them arrives here without becoming a shape-record write.
  const presentationEntries = snapshot.nodes.map((node) => ({
    id: node.id,
    presentation: cardPresentation(node, advanced),
  }));
  setCanvasCardPresentation(editor, presentationEntries);
  const presentationByNodeId = new Map(
    presentationEntries.map((entry) => [entry.id, entry.presentation] as const),
  );

  const desiredShapeIds = canvasShapeIds(snapshot);
  const shapeIds = new Map(snapshot.nodes.map((node) => [node.id, nodeShapeId(node)] as const));
  const frameById = new Map(snapshot.frames.map((frame) => [frame.id, frame] as const));
  const parentFrameByNodeId = new Map<string, TldrawCanvasFrameInput>();
  const assignedNodeIds = new Set<string>();
  for (const frame of [...snapshot.frames].sort((a, b) => a.w * a.h - b.w * b.h)) {
    for (const nodeId of tldrawNodesInsideFrame(frame, snapshot.nodes)) {
      if (assignedNodeIds.has(nodeId)) continue;
      assignedNodeIds.add(nodeId);
      parentFrameByNodeId.set(nodeId, frame);
    }
  }

  const missingFrames = snapshot.frames.filter((frame) => !editor.getShape(frameShapeId(frame)));
  if (missingFrames.length > 0) {
    editor.store.mergeRemoteChanges(() => {
      editor.run(
        () => {
          for (const frame of missingFrames) createCanvasFrame(editor, frame);
        },
        { history: "ignore" },
      );
    });
    globalThis.requestAnimationFrame(() => {
      globalThis.requestAnimationFrame(() => {
        reconcileCanvasSnapshot(
          editor,
          snapshot,
          advanced,
          pendingLocalShapeIds,
          transientArrowShapeIds,
          deletingArrowShapeIds,
          nativeArrowGestureActive,
          dirtyPostItObjectIds,
        );
      });
    });
    return;
  }

  editor.store.mergeRemoteChanges(() => {
    editor.run(
      () => {
        const staleShapeIds = editor
          .getCurrentPageShapes()
          .filter(
            (shape) =>
              shape.type === CANVAS_CARD_TYPE ||
              shape.type === "note" ||
              shape.type === "frame" ||
              shape.type === "arrow",
          )
          .filter(
            (shape) =>
              !desiredShapeIds.has(shape.id) &&
              !pendingLocalShapeIds.has(shape.id) &&
              !(shape.type === "arrow" && nativeArrowGestureActive),
          )
          .map((shape) => shape.id);
        if (staleShapeIds.length > 0) editor.deleteShapes(staleShapeIds);

        for (const frame of snapshot.frames) {
          const id = frameShapeId(frame);
          const existing = editor.getShape(id);
          if (existing && existing.type !== "frame") editor.deleteShape(id);
          if (!editor.getShape(id)) {
            createCanvasFrame(editor, frame);
          } else {
            editor.updateShape({
              id,
              type: "frame",
              x: frame.x,
              y: frame.y,
              rotation: frame.rotation ?? 0,
              ...tldrawShapeIndex(frame.stackingIndex),
              props: {
                w: frame.w,
                h: frame.h,
                name: `${frame.objectId ? "Workspace · " : ""}${frame.title}`,
                color: tldrawFrameColor(frame.color),
              },
              meta: {
                agentCanvasFrameId: frame.id,
                agentCanvasObjectId: frame.objectId ?? "",
                agentCanvasColor: frame.color,
              },
            });
          }
        }

        for (const node of snapshot.nodes) {
          const id = shapeIds.get(node.id)!;
          const parentFrame =
            node.parentPresentationId === undefined
              ? parentFrameByNodeId.get(node.id)
              : node.parentPresentationId
                ? frameById.get(node.parentPresentationId)
                : undefined;
          const parentId = parentFrame ? frameShapeId(parentFrame) : editor.getCurrentPageId();
          const existing = editor.getShape(id);
          const expectedType = node.shapeType === "note" ? "note" : CANVAS_CARD_TYPE;
          if (existing && existing.type !== expectedType) editor.deleteShape(id);
          if (expectedType === "note") {
            if (!editor.getShape(id)) {
              editor.createShape({
                id,
                type: "note",
                parentId,
                x: parentFrame ? node.x - parentFrame.x : node.x,
                y: parentFrame ? node.y - parentFrame.y : node.y,
                rotation: node.rotation,
                ...tldrawShapeIndex(node.stackingIndex),
                props: {
                  color: normalizeTldrawPostItColor(node.noteColor),
                  scale: tldrawPostItScale(node.w),
                  richText: toRichText(nativeNoteText(node)),
                },
                meta: { agentCanvasPresentationId: node.id },
              });
            }
            const note = editor.getShape(id);
            if (!note || note.type !== "note") continue;
            const protectLocalEdit =
              editor.getEditingShapeId() === id ||
              (node.objectId !== undefined && dirtyPostItObjectIds.has(node.objectId));
            if (protectLocalEdit) continue;
            if (note.parentId !== parentId) editor.reparentShapes([note], parentId);
            editor.updateShape({
              id,
              type: "note",
              x: parentFrame ? node.x - parentFrame.x : node.x,
              y: parentFrame ? node.y - parentFrame.y : node.y,
              rotation: node.rotation,
              ...tldrawShapeIndex(node.stackingIndex),
              props: {
                color: normalizeTldrawPostItColor(node.noteColor),
                scale: tldrawPostItScale(node.w),
                richText: toRichText(nativeNoteText(node)),
              },
              meta: { agentCanvasPresentationId: node.id },
            });
            continue;
          }
          if (!editor.getShape(id)) {
            editor.createShape({
              id,
              type: CANVAS_CARD_TYPE,
              parentId,
              x: parentFrame ? node.x - parentFrame.x : node.x,
              y: parentFrame ? node.y - parentFrame.y : node.y,
              rotation: node.rotation,
              ...tldrawShapeIndex(node.stackingIndex),
              props: cardProps(node),
            });
          }
          const card = editor.getShape(id);
          if (!card || card.type !== CANVAS_CARD_TYPE) continue;
          if (card.parentId !== parentId) editor.reparentShapes([card], parentId);
          editor.updateShape({
            id,
            type: CANVAS_CARD_TYPE,
            x: parentFrame ? node.x - parentFrame.x : node.x,
            y: parentFrame ? node.y - parentFrame.y : node.y,
            rotation: node.rotation,
            ...tldrawShapeIndex(node.stackingIndex),
            props: cardProps(node),
          });
        }

        for (const link of snapshot.links) {
          const fromId = shapeIds.get(link.from);
          const toId = shapeIds.get(link.to);
          if (!fromId || !toId) continue;
          const fromCapabilities = presentationByNodeId.get(link.from);
          const toCapabilities = presentationByNodeId.get(link.to);
          const sourcePoint = canvasArrowPagePoint(
            editor,
            fromId,
            "start",
            link.port,
            fromCapabilities,
          );
          const targetPoint = canvasArrowPagePoint(editor, toId, "end", link.port, toCapabilities);
          if (!sourcePoint || !targetPoint) continue;
          const placement = tldrawCanvasArrowPlacement(sourcePoint, targetPoint);
          const arrowId = arrowShapeId(link);
          const existing = editor.getShape(arrowId);
          const reconciliation = tldrawCanvasArrowReconcileAction({
            deleting: deletingArrowShapeIds.has(arrowId),
            exists: existing?.type === "arrow",
            transient: transientArrowShapeIds.has(arrowId),
          });
          if (reconciliation === "delete") {
            if (existing) editor.deleteShape(arrowId);
            continue;
          }
          if (reconciliation === "preserve") continue;
          if (existing && existing.type !== "arrow") editor.deleteShape(arrowId);
          if (!editor.getShape(arrowId)) {
            editor.createShape({
              id: arrowId,
              type: "arrow",
              x: placement.x,
              y: placement.y,
              props: {
                color: link.port === "green" ? "green" : "blue",
                ...arrowAppearanceProps(link),
                start: placement.start,
                end: placement.end,
                size: "s",
                arrowheadEnd: "arrow",
                richText: toRichText(""),
              },
              meta: {
                agentCanvasEdgePresentationId: link.id,
              },
            });
          } else {
            editor.updateShape({
              id: arrowId,
              type: "arrow",
              x: placement.x,
              y: placement.y,
              props: {
                color: link.port === "green" ? "green" : "blue",
                ...arrowAppearanceProps(link),
                start: placement.start,
                end: placement.end,
                size: "s",
                arrowheadEnd: "arrow",
                richText: toRichText(""),
              },
              meta: {
                agentCanvasEdgePresentationId: link.id,
              },
            });
          }
          const bindings = editor.getBindingsFromShape(arrowId, "arrow");
          const startBinding = bindings.find((binding) => binding.props.terminal === "start");
          const endBinding = bindings.find((binding) => binding.props.terminal === "end");
          if (startBinding?.toId === fromId && endBinding?.toId === toId) {
            normalizeCanvasCardArrowBinding(editor, startBinding, link.port, fromCapabilities);
            normalizeCanvasCardArrowBinding(editor, endBinding, link.port, toCapabilities);
            continue;
          }
          if (bindings.length > 0) editor.deleteBindings(bindings);
          editor.createBindings([
            {
              type: "arrow",
              fromId: arrowId,
              toId: fromId,
              props: {
                terminal: "start",
                normalizedAnchor: { x: 1, y: 0.5 },
                isExact: false,
                isPrecise: true,
                snap: "none",
                ...persistedBindingProps(link, "start"),
              },
            },
            {
              type: "arrow",
              fromId: arrowId,
              toId,
              props: {
                terminal: "end",
                normalizedAnchor: { x: 0, y: 0.5 },
                isExact: false,
                isPrecise: true,
                snap: "none",
                ...persistedBindingProps(link, "end"),
              },
            },
          ]);
        }
      },
      { history: "ignore" },
    );
  });
}

export function createCanvasFrame(editor: CanvasReconcileEditor, frame: TldrawCanvasFrameInput) {
  editor.createShape({
    id: frameShapeId(frame),
    type: "frame",
    x: frame.x,
    y: frame.y,
    rotation: frame.rotation ?? 0,
    ...tldrawShapeIndex(frame.stackingIndex),
    props: {
      w: frame.w,
      h: frame.h,
      name: `${frame.objectId ? "Workspace · " : ""}${frame.title}`,
      color: tldrawFrameColor(frame.color),
    },
    meta: {
      agentCanvasFrameId: frame.id,
      agentCanvasObjectId: frame.objectId ?? "",
      agentCanvasColor: frame.color,
    },
  });
}

export function normalizeCanvasCardArrowBinding(
  editor: CanvasReconcileEditor,
  binding: TLArrowBinding,
  semantic: "green" | "blue",
  capabilities?: CanvasCardPortCapabilities,
) {
  const target = editor.getShape<CanvasCardShape>(binding.toId);
  if (!target || target.type !== CANVAS_CARD_TYPE) return;
  const ports = tldrawCanvasCardPorts({
    width: target.props.w,
    height: target.props.h,
    ...cardPortCapabilities(editor, target, capabilities),
    visualFirst: shapeIsVisualFirst(target),
  });
  const port =
    binding.props.terminal === "end"
      ? ports.find((candidate) => candidate.id === "input")
      : (ports.find((candidate) => candidate.id === `output-${semantic}`) ??
        ports.find((candidate) => candidate.terminal === "start"));
  if (!port) return;
  const normalizedAnchor = tldrawCanvasPortAnchor(port, target.props.w, target.props.h);
  if (
    binding.props.isPrecise &&
    binding.props.normalizedAnchor.x === normalizedAnchor.x &&
    binding.props.normalizedAnchor.y === normalizedAnchor.y
  ) {
    return;
  }
  editor.updateBinding({
    ...binding,
    props: {
      ...binding.props,
      normalizedAnchor,
      isExact: false,
      isPrecise: true,
    },
  });
}
