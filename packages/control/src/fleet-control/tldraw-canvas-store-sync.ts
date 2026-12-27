/**
 * The tldraw `onMount` store listener, extracted verbatim from
 * `TldrawCanvasView.tsx` (issue #9 item 6(b), the step the plan deferred until
 * steps 1-4 had landed).
 *
 * This is the local->remote half of canvas sync: it subscribes to the tldraw
 * store and translates user edits into canvas mutations. Its sibling,
 * `tldraw-canvas-reconcile.ts`, is the remote->local half.
 *
 * Unlike the reconciler — which was already a free function taking everything
 * as arguments — this body closed over the component's refs and setters, so
 * the extraction introduces an explicit `CanvasStoreSyncDeps` seam. The refs
 * are passed as the SAME MutableRefObject instances the component holds, not
 * copied values: several of them are written from both this listener and the
 * reconcile effect, and sharing the identity is what keeps those two halves
 * agreeing about in-flight/pending shape ids.
 *
 * The body itself is moved unchanged. Do not "clean up" the mutation queueing,
 * the arrow-binding normalization, or the listener teardown while moving it —
 * mistakes here surface as user-visible canvas corruption rather than as test
 * failures.
 */

import type {
  Editor,
  TLArrowBinding,
  TLArrowShape,
  TLEventInfo,
  TLFrameShape,
  TLNoteShape,
  TLShape,
  TLShapeId,
} from "tldraw";
import type { CanvasDocumentMutation } from "@agent-canvas/shared";

import {
  CANVAS_CARD_TYPE,
  PointingCanvasPort,
  type CanvasCardShape,
} from "./TldrawCanvasCardShape";
import {
  arrowShapeId,
  canonicalMutationTargetExists,
  canvasLinkStyleFromDash,
  canvasShapeIds,
  frameShapeId,
} from "./tldraw-canvas-shape-identity";
import {
  normalizeCanvasCardArrowBinding,
  reconcileCanvasSnapshot,
} from "./tldraw-canvas-reconcile";
import { tldrawCanvasArrowEndpointMutations } from "./tldraw-canvas-connector-lifecycle";
import {
  normalizeTldrawPostItColor,
  POST_IT_HEIGHT,
  POST_IT_WIDTH,
  tldrawPostItObjectUpdate,
} from "./tldraw-post-it";
import type { CanvasStoreSyncDeps } from "./tldraw-canvas-store-sync-deps";

/**
 * Moved with the listener: after the extraction its only caller lives here.
 * (U11 deliberately left it behind in the view because the then-unextracted
 * mount listener still called it.)
 */
function canvasArrowPropsForPersistence(arrow: TLArrowShape, bindings: TLArrowBinding[]) {
  return {
    shapeId: arrow.id,
    bend: arrow.props.bend,
    start: arrow.props.start,
    end: arrow.props.end,
    arrowheadStart: arrow.props.arrowheadStart,
    arrowheadEnd: arrow.props.arrowheadEnd,
    bindings: bindings.map((binding) => ({
      toId: binding.toId,
      props: binding.props,
    })),
  };
}

export function createCanvasMountHandler(deps: CanvasStoreSyncDeps) {
  // Destructured rather than referenced as `deps.x` throughout, so the moved
  // body below is byte-identical to what lived in TldrawCanvasView.tsx.
  const {
    advancedRef,
    canvasIdRef,
    connectorPortRef,
    deletingArrowShapeByMutationKeyRef,
    deletingArrowShapeIdsRef,
    dirtyPostItObjectIdsRef,
    documentRef,
    inFlightMutationsRef,
    managedShapeIdsRef,
    mutationCallbacksRef,
    mutationQueueRef,
    nativeArrowGestureActiveRef,
    pendingLocalShapeIdsRef,
    pendingMutationsRef,
    postItEditVersionsRef,
    reconciledCanvasIdRef,
    recreateMutationByShapeRef,
    removeEditorListeners,
    setActivePortGesture,
    setEditor,
    setTool,
    snapshotRef,
    transientArrowShapeIdsRef,
  } = deps;

  return (mountedEditor: Editor) => {
    if (!mountedEditor.getStateDescendant("select.pointing_canvas_port")) {
      mountedEditor.getStateDescendant("select")?.addChild(PointingCanvasPort);
    }
    const initialSnapshot = snapshotRef.current;
    managedShapeIdsRef.current = canvasShapeIds(initialSnapshot);
    for (const removeListener of removeEditorListeners.current) removeListener();
    const pendingArrowPorts = new Map<TLShapeId, "green" | "blue">();
    const persistedNativeShapeIds = new Set<TLShapeId>();
    const gestureArrowShapeIds = new Set<TLShapeId>();
    // Text edits can arrive before the create response refreshes the canonical document.
    // Keep the local identity for the editor lifetime so rapid edit/undo still has a target.
    const localPostItObjectIds = new Map<TLShapeId, string>();

    const recordPresentationRecreate = (shapeId: TLShapeId, presentationId: string) => {
      const presentation = documentRef.current?.presentations.find(
        (candidate) => candidate.id === presentationId,
      );
      if (!presentation) return;
      recreateMutationByShapeRef.current.set(shapeId, {
        key: `presentation:${presentationId}`,
        mutation: {
          type: "createPresentation",
          presentation: {
            id: presentation.id,
            canvasId: presentation.canvasId,
            objectId: presentation.objectId,
            kind: presentation.kind,
            shapeType: presentation.shapeType,
            x: presentation.x,
            y: presentation.y,
            width: presentation.width,
            height: presentation.height,
            rotation: presentation.rotation,
            parentPresentationId: presentation.parentPresentationId,
            stackingIndex: presentation.stackingIndex,
            title: presentation.title,
            color: presentation.color,
            metadata: presentation.metadata,
            status: "visible",
          },
        },
      });
    };

    const recordEdgeRecreate = (shapeId: TLShapeId, edgePresentationId: string) => {
      const edge = documentRef.current?.edgePresentations.find(
        (candidate) => candidate.id === edgePresentationId,
      );
      if (!edge) return;
      recreateMutationByShapeRef.current.set(shapeId, {
        key: `edge:${edgePresentationId}`,
        mutation: {
          type: "createEdgePresentation",
          edgePresentation: {
            id: edge.id,
            canvasId: edge.canvasId,
            relationId: edge.relationId,
            sourcePresentationId: edge.sourcePresentationId,
            targetPresentationId: edge.targetPresentationId,
            port: edge.port,
            style: edge.style,
            routing: edge.routing,
            arrowProps: edge.arrowProps,
            status: "visible",
          },
        },
      });
    };

    const restoreOrCancelDelete = (shapeId: TLShapeId) => {
      const recreate = recreateMutationByShapeRef.current.get(shapeId);
      if (!recreate) return false;
      const pending = pendingMutationsRef.current.get(recreate.key);
      if (pending?.type === "deletePresentation" || pending?.type === "deleteEdgePresentation") {
        pendingMutationsRef.current.delete(recreate.key);
      } else if (
        inFlightMutationsRef.current.get(recreate.key) === "deletePresentation" ||
        inFlightMutationsRef.current.get(recreate.key) === "deleteEdgePresentation" ||
        !canonicalMutationTargetExists(documentRef.current, recreate.mutation)
      ) {
        mutationCallbacksRef.current.queue(recreate.key, recreate.mutation);
      }
      const deletingArrowShapeId = deletingArrowShapeByMutationKeyRef.current.get(recreate.key);
      if (deletingArrowShapeId) deletingArrowShapeIdsRef.current.delete(deletingArrowShapeId);
      deletingArrowShapeByMutationKeyRef.current.delete(recreate.key);
      return true;
    };

    const deleteOrCancelCreate = (
      shapeId: TLShapeId,
      key: string,
      mutation: CanvasDocumentMutation,
    ) => {
      const pending = pendingMutationsRef.current.get(key);
      if (pending?.type === "createPresentation" || pending?.type === "createEdgePresentation") {
        pendingMutationsRef.current.delete(key);
        return;
      }
      if (mutation.type === "deleteEdgePresentation") {
        deletingArrowShapeIdsRef.current.add(shapeId);
        deletingArrowShapeByMutationKeyRef.current.set(key, shapeId);
      }
      mutationCallbacksRef.current.queue(key, mutation);
      const recreate = recreateMutationByShapeRef.current.get(shapeId);
      if (!recreate) return;
      recreateMutationByShapeRef.current.set(shapeId, recreate);
    };

    const presentationIdForShape = (shapeId: TLShapeId) => {
      const shape = mountedEditor.getShape(shapeId);
      if (shape?.type === CANVAS_CARD_TYPE) return (shape as CanvasCardShape).props.nodeId;
      if (shape?.type === "note" && typeof shape.meta.agentCanvasPresentationId === "string") {
        return shape.meta.agentCanvasPresentationId;
      }
      return undefined;
    };

    const persistCompletedArrow = (shapeId: TLShapeId) => {
      const shape = mountedEditor.getShape(shapeId);
      if (!shape || shape.type !== "arrow") {
        transientArrowShapeIdsRef.current.delete(shapeId);
        return false;
      }
      const edgePresentationId =
        typeof shape.meta.agentCanvasEdgePresentationId === "string"
          ? shape.meta.agentCanvasEdgePresentationId
          : snapshotRef.current.links.find((candidate) => arrowShapeId(candidate) === shapeId)?.id;
      const existingEdge = edgePresentationId
        ? documentRef.current?.edgePresentations.find(
            (candidate) => candidate.id === edgePresentationId,
          )
        : undefined;
      const port =
        pendingArrowPorts.get(shapeId) ??
        existingEdge?.port ??
        (shape.props.color === "green" ? "green" : "blue");
      let bindings = mountedEditor.getBindingsFromShape(shapeId, "arrow");
      for (const binding of bindings) {
        normalizeCanvasCardArrowBinding(mountedEditor, binding, port);
      }
      bindings = mountedEditor.getBindingsFromShape(shapeId, "arrow");
      const start = bindings.find((binding) => binding.props.terminal === "start");
      const end = bindings.find((binding) => binding.props.terminal === "end");
      if (!start || !end) {
        if (!existingEdge) {
          mountedEditor.store.mergeRemoteChanges(() => {
            mountedEditor.deleteShape(shapeId);
          });
          pendingLocalShapeIdsRef.current.delete(shapeId);
          pendingArrowPorts.delete(shapeId);
        }
        transientArrowShapeIdsRef.current.delete(shapeId);
        return false;
      }
      const sourcePresentationId = presentationIdForShape(start.toId);
      const targetPresentationId = presentationIdForShape(end.toId);
      const document = documentRef.current;
      const sourcePresentation = document?.presentations.find(
        (presentation) => presentation.id === sourcePresentationId,
      );
      const targetPresentation = document?.presentations.find(
        (presentation) => presentation.id === targetPresentationId,
      );
      if (!sourcePresentation?.objectId || !targetPresentation?.objectId || !document) {
        if (!existingEdge) {
          mountedEditor.store.mergeRemoteChanges(() => {
            mountedEditor.deleteShape(shapeId);
          });
          pendingLocalShapeIdsRef.current.delete(shapeId);
          pendingArrowPorts.delete(shapeId);
        }
        transientArrowShapeIdsRef.current.delete(shapeId);
        mutationCallbacksRef.current.error("Drop connections on an Agent Canvas input port.");
        return false;
      }
      const arrowProps = canvasArrowPropsForPersistence(shape, bindings);
      if (!existingEdge && persistedNativeShapeIds.has(shapeId)) return true;
      transientArrowShapeIdsRef.current.add(shapeId);

      if (!existingEdge) {
        persistedNativeShapeIds.add(shapeId);
        const relationId = globalThis.crypto.randomUUID();
        const nextEdgePresentationId = globalThis.crypto.randomUUID();
        mountedEditor.store.mergeRemoteChanges(() => {
          mountedEditor.updateShape({
            id: shape.id,
            type: "arrow",
            props: { color: port },
            meta: {
              ...shape.meta,
              agentCanvasEdgePresentationId: nextEdgePresentationId,
              agentCanvasRelationId: relationId,
            },
          });
        });
        managedShapeIdsRef.current.add(shapeId);
        const createEdgeMutation: CanvasDocumentMutation = {
          type: "createEdgePresentation",
          edgePresentation: {
            id: nextEdgePresentationId,
            canvasId: document.canvas.id,
            relationId,
            sourcePresentationId: sourcePresentation.id,
            targetPresentationId: targetPresentation.id,
            port,
            style: canvasLinkStyleFromDash(shape.props.dash),
            routing:
              shape.props.kind === "elbow" ? "elbow" : shape.props.bend === 0 ? "straight" : "arc",
            arrowProps,
            status: "visible",
          },
        };
        recreateMutationByShapeRef.current.set(shapeId, {
          key: `edge:${nextEdgePresentationId}`,
          mutation: createEdgeMutation,
        });
        mutationCallbacksRef.current.persist([
          {
            type: "createRelation",
            relation: {
              id: relationId,
              sourceObjectId: sourcePresentation.objectId,
              targetObjectId: targetPresentation.objectId,
              kind: "depends_on",
              status: "confirmed",
              origin: "user",
              metadata: { canvasPort: port },
            },
          },
          createEdgeMutation,
        ]);
      } else {
        const relation = document.relations.find(
          (candidate) => candidate.id === existingEdge.relationId,
        );
        if (!relation) {
          mutationCallbacksRef.current.error("The selected connection has no canonical relation.");
          transientArrowShapeIdsRef.current.delete(shapeId);
          return false;
        }
        const mutations = tldrawCanvasArrowEndpointMutations({
          edge: existingEdge,
          relation,
          sourcePresentation,
          targetPresentation,
          port,
          style: canvasLinkStyleFromDash(shape.props.dash),
          routing:
            shape.props.kind === "elbow" ? "elbow" : shape.props.bend === 0 ? "straight" : "arc",
          arrowProps,
        });
        mutationCallbacksRef.current.persist(mutations);
      }

      void mutationQueueRef.current.finally(() => {
        transientArrowShapeIdsRef.current.delete(shapeId);
      });
      return true;
    };

    const persistAddedShape = (shape: TLShape) => {
      const document = documentRef.current;
      if (!document) return;
      if (recreateMutationByShapeRef.current.has(shape.id)) {
        managedShapeIdsRef.current.add(shape.id);
        restoreOrCancelDelete(shape.id);
        return;
      }
      if (managedShapeIdsRef.current.has(shape.id)) {
        restoreOrCancelDelete(shape.id);
        return;
      }
      if (shape.type === "arrow") {
        pendingLocalShapeIdsRef.current.add(shape.id);
        pendingArrowPorts.set(shape.id, connectorPortRef.current);
        transientArrowShapeIdsRef.current.add(shape.id);
        gestureArrowShapeIds.add(shape.id);
        return;
      }
      if (shape.type === "note") {
        if (typeof shape.meta.agentCanvasPresentationId === "string") return;
        const objectId = globalThis.crypto.randomUUID();
        const presentationId = globalThis.crypto.randomUUID();
        localPostItObjectIds.set(shape.id, objectId);
        const text = mountedEditor.getShapeUtil(shape).getText(shape)?.trim() || "New post-it";
        const bounds = mountedEditor.getShapePageBounds(shape);
        mountedEditor.store.mergeRemoteChanges(() => {
          mountedEditor.updateShape({
            id: shape.id,
            type: "note",
            meta: { ...shape.meta, agentCanvasPresentationId: presentationId },
          });
        });
        pendingLocalShapeIdsRef.current.add(shape.id);
        managedShapeIdsRef.current.add(shape.id);
        const createPresentationMutation: CanvasDocumentMutation = {
          type: "createPresentation",
          presentation: {
            id: presentationId,
            canvasId: document.canvas.id,
            objectId,
            kind: "card",
            shapeType: "note",
            x: bounds?.x ?? shape.x,
            y: bounds?.y ?? shape.y,
            width: bounds?.width ?? POST_IT_WIDTH,
            height: bounds?.height ?? POST_IT_HEIGHT,
            rotation: shape.rotation,
            stackingIndex: String(shape.index),
            color: normalizeTldrawPostItColor(shape.props.color),
            metadata: { tldrawShapeId: shape.id },
            status: "visible",
          },
        };
        recreateMutationByShapeRef.current.set(shape.id, {
          key: `presentation:${presentationId}`,
          mutation: createPresentationMutation,
        });
        mutationCallbacksRef.current.persist([
          {
            type: "createObject",
            object: {
              id: objectId,
              kind: "text",
              title: text.split("\n")[0] || "New post-it",
              content: { type: "text", title: text.split("\n")[0] || "New post-it", sub: text },
              status: "active",
            },
          },
          createPresentationMutation,
        ]);
        return;
      }
      if (shape.type === "frame") {
        if (typeof shape.meta.agentCanvasFrameId === "string") return;
        const frameId = globalThis.crypto.randomUUID();
        mountedEditor.store.mergeRemoteChanges(() => {
          mountedEditor.updateShape({
            id: shape.id,
            type: "frame",
            meta: { ...shape.meta, agentCanvasFrameId: frameId },
          });
        });
        pendingLocalShapeIdsRef.current.add(shape.id);
        managedShapeIdsRef.current.add(shape.id);
        const createFrameMutation: CanvasDocumentMutation = {
          type: "createPresentation",
          presentation: {
            id: frameId,
            canvasId: document.canvas.id,
            kind: "frame",
            shapeType: "frame",
            x: shape.x,
            y: shape.y,
            width: shape.props.w,
            height: shape.props.h,
            rotation: shape.rotation,
            stackingIndex: String(shape.index),
            title: shape.props.name || "Frame",
            color: shape.props.color,
            metadata: { tldrawShapeId: shape.id },
            status: "visible",
          },
        };
        recreateMutationByShapeRef.current.set(shape.id, {
          key: `presentation:${frameId}`,
          mutation: createFrameMutation,
        });
        mutationCallbacksRef.current.persist([createFrameMutation]);
        return;
      }
      if (shape.type === CANVAS_CARD_TYPE) {
        const card = shape as CanvasCardShape;
        const source = document.presentations.find(
          (presentation) => presentation.id === card.props.nodeId,
        );
        if (!source?.objectId) return;
        const presentationId = globalThis.crypto.randomUUID();
        const pagePoint = mountedEditor.getShapePageTransform(card).point();
        mountedEditor.store.mergeRemoteChanges(() => {
          mountedEditor.updateShape({
            id: card.id,
            type: CANVAS_CARD_TYPE,
            props: { nodeId: presentationId },
          });
        });
        pendingLocalShapeIdsRef.current.add(shape.id);
        managedShapeIdsRef.current.add(shape.id);
        const createCardMutation: CanvasDocumentMutation = {
          type: "createPresentation",
          presentation: {
            id: presentationId,
            canvasId: document.canvas.id,
            objectId: source.objectId,
            kind: source.kind,
            shapeType: source.shapeType ?? CANVAS_CARD_TYPE,
            x: pagePoint.x,
            y: pagePoint.y,
            width: card.props.w,
            height: card.props.h,
            rotation: card.rotation,
            stackingIndex: String(card.index),
            metadata: { ...source.metadata, tldrawShapeId: card.id },
            status: "visible",
          },
        };
        recreateMutationByShapeRef.current.set(shape.id, {
          key: `presentation:${presentationId}`,
          mutation: createCardMutation,
        });
        mutationCallbacksRef.current.persist([createCardMutation]);
      }
    };

    const removeStoreListener = mountedEditor.store.listen(
      (entry) => {
        for (const added of Object.values(entry.changes.added)) {
          if (added.typeName === "binding" && added.type === "arrow") {
            if (nativeArrowGestureActiveRef.current) {
              gestureArrowShapeIds.add(added.fromId);
              transientArrowShapeIdsRef.current.add(added.fromId);
            }
            continue;
          }
          if (added.typeName === "shape") persistAddedShape(added);
        }
        for (const removed of Object.values(entry.changes.removed)) {
          if (removed.typeName === "binding" && removed.type === "arrow") {
            if (nativeArrowGestureActiveRef.current) {
              gestureArrowShapeIds.add(removed.fromId);
              transientArrowShapeIdsRef.current.add(removed.fromId);
            }
            continue;
          }
          if (removed.typeName !== "shape") continue;
          pendingLocalShapeIdsRef.current.delete(removed.id);
          if (removed.type === CANVAS_CARD_TYPE) {
            const nodeId = (removed as CanvasCardShape).props.nodeId;
            if (documentRef.current?.presentations.some((item) => item.id === nodeId)) {
              recordPresentationRecreate(removed.id, nodeId);
              deleteOrCancelCreate(removed.id, `presentation:${nodeId}`, {
                type: "deletePresentation",
                id: nodeId,
              });
            } else {
              const recreate = recreateMutationByShapeRef.current.get(removed.id);
              if (recreate) {
                deleteOrCancelCreate(removed.id, recreate.key, {
                  type: "deletePresentation",
                  id: nodeId,
                });
              }
            }
            continue;
          }
          if (
            removed.type === "note" &&
            typeof removed.meta.agentCanvasPresentationId === "string"
          ) {
            const presentationId = removed.meta.agentCanvasPresentationId;
            recordPresentationRecreate(removed.id, presentationId);
            deleteOrCancelCreate(removed.id, `presentation:${presentationId}`, {
              type: "deletePresentation",
              id: presentationId,
            });
            continue;
          }
          if (removed.type === "frame") {
            const frameId = removed.meta.agentCanvasFrameId;
            if (
              typeof frameId === "string" &&
              documentRef.current?.presentations.some((item) => item.id === frameId)
            ) {
              recordPresentationRecreate(removed.id, frameId);
              deleteOrCancelCreate(removed.id, `presentation:${frameId}`, {
                type: "deletePresentation",
                id: frameId,
              });
            } else if (typeof frameId === "string") {
              const recreate = recreateMutationByShapeRef.current.get(removed.id);
              if (recreate) {
                deleteOrCancelCreate(removed.id, recreate.key, {
                  type: "deletePresentation",
                  id: frameId,
                });
              }
            }
            continue;
          }
          if (removed.type === "arrow") {
            const link =
              snapshotRef.current.links.find(
                (candidate) => arrowShapeId(candidate) === removed.id,
              ) ??
              (typeof removed.meta.agentCanvasEdgePresentationId === "string"
                ? {
                    id: removed.meta.agentCanvasEdgePresentationId,
                  }
                : undefined);
            if (link?.id) {
              recordEdgeRecreate(removed.id, link.id);
              deleteOrCancelCreate(removed.id, `edge:${link.id}`, {
                type: "deleteEdgePresentation",
                id: link.id,
              });
            }
          }
        }
        for (const [previous, updated] of Object.values(entry.changes.updated)) {
          if (updated.typeName === "binding" && updated.type === "arrow") {
            if (nativeArrowGestureActiveRef.current) {
              gestureArrowShapeIds.add(updated.fromId);
              transientArrowShapeIdsRef.current.add(updated.fromId);
            }
            continue;
          }
          if (updated.typeName !== "shape") continue;
          if (updated.type === CANVAS_CARD_TYPE) {
            const shape = updated as CanvasCardShape;
            if (
              !documentRef.current?.presentations.some(
                (presentation) => presentation.id === shape.props.nodeId,
              )
            ) {
              continue;
            }
            const pagePoint = mountedEditor.getShapePageTransform(shape).point();
            const parent = mountedEditor.getShape(shape.parentId);
            const parentPresentationId =
              parent?.type === "frame" && typeof parent.meta.agentCanvasFrameId === "string"
                ? parent.meta.agentCanvasFrameId
                : null;
            mutationCallbacksRef.current.queue(`presentation:${shape.props.nodeId}`, {
              type: "updatePresentation",
              id: shape.props.nodeId,
              patch: {
                x: pagePoint.x,
                y: pagePoint.y,
                width: shape.props.w,
                height: shape.props.h,
                rotation: shape.rotation,
                parentPresentationId,
                stackingIndex: String(shape.index),
              },
            });
          } else if (
            updated.type === "note" &&
            typeof updated.meta.agentCanvasPresentationId === "string"
          ) {
            const note = updated as TLNoteShape;
            const presentationId = note.meta.agentCanvasPresentationId as string;
            const presentation = documentRef.current?.presentations.find(
              (candidate) => candidate.id === presentationId,
            );
            const object = presentation?.objectId
              ? documentRef.current?.objects.find(
                  (candidate) => candidate.id === presentation.objectId,
                )
              : undefined;
            const pagePoint = mountedEditor.getShapePageTransform(note).point();
            const pageBounds = mountedEditor.getShapePageBounds(note);
            const parent = mountedEditor.getShape(note.parentId);
            mutationCallbacksRef.current.queue(`presentation:${presentationId}`, {
              type: "updatePresentation",
              id: presentationId,
              patch: {
                x: pagePoint.x,
                y: pagePoint.y,
                width: pageBounds?.width ?? POST_IT_WIDTH,
                height: pageBounds?.height ?? POST_IT_HEIGHT,
                rotation: note.rotation,
                parentPresentationId:
                  parent?.type === "frame" && typeof parent.meta.agentCanvasFrameId === "string"
                    ? parent.meta.agentCanvasFrameId
                    : null,
                stackingIndex: String(note.index),
                color: normalizeTldrawPostItColor(note.props.color),
              },
            });
            const text = mountedEditor.getShapeUtil(note).getText(note)?.trim() ?? "";
            const previousNote =
              previous.typeName === "shape" && previous.type === "note"
                ? (previous as TLNoteShape)
                : undefined;
            const previousText = previousNote
              ? (mountedEditor.getShapeUtil(previousNote).getText(previousNote)?.trim() ?? "")
              : text;
            if (text !== previousText) {
              const objectUpdate = tldrawPostItObjectUpdate(
                object,
                localPostItObjectIds.get(note.id),
                text,
              );
              if (objectUpdate) {
                dirtyPostItObjectIdsRef.current.add(objectUpdate.id);
                postItEditVersionsRef.current.set(
                  objectUpdate.id,
                  (postItEditVersionsRef.current.get(objectUpdate.id) ?? 0) + 1,
                );
                mutationCallbacksRef.current.queue(`object:${objectUpdate.id}`, objectUpdate);
              }
            }
          } else if (updated.type === "frame") {
            const shape = updated as TLFrameShape;
            const frameId = shape.meta.agentCanvasFrameId;
            if (typeof frameId !== "string") continue;
            mutationCallbacksRef.current.queue(`presentation:${frameId}`, {
              type: "updatePresentation",
              id: frameId,
              patch: {
                x: shape.x,
                y: shape.y,
                width: shape.props.w,
                height: shape.props.h,
                rotation: shape.rotation,
                stackingIndex: String(shape.index),
                title: shape.props.name.replace(/^Workspace · /, "") || "Frame",
                color: shape.props.color,
              },
            });
            for (const child of mountedEditor.getCurrentPageShapes()) {
              if (child.type !== CANVAS_CARD_TYPE || child.parentId !== shape.id) continue;
              const childShape = child as CanvasCardShape;
              const pagePoint = mountedEditor.getShapePageTransform(childShape).point();
              mutationCallbacksRef.current.queue(`presentation:${childShape.props.nodeId}`, {
                type: "updatePresentation",
                id: childShape.props.nodeId,
                patch: {
                  x: pagePoint.x,
                  y: pagePoint.y,
                  parentPresentationId: frameId,
                  stackingIndex: String(childShape.index),
                },
              });
            }
          } else if (updated.type === "arrow") {
            if (nativeArrowGestureActiveRef.current) {
              gestureArrowShapeIds.add(updated.id);
              transientArrowShapeIdsRef.current.add(updated.id);
              continue;
            }
            const link = snapshotRef.current.links.find(
              (candidate) => arrowShapeId(candidate) === updated.id,
            );
            if (!link) {
              continue;
            }
            const arrow = updated as TLArrowShape;
            const bindings = mountedEditor.getBindingsFromShape(arrow.id, "arrow");
            mutationCallbacksRef.current.queue(`edge:${link.id}`, {
              type: "updateEdgePresentation",
              id: link.id,
              patch: {
                style: canvasLinkStyleFromDash(arrow.props.dash),
                routing:
                  arrow.props.kind === "elbow"
                    ? "elbow"
                    : arrow.props.bend === 0
                      ? "straight"
                      : "arc",
                arrowProps: {
                  shapeId: arrow.id,
                  bend: arrow.props.bend,
                  start: arrow.props.start,
                  end: arrow.props.end,
                  arrowheadStart: arrow.props.arrowheadStart,
                  arrowheadEnd: arrow.props.arrowheadEnd,
                  bindings: bindings.map((binding) => ({
                    toId: binding.toId,
                    props: binding.props,
                  })),
                },
              },
            });
          }
        }
      },
      { source: "user", scope: "document" },
    );
    const handleBeforeEvent = (event: TLEventInfo) => {
      if (
        event.type === "pointer" &&
        event.name === "pointer_down" &&
        mountedEditor.getCurrentToolId() === "arrow"
      ) {
        nativeArrowGestureActiveRef.current = true;
      }
    };
    const handleEvent = (event: TLEventInfo) => {
      const interactionEnded =
        (event.type === "pointer" && event.name === "pointer_up") ||
        (event.type === "misc" && event.name === "cancel");
      if (!interactionEnded) return;
      if (!nativeArrowGestureActiveRef.current) {
        globalThis.setTimeout(() => {
          const currentTool = mountedEditor.getCurrentToolId();
          if (currentTool.startsWith("select")) setTool("select");
          if (currentTool === "hand") setTool("hand");
          if (currentTool === "note") setTool("post-it");
        }, 0);
        return;
      }
      globalThis.setTimeout(() => {
        const completedArrowIds = new Set(gestureArrowShapeIds);
        gestureArrowShapeIds.clear();
        for (const shapeId of pendingLocalShapeIdsRef.current) {
          if (mountedEditor.getShape(shapeId)?.type === "arrow") completedArrowIds.add(shapeId);
        }
        for (const shapeId of mountedEditor.getSelectedShapeIds()) {
          if (mountedEditor.getShape(shapeId)?.type === "arrow") completedArrowIds.add(shapeId);
        }
        let shouldRestoreCanonicalArrow = false;
        for (const arrowId of completedArrowIds) {
          if (!persistCompletedArrow(arrowId)) shouldRestoreCanonicalArrow = true;
        }
        nativeArrowGestureActiveRef.current = false;
        setActivePortGesture(null);
        setTool("select");
        if (shouldRestoreCanonicalArrow) {
          reconcileCanvasSnapshot(
            mountedEditor,
            snapshotRef.current,
            advancedRef.current,
            pendingLocalShapeIdsRef.current,
            transientArrowShapeIdsRef.current,
            deletingArrowShapeIdsRef.current,
            false,
            dirtyPostItObjectIdsRef.current,
          );
        }
      }, 0);
    };
    mountedEditor.on("before-event", handleBeforeEvent);
    mountedEditor.on("event", handleEvent);
    const removeBeforeEventListener = () => {
      mountedEditor.off("before-event", handleBeforeEvent);
    };
    const removeEventListener = () => {
      mountedEditor.off("event", handleEvent);
    };
    removeEditorListeners.current = [
      removeStoreListener,
      removeBeforeEventListener,
      removeEventListener,
    ];
    globalThis.requestAnimationFrame(() => {
      const requiresFrameSettle = snapshotRef.current.frames.some(
        (frame) => !mountedEditor.getShape(frameShapeId(frame)),
      );
      reconcileCanvasSnapshot(
        mountedEditor,
        snapshotRef.current,
        advancedRef.current,
        pendingLocalShapeIdsRef.current,
        transientArrowShapeIdsRef.current,
        deletingArrowShapeIdsRef.current,
        nativeArrowGestureActiveRef.current,
        dirtyPostItObjectIdsRef.current,
      );
      reconciledCanvasIdRef.current = canvasIdRef.current;
      if (requiresFrameSettle) {
        globalThis.requestAnimationFrame(() => {
          globalThis.requestAnimationFrame(() => {
            reconcileCanvasSnapshot(
              mountedEditor,
              snapshotRef.current,
              advancedRef.current,
              pendingLocalShapeIdsRef.current,
              transientArrowShapeIdsRef.current,
              deletingArrowShapeIdsRef.current,
              nativeArrowGestureActiveRef.current,
              dirtyPostItObjectIdsRef.current,
            );
            setEditor(mountedEditor);
          });
        });
      } else {
        setEditor(mountedEditor);
      }
    });
  };
}
