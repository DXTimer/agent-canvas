// @refresh reset
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  DefaultColorStyle,
  startEditingShapeWithRichText,
  Tldraw,
  useValue,
  type Editor,
  type TLShapeId,
} from "tldraw";
import type {
  CanvasDocument,
  CanvasDocumentMutation,
  FinalizeSavedImageEditResponse,
} from "@agent-canvas/shared";
import { useTheme } from "@astryxdesign/core/theme";
import "tldraw/tldraw.css";

import { loadCanvasDocument, mutateCanvasDocument } from "../data/client";
import { createCanvasPageCoordinateAdapter } from "../file-import/placement";
import type { CanvasFileImportCanvasControl } from "./CanvasFileImportSurface";
import {
  buildCanonicalTldrawCanvasSnapshot,
  buildTldrawCanvasSnapshot,
  type TldrawCanvasLinkInput,
  type TldrawCanvasFrameInput,
  type TldrawCanvasNodeInput,
  type TldrawCanvasLinkSnapshot,
} from "./tldraw-canvas-model";
import {
  TldrawCanvasToolbar,
  type TldrawCanvasControls,
  type TldrawCanvasTool,
} from "./TldrawCanvasToolbar";
import {
  AGENT_CANVAS_TLDRAW_OPTIONS,
  AGENT_CANVAS_TLDRAW_OVERRIDES,
} from "./tldraw-managed-file-ingress";
import {
  managedImageEditorTargetForPresentation,
  subscribeManagedImageEditorRequests,
  type ManagedImageEditorTarget,
} from "../image-editor/managed-image-editor-target";
import { ManagedImageEditorSession } from "../image-edit/ManagedImageEditorSession";
import { type TldrawCanvasPort } from "./tldraw-canvas-ports";
import {
  loadLastTldrawPostItColor,
  saveLastTldrawPostItColor,
  type TldrawPostItColor,
} from "./tldraw-post-it";
import {
  CANVAS_CARD_TYPE,
  CanvasPortGestureContext,
  ManagedImageEditorContext,
  projectionComponents,
  shapeUtils,
  type CanvasCardShape,
  type CanvasPortGestureContextValue,
} from "./TldrawCanvasCardShape";
import { setCanvasCardContent } from "./canvas-card-content-signal";
import { TldrawEdgeInspector } from "./TldrawEdgeInspector";
import { createCanvasMountHandler } from "./tldraw-canvas-store-sync";
import {
  arrowAppearanceProps,
  arrowShapeId,
  canvasMutationKey,
  canvasShapeIds,
  nodeShapeId,
} from "./tldraw-canvas-shape-identity";
import { reconcileCanvasSnapshot } from "./tldraw-canvas-reconcile";

type TldrawCanvasViewProps = {
  advanced: boolean;
  canvasId: string;
  canvasRevision: number;
  nodes: TldrawCanvasNodeInput[];
  links: TldrawCanvasLinkInput[];
  frames: TldrawCanvasFrameInput[];
  fileImportControls?: ReactNode;
  storeLoaded: boolean;
  controls: TldrawCanvasControls;
  onNodeOpen: (nodeId: string) => void;
  onNodeDetailClose: () => void;
  onFileImportCanvasControl?: (control: CanvasFileImportCanvasControl | null) => void;
};

export function TldrawCanvasView({
  advanced,
  canvasId,
  canvasRevision,
  nodes,
  links,
  frames,
  fileImportControls,
  storeLoaded,
  controls,
  onNodeOpen,
  onNodeDetailClose,
  onFileImportCanvasControl,
}: TldrawCanvasViewProps) {
  const { mode: appearanceMode } = useTheme();
  const tldrawLicenseKey = import.meta.env.VITE_TLDRAW_LICENSE_KEY?.trim();
  const [canvasDocument, setCanvasDocument] = useState<CanvasDocument | null>(null);
  const [documentError, setDocumentError] = useState("");
  const documentRef = useRef<CanvasDocument | null>(null);
  documentRef.current = canvasDocument;
  const mutationQueueRef = useRef(Promise.resolve());
  const pendingMutationsRef = useRef(new Map<string, CanvasDocumentMutation>());
  const inFlightMutationsRef = useRef(new Map<string, CanvasDocumentMutation["type"]>());
  const pendingMutationTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const dirtyPostItObjectIdsRef = useRef(new Set<string>());
  const postItEditVersionsRef = useRef(new Map<string, number>());
  const controlsRef = useRef(controls);
  controlsRef.current = controls;
  const snapshot = useMemo(
    () =>
      canvasDocument
        ? buildCanonicalTldrawCanvasSnapshot(canvasDocument, nodes)
        : buildTldrawCanvasSnapshot(nodes, links, frames),
    [canvasDocument, frames, links, nodes],
  );
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const advancedRef = useRef(advanced);
  advancedRef.current = advanced;
  const canvasIdRef = useRef(canvasId);
  canvasIdRef.current = canvasId;
  const callbacksRef = useRef({
    onNodeDetailClose,
    onNodeOpen,
  });
  callbacksRef.current = {
    onNodeDetailClose,
    onNodeOpen,
  };
  const managedShapeIdsRef = useRef(new Set<TLShapeId>());
  const pendingLocalShapeIdsRef = useRef(new Set<TLShapeId>());
  // Keep related arrow bookkeeping behind one hook. Besides making the state
  // atomic, this avoids changing the component's hook signature when another
  // lifecycle set is needed during local Fast Refresh.
  const arrowLifecycleRef = useRef({
    transientArrowShapeIdsRef: { current: new Set<TLShapeId>() },
    deletingArrowShapeIdsRef: { current: new Set<TLShapeId>() },
    deletingArrowShapeByMutationKeyRef: {
      current: new Map<string, TLShapeId>(),
    },
  });
  const {
    transientArrowShapeIdsRef,
    deletingArrowShapeIdsRef,
    deletingArrowShapeByMutationKeyRef,
  } = arrowLifecycleRef.current;
  const nativeArrowGestureActiveRef = useRef(false);
  const recreateMutationByShapeRef = useRef(
    new Map<TLShapeId, { key: string; mutation: CanvasDocumentMutation }>(),
  );
  const reconciledCanvasIdRef = useRef<string | null>(null);
  const removeEditorListeners = useRef<(() => void)[]>([]);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [tool, setTool] = useState<TldrawCanvasTool>("select");
  const [postItColor, setPostItColor] = useState<TldrawPostItColor>(loadLastTldrawPostItColor);
  const [activePortGesture, setActivePortGesture] = useState<{
    shapeId: TLShapeId;
    portId: TldrawCanvasPort["id"];
  } | null>(null);
  const connectorPortRef = useRef<"green" | "blue">("blue");
  const portGestureContext = useMemo<CanvasPortGestureContextValue>(
    () => ({
      active: activePortGesture,
      begin: (shapeId, port) => {
        nativeArrowGestureActiveRef.current = true;
        setActivePortGesture({ shapeId, portId: port.id });
        if (port.terminal === "start") {
          connectorPortRef.current = port.semantic;
          setTool(port.semantic === "green" ? "arrow-green" : "arrow-blue");
        }
      },
    }),
    [activePortGesture],
  );
  const [selectedLink, setSelectedLink] = useState<TldrawCanvasLinkSnapshot | null>(null);
  const [imageEditorTarget, setImageEditorTarget] = useState<ManagedImageEditorTarget | null>(null);
  const pendingImageEditFocusPresentationIdRef = useRef<string | null>(null);
  useEffect(
    () =>
      subscribeManagedImageEditorRequests((presentationId) => {
        const target = managedImageEditorTargetForPresentation(nodes, presentationId);
        if (target) setImageEditorTarget(target);
      }),
    [nodes],
  );
  const selectedShapeId = useValue(
    "selected Agent Canvas shape",
    () => {
      const ids = editor?.getSelectedShapeIds() ?? [];
      return ids.length === 1 ? ids[0] : null;
    },
    [editor],
  );

  // The single writer for the per-editor card content signal
  // (canvas-card-content-signal.ts). `nodes` is the memoized card-model array,
  // so this runs once per real change to the cards rather than per render, and
  // the cards that did not change keep the model identity that lets their
  // signal read skip the re-render.
  useEffect(() => {
    if (!editor) return;
    setCanvasCardContent(editor, nodes);
  }, [editor, nodes]);

  const persistMutationBatch = useCallback(
    (mutations: CanvasDocumentMutation[]) => {
      if (mutations.length === 0) return;
      const postItVersions = new Map(
        mutations.flatMap((mutation) =>
          mutation.type === "updateObject" && dirtyPostItObjectIdsRef.current.has(mutation.id)
            ? [[mutation.id, postItEditVersionsRef.current.get(mutation.id) ?? 0] as const]
            : [],
        ),
      );
      mutationQueueRef.current = mutationQueueRef.current
        .catch(() => undefined)
        .then(async () => {
          const current = documentRef.current;
          if (!current || current.canvas.id !== canvasIdRef.current) return;
          const keyedMutations = mutations
            .map((mutation) => ({ key: canvasMutationKey(mutation), mutation }))
            .filter(
              (
                entry,
              ): entry is {
                key: string;
                mutation: CanvasDocumentMutation;
              } => Boolean(entry.key),
            );
          for (const { key, mutation } of keyedMutations) {
            inFlightMutationsRef.current.set(key, mutation.type);
          }
          try {
            const result = await mutateCanvasDocument({
              canvasId: current.canvas.id,
              expectedRevision: current.revision,
              idempotencyKey: globalThis.crypto.randomUUID(),
              mutations,
            });
            if (canvasIdRef.current !== result.document.canvas.id) return;
            for (const { key, mutation } of keyedMutations) {
              if (
                mutation.type !== "deleteEdgePresentation" ||
                result.document.edgePresentations.some((edge) => edge.id === mutation.id)
              ) {
                continue;
              }
              const shapeId = deletingArrowShapeByMutationKeyRef.current.get(key);
              if (shapeId) deletingArrowShapeIdsRef.current.delete(shapeId);
              deletingArrowShapeByMutationKeyRef.current.delete(key);
            }
            for (const [objectId, persistedVersion] of postItVersions) {
              if (postItEditVersionsRef.current.get(objectId) === persistedVersion) {
                dirtyPostItObjectIdsRef.current.delete(objectId);
              }
            }
            documentRef.current = result.document;
            setCanvasDocument(result.document);
            setDocumentError("");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            setDocumentError(message);
            try {
              const authoritative = await loadCanvasDocument(canvasIdRef.current);
              for (const { key, mutation } of keyedMutations) {
                if (mutation.type !== "deleteEdgePresentation") continue;
                const shapeId = deletingArrowShapeByMutationKeyRef.current.get(key);
                if (shapeId) deletingArrowShapeIdsRef.current.delete(shapeId);
                deletingArrowShapeByMutationKeyRef.current.delete(key);
              }
              documentRef.current = authoritative;
              setCanvasDocument(authoritative);
              controlsRef.current.reloadAfterSaveError();
            } catch {
              // Keep the original mutation error visible until the user retries.
            }
          } finally {
            for (const { key } of keyedMutations) inFlightMutationsRef.current.delete(key);
          }
        });
    },
    [deletingArrowShapeByMutationKeyRef, deletingArrowShapeIdsRef],
  );

  const handleImageEditCommitted = useCallback(
    async (response: FinalizeSavedImageEditResponse, mode: "update_source" | "create_copy") => {
      const target = imageEditorTarget;
      if (!target) return;
      const presentation = documentRef.current?.presentations.find(
        (candidate) => candidate.id === target.presentationId,
      );
      if (mode === "create_copy") {
        await controlsRef.current.placeSource(
          response.content.item.id,
          presentation ? { x: presentation.x + 32, y: presentation.y + 32 } : undefined,
        );
        return;
      }
      if (target.revisionPolicy === "pinned" && presentation) {
        persistMutationBatch([
          {
            type: "updatePresentation",
            id: presentation.id,
            patch: {
              metadata: {
                ...presentation.metadata,
                sourceRevisionPolicy: "pinned",
                pinCurrentSourceRevision: true,
              },
            },
          },
        ]);
        await mutationQueueRef.current;
      }
      pendingImageEditFocusPresentationIdRef.current = target.presentationId;
      controlsRef.current.reloadAfterSaveError();
    },
    [imageEditorTarget, persistMutationBatch],
  );

  const flushPendingMutations = useCallback(() => {
    if (pendingMutationTimerRef.current !== null) {
      globalThis.clearTimeout(pendingMutationTimerRef.current);
      pendingMutationTimerRef.current = null;
    }
    const mutations = [...pendingMutationsRef.current.values()];
    pendingMutationsRef.current.clear();
    persistMutationBatch(mutations);
  }, [persistMutationBatch]);

  const queueCanvasMutation = useCallback(
    (key: string, mutation: CanvasDocumentMutation) => {
      pendingMutationsRef.current.set(key, mutation);
      if (pendingMutationTimerRef.current !== null) {
        globalThis.clearTimeout(pendingMutationTimerRef.current);
      }
      pendingMutationTimerRef.current = globalThis.setTimeout(flushPendingMutations, 180);
    },
    [flushPendingMutations],
  );

  const mutationCallbacksRef = useRef({
    queue: queueCanvasMutation,
    persist: persistMutationBatch,
    error: (message: string) => setDocumentError(message),
  });
  mutationCallbacksRef.current.queue = queueCanvasMutation;
  mutationCallbacksRef.current.persist = persistMutationBatch;
  mutationCallbacksRef.current.error = (message: string) => setDocumentError(message);

  useEffect(() => {
    let cancelled = false;
    const canvasChanged = documentRef.current?.canvas.id !== canvasId;
    if (canvasChanged) {
      flushPendingMutations();
      setCanvasDocument(null);
    } else if (
      pendingMutationsRef.current.size > 0 ||
      inFlightMutationsRef.current.size > 0 ||
      dirtyPostItObjectIdsRef.current.size > 0
    ) {
      return () => undefined;
    }
    setDocumentError("");
    if (!storeLoaded) return () => undefined;
    void mutationQueueRef.current
      .catch(() => undefined)
      .then(() => loadCanvasDocument(canvasId))
      .then((document) => {
        if (cancelled) return;
        documentRef.current = document;
        setCanvasDocument(document);
      })
      .catch((error) => {
        if (cancelled) return;
        setDocumentError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, [canvasId, canvasRevision, flushPendingMutations, storeLoaded]);

  // The tldraw store listener lives in tldraw-canvas-store-sync.ts (issue #9
  // item 6(b) step 5). Every ref below is passed by identity, not by value —
  // the listener and the reconcile effect both write them.
  const handleMount = useMemo(
    () =>
      createCanvasMountHandler({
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
      }),
    [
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
      snapshotRef,
      transientArrowShapeIdsRef,
    ],
  );

  useEffect(() => {
    if (!editor) return;
    const canvasChanged =
      reconciledCanvasIdRef.current !== null && reconciledCanvasIdRef.current !== canvasId;
    const canonicalShapeIds = canvasShapeIds(snapshot);
    for (const shapeId of canonicalShapeIds) pendingLocalShapeIdsRef.current.delete(shapeId);
    managedShapeIdsRef.current = canonicalShapeIds;
    reconcileCanvasSnapshot(
      editor,
      snapshot,
      advanced,
      pendingLocalShapeIdsRef.current,
      transientArrowShapeIdsRef.current,
      deletingArrowShapeIdsRef.current,
      nativeArrowGestureActiveRef.current,
      dirtyPostItObjectIdsRef.current,
    );
    const editedPresentationId = pendingImageEditFocusPresentationIdRef.current;
    if (editedPresentationId) {
      const editedNode = snapshot.nodes.find((candidate) => candidate.id === editedPresentationId);
      if (editedNode) {
        const shapeId = nodeShapeId(editedNode);
        if (editor.getShape(shapeId)) {
          pendingImageEditFocusPresentationIdRef.current = null;
          editor.select(shapeId);
          editor.zoomToSelectionIfOffscreen(64, { inset: 64 });
        }
      }
    }
    reconciledCanvasIdRef.current = canvasId;
    if (canvasChanged) {
      editor.clearHistory();
    }
  }, [advanced, canvasId, deletingArrowShapeIdsRef, editor, snapshot, transientArrowShapeIdsRef]);

  useEffect(() => {
    if (!editor || !selectedShapeId) {
      setSelectedLink(null);
      callbacksRef.current.onNodeDetailClose();
      return;
    }
    const shape = editor.getShape(selectedShapeId);
    if (shape?.type === CANVAS_CARD_TYPE) {
      setSelectedLink(null);
      callbacksRef.current.onNodeOpen((shape as CanvasCardShape).props.nodeId);
      return;
    }
    if (shape?.type === "note" && typeof shape.meta.agentCanvasPresentationId === "string") {
      setSelectedLink(null);
      callbacksRef.current.onNodeOpen(shape.meta.agentCanvasPresentationId);
      return;
    }
    callbacksRef.current.onNodeDetailClose();
    if (shape?.type === "arrow") {
      const link = snapshotRef.current.links.find(
        (candidate) => arrowShapeId(candidate) === shape.id,
      );
      setSelectedLink(link ?? null);
      return;
    }
    setSelectedLink(null);
  }, [editor, selectedShapeId]);

  useEffect(() => {
    if (!selectedShapeId) return;
    const selected = snapshot.links.find(
      (candidate) => arrowShapeId(candidate) === selectedShapeId,
    );
    if (selected) setSelectedLink(selected);
  }, [selectedShapeId, snapshot.links]);

  useEffect(() => {
    if (!editor || !onFileImportCanvasControl) {
      onFileImportCanvasControl?.(null);
      return;
    }
    onFileImportCanvasControl({
      coordinates: createCanvasPageCoordinateAdapter({
        screenToPage: (point) => editor.screenToPage(point),
        viewportScreenBounds: () => {
          const bounds = editor.getViewportScreenBounds();
          return { x: bounds.x, y: bounds.y, width: bounds.w, height: bounds.h };
        },
      }),
      pageToScreen: (point) => {
        const screen = editor.pageToScreen(point);
        return { x: screen.x, y: screen.y };
      },
      focusPresentation: (presentationId) => {
        const node = snapshotRef.current.nodes.find((candidate) => candidate.id === presentationId);
        if (!node) return false;
        const shapeId = nodeShapeId(node);
        if (!editor.getShape(shapeId)) return false;
        editor.select(shapeId);
        editor.zoomToSelection();
        return true;
      },
    });
    return () => onFileImportCanvasControl(null);
  }, [editor, onFileImportCanvasControl]);

  useEffect(
    () => () => {
      for (const removeListener of removeEditorListeners.current) removeListener();
      flushPendingMutations();
    },
    [flushPendingMutations],
  );

  useEffect(() => {
    if (!editor || tool !== "post-it") return;
    const finishPostItPlacement = () => {
      globalThis.setTimeout(() => {
        const selectedShapeIds = editor.getSelectedShapeIds();
        if (selectedShapeIds.length !== 1) return;
        const shape = editor.getShape(selectedShapeIds[0]);
        if (shape?.type !== "note") return;
        editor.select(shape.id);
        if (editor.getEditingShapeId() !== shape.id) {
          startEditingShapeWithRichText(editor, shape.id, { selectAll: true });
        }
        setTool("select");
      }, 0);
    };
    globalThis.addEventListener("pointerup", finishPostItPlacement, {
      capture: true,
      once: true,
    });
    return () => {
      globalThis.removeEventListener("pointerup", finishPostItPlacement, {
        capture: true,
      });
    };
  }, [editor, tool]);

  if (!storeLoaded || !canvasDocument) {
    return (
      <div className="tldraw-canvas-loading" role={documentError ? "alert" : undefined}>
        <span>
          {documentError
            ? `Unable to load the canonical canvas document: ${documentError}`
            : "Loading the canonical canvas document…"}
        </span>
      </div>
    );
  }

  const changeTool = (nextTool: TldrawCanvasTool) => {
    if (nextTool === "arrow-green" || nextTool === "arrow-blue") {
      nativeArrowGestureActiveRef.current = true;
      connectorPortRef.current = nextTool === "arrow-green" ? "green" : "blue";
      editor?.setStyleForNextShapes(DefaultColorStyle, connectorPortRef.current);
      editor?.setCurrentTool("arrow");
    } else {
      nativeArrowGestureActiveRef.current = false;
      if (nextTool === "post-it") {
        editor?.setStyleForNextShapes(DefaultColorStyle, postItColor);
      }
      editor?.setCurrentTool(
        nextTool === "hand" ? "hand" : nextTool === "post-it" ? "note" : "select",
      );
    }
    setTool(nextTool);
  };

  const changePostItColor = (color: TldrawPostItColor) => {
    setPostItColor(color);
    saveLastTldrawPostItColor(color);
    if (!editor) return;
    if (tool === "post-it") editor.setStyleForNextShapes(DefaultColorStyle, color);
    const selectedPostItIds = editor
      .getSelectedShapeIds()
      .filter((shapeId) => editor.getShape(shapeId)?.type === "note");
    if (selectedPostItIds.length > 0) {
      editor.setStyleForSelectedShapes(DefaultColorStyle, color);
    }
  };

  const changeLinkAppearance = (
    appearance: Partial<Pick<TldrawCanvasLinkSnapshot, "style" | "routing">>,
  ) => {
    if (!editor || !selectedLink) return;
    const next = { ...selectedLink, ...appearance };
    const arrowId = arrowShapeId(selectedLink);
    editor.store.mergeRemoteChanges(() => {
      editor.updateShape({
        id: arrowId,
        type: "arrow",
        props: arrowAppearanceProps(next),
      });
    });
    setSelectedLink(next);
    queueCanvasMutation(`edge:${selectedLink.id}`, {
      type: "updateEdgePresentation",
      id: selectedLink.id,
      patch: {
        style: next.style,
        routing: next.routing,
      },
    });
  };

  return (
    <div
      data-testid="tldraw-canvas"
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("application/x-agent-canvas-source-item")) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }
      }}
      onDrop={(event) => {
        const sourceItemId = event.dataTransfer.getData("application/x-agent-canvas-source-item");
        if (!sourceItemId || !editor) return;
        event.preventDefault();
        const point = editor.screenToPage({ x: event.clientX, y: event.clientY });
        void controls.placeSource(sourceItemId, { x: point.x - 150, y: point.y - 66 });
      }}
      style={{
        position: "relative",
        flex: 1,
        minHeight: 0,
        background: appearanceMode === "dark" ? "#111318" : "#eef2f6",
      }}
    >
      <ManagedImageEditorContext.Provider value={setImageEditorTarget}>
        <CanvasPortGestureContext.Provider value={portGestureContext}>
          <Tldraw
            autoFocus
            colorScheme={appearanceMode}
            components={projectionComponents}
            licenseKey={tldrawLicenseKey}
            onMount={handleMount}
            shapeUtils={shapeUtils}
            options={AGENT_CANVAS_TLDRAW_OPTIONS}
            overrides={AGENT_CANVAS_TLDRAW_OVERRIDES}
          />
        </CanvasPortGestureContext.Provider>
      </ManagedImageEditorContext.Provider>
      <TldrawCanvasToolbar
        c={controls}
        editor={editor}
        fileImportControls={fileImportControls}
        onPostItColorChange={changePostItColor}
        onToolChange={changeTool}
        postItColor={postItColor}
        tool={tool}
      />
      {imageEditorTarget ? (
        <ManagedImageEditorSession
          key={`${imageEditorTarget.sourceItemId}:${imageEditorTarget.parentRevisionId}`}
          onClose={() => setImageEditorTarget(null)}
          onCommitted={handleImageEditCommitted}
          target={imageEditorTarget}
        />
      ) : null}
      {selectedLink && (
        <TldrawEdgeInspector
          link={selectedLink}
          onChange={changeLinkAppearance}
          onClose={() => {
            editor?.selectNone();
            setSelectedLink(null);
          }}
          onDelete={() => {
            if (!editor) return;
            editor.deleteShape(arrowShapeId(selectedLink));
            setSelectedLink(null);
          }}
        />
      )}
      {documentError && (
        <div
          role="alert"
          style={{
            position: "absolute",
            right: 14,
            bottom: 14,
            zIndex: 330,
            maxWidth: 440,
            padding: "9px 12px",
            border: "1px solid #f04438",
            borderRadius: 8,
            background: "#fff4f2",
            color: "#912018",
            fontSize: 11,
          }}
        >
          Canvas persistence paused: {documentError}
        </div>
      )}
    </div>
  );
}
