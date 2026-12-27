/**
 * The seam between `TldrawCanvasView` and its extracted tldraw `onMount` store
 * listener (issue #9 item 6(b), step 5).
 *
 * Every `*Ref` here is passed as the SAME object the component holds, never a
 * copy. Several are written by both the mount listener (local -> remote) and
 * the reconcile effect (remote -> local), and it is the shared identity that
 * keeps those two halves agreeing about which shapes are in flight, pending,
 * or being deleted. Copying any of them would produce a canvas that looks
 * correct until two edits race.
 *
 * `MutableRefObject` is used rather than React's `RefObject` because the
 * listener writes `.current` on most of these.
 */
import type { MutableRefObject } from "react";
import type { Editor, TLShapeId } from "tldraw";
import type { CanvasDocument, CanvasDocumentMutation } from "@agent-canvas/shared";

import type { TldrawCanvasSnapshot } from "./tldraw-canvas-model";
import type { TldrawCanvasPort } from "./tldraw-canvas-ports";
import type { TldrawCanvasTool } from "./TldrawCanvasToolbar";

/** Mirrors the object literal held in the component's `mutationCallbacksRef`. */
export type CanvasMutationCallbacks = {
  /** Coalesces by `key`; a later mutation with the same key replaces an earlier one. */
  queue: (key: string, mutation: CanvasDocumentMutation) => void;
  persist: (mutations: CanvasDocumentMutation[]) => void;
  error: (message: string) => void;
};

export type CanvasStoreSyncDeps = {
  // --- canvas identity and the latest rendered snapshot -------------------
  advancedRef: MutableRefObject<boolean>;
  canvasIdRef: MutableRefObject<string>;
  snapshotRef: MutableRefObject<TldrawCanvasSnapshot>;
  documentRef: MutableRefObject<CanvasDocument | null>;
  reconciledCanvasIdRef: MutableRefObject<string | null>;

  // --- mutation queueing -------------------------------------------------
  mutationQueueRef: MutableRefObject<Promise<void>>;
  pendingMutationsRef: MutableRefObject<Map<string, CanvasDocumentMutation>>;
  inFlightMutationsRef: MutableRefObject<Map<string, CanvasDocumentMutation["type"]>>;
  mutationCallbacksRef: MutableRefObject<CanvasMutationCallbacks>;
  recreateMutationByShapeRef: MutableRefObject<
    Map<TLShapeId, { key: string; mutation: CanvasDocumentMutation }>
  >;

  // --- shape bookkeeping shared with the reconcile effect -----------------
  managedShapeIdsRef: MutableRefObject<Set<TLShapeId>>;
  pendingLocalShapeIdsRef: MutableRefObject<Set<TLShapeId>>;
  dirtyPostItObjectIdsRef: MutableRefObject<Set<string>>;
  postItEditVersionsRef: MutableRefObject<Map<string, number>>;

  // --- arrow lifecycle ---------------------------------------------------
  // These three come from the component's single `arrowLifecycleRef` group, so
  // a Fast Refresh cycle swaps them together rather than one at a time.
  transientArrowShapeIdsRef: MutableRefObject<Set<TLShapeId>>;
  deletingArrowShapeIdsRef: MutableRefObject<Set<TLShapeId>>;
  deletingArrowShapeByMutationKeyRef: MutableRefObject<Map<string, TLShapeId>>;
  nativeArrowGestureActiveRef: MutableRefObject<boolean>;
  connectorPortRef: MutableRefObject<"green" | "blue">;

  // --- teardown and component state --------------------------------------
  /** Listener disposers the mount handler appends to; drained on unmount. */
  removeEditorListeners: MutableRefObject<(() => void)[]>;
  setEditor: (editor: Editor | null) => void;
  setTool: (tool: TldrawCanvasTool) => void;
  setActivePortGesture: (
    gesture: { shapeId: TLShapeId; portId: TldrawCanvasPort["id"] } | null,
  ) => void;
};
