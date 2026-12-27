import { useEffect, useMemo, useRef, useState } from "react";
import { Maximize2, Plus, Trash2 } from "lucide-react";
import {
  createShapeId,
  toRichText,
  Tldraw,
  type Editor,
  type TLArrowShape,
  type TLShape,
} from "tldraw";
import "tldraw/tldraw.css";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { Icon } from "@astryxdesign/core/Icon";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useTheme } from "@astryxdesign/core/theme";
import {
  WorkflowGraphNodeShapeUtil,
  WORKFLOW_NODE_TYPE,
  WORKFLOW_NODE_WIDTH as NODE_WIDTH,
  WORKFLOW_NODE_HEIGHT as NODE_HEIGHT,
  workflowGraphKindLabel,
} from "./WorkflowGraphNodeShape";
import { workflowGraphEdgeBends } from "./workflow-graph-routing";

export type WorkflowGraphNode = {
  id: string;
  title: string;
  kind: string;
  summary?: string;
  setupState?: "ready" | "blocked";
  position: { x: number; y: number };
};

export type WorkflowGraphEdge = {
  id: string;
  sourceId: string;
  targetId: string;
  label?: string;
  /** Bindings use typed ports in the inspector; dependencies have no port identity. */
  kind?: "dependency" | "binding";
};

export type WorkflowGraphSelection = { kind: "node"; id: string } | { kind: "edge"; id: string };

/**
 * This is deliberately a UI-only mutation seam. An adapter must translate these
 * callbacks to the versioned draft mutation API; no callback is persistence.
 */
export type WorkflowGraphCallbacks = {
  onAddNode: (node: Omit<WorkflowGraphNode, "id">) => void;
  onRemoveNode: (nodeId: string) => void;
  onConnect: (edge: Omit<WorkflowGraphEdge, "id">) => void;
  onDisconnect: (edgeId: string) => void;
  onReconnect: (
    edgeId: string,
    endpoints: Pick<WorkflowGraphEdge, "sourceId" | "targetId">,
  ) => void;
  onMoveNode: (nodeId: string, position: WorkflowGraphNode["position"]) => void;
  onSelect: (selection: WorkflowGraphSelection | undefined) => void;
};

export type WorkflowGraphEditorProps = {
  nodes: readonly WorkflowGraphNode[];
  edges: readonly WorkflowGraphEdge[];
  selection?: WorkflowGraphSelection;
  callbacks: WorkflowGraphCallbacks;
};

const SHAPE_UTILS = [WorkflowGraphNodeShapeUtil];

function fitGraph(editor: Editor) {
  // tldraw throttles resize observation; Fit should use the current panel size immediately.
  editor.updateViewportScreenBounds(editor.getContainer());
  const bounds = editor.getCurrentPageBounds();
  if (bounds) editor.zoomToBounds(bounds, { targetZoom: 1 });
}

function nodeShapeId(nodeId: string) {
  return createShapeId(`workflow-node-${nodeId}`);
}

function edgeShapeId(edgeId: string) {
  return createShapeId(`workflow-edge-${edgeId}`);
}

function workflowMeta(shape: TLShape) {
  const entity = shape.meta.workflowGraphEntity;
  const id = shape.meta.workflowGraphId;
  return typeof entity === "string" && typeof id === "string" ? { entity, id } : undefined;
}

function graphSelection(editor: Editor): WorkflowGraphSelection | undefined {
  const selectedShapeId = editor.getSelectedShapeIds()[0];
  if (!selectedShapeId) return undefined;
  const shape = editor.getShape(selectedShapeId);
  const meta = shape ? workflowMeta(shape) : undefined;
  if (!meta || (meta.entity !== "node" && meta.entity !== "edge")) return undefined;
  return { kind: meta.entity, id: meta.id };
}

export function sameWorkflowGraphSelection(
  left: WorkflowGraphSelection | undefined,
  right: WorkflowGraphSelection | undefined,
) {
  return left?.kind === right?.kind && left?.id === right?.id;
}

export function shouldClearRemovedWorkflowGraphSelection(
  selection: WorkflowGraphSelection | undefined,
  existedBeforeReconciliation: boolean,
  existsAfterReconciliation: boolean,
) {
  return Boolean(selection && existedBeforeReconciliation && !existsAfterReconciliation);
}

function arrowEndpoints(
  editor: Editor,
  shape: TLArrowShape,
): Pick<WorkflowGraphEdge, "sourceId" | "targetId"> | undefined {
  const bindings = editor.getBindingsFromShape(shape.id, "arrow");
  const source = bindings.find((binding) => binding.props.terminal === "start");
  const target = bindings.find((binding) => binding.props.terminal === "end");
  const sourceShape = source && editor.getShape(source.toId);
  const targetShape = target && editor.getShape(target.toId);
  const sourceMeta = sourceShape && workflowMeta(sourceShape);
  const targetMeta = targetShape && workflowMeta(targetShape);
  if (sourceMeta?.entity !== "node" || targetMeta?.entity !== "node") return undefined;
  return { sourceId: sourceMeta.id, targetId: targetMeta.id };
}

function hasEndpoints(
  endpoints: Pick<WorkflowGraphEdge, "sourceId" | "targetId"> | undefined,
  edge: WorkflowGraphEdge,
) {
  return endpoints?.sourceId === edge.sourceId && endpoints.targetId === edge.targetId;
}

/**
 * A controlled tldraw projection. tldraw owns pointer interaction only; the
 * supplied graph is the source of truth and every semantic edit escapes through
 * a callback. The small wrapper styles are an unavoidable tldraw viewport
 * boundary; all product UI around it uses Astryx layout primitives.
 */
export function WorkflowGraphEditor({
  nodes,
  edges,
  selection,
  callbacks,
}: WorkflowGraphEditorProps) {
  const { mode: appearanceMode } = useTheme();
  const [editor, setEditor] = useState<Editor>();
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const initialFitDoneRef = useRef(false);
  const reconcilingRef = useRef(false);
  const observedSelectionRef = useRef<WorkflowGraphSelection | undefined>(undefined);
  const reconciledRemovalsRef = useRef(new Set<string>());
  const removeListenerRef = useRef<(() => void) | undefined>(undefined);

  const nodesById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const edgeBends = useMemo(() => workflowGraphEdgeBends(nodes, edges), [nodes, edges]);
  const selectedNode = selection?.kind === "node" ? nodesById.get(selection.id) : undefined;
  const selectedEdge =
    selection?.kind === "edge" ? edges.find((edge) => edge.id === selection.id) : undefined;

  useEffect(() => {
    if (!editor) return;
    reconcilingRef.current = true;
    const selectedShapeId =
      selection?.kind === "node"
        ? nodeShapeId(selection.id)
        : selection?.kind === "edge"
          ? edgeShapeId(selection.id)
          : undefined;
    const selectedShapeExisted = Boolean(selectedShapeId && editor.getShape(selectedShapeId));
    editor.store.mergeRemoteChanges(() => {
      editor.run(
        () => {
          const managed = editor
            .getCurrentPageShapes()
            .filter(
              (shape) =>
                workflowMeta(shape)?.entity === "node" || workflowMeta(shape)?.entity === "edge",
            );
          const desired = new Set([
            ...nodes.map((node) => nodeShapeId(node.id)),
            ...edges.map((edge) => edgeShapeId(edge.id)),
          ]);
          const removed = managed.filter((shape) => !desired.has(shape.id));
          for (const shape of removed) {
            const meta = workflowMeta(shape);
            if (meta?.entity === "node" || meta?.entity === "edge") {
              reconciledRemovalsRef.current.add(`${meta.entity}:${meta.id}`);
            }
          }
          editor.deleteShapes(removed.map((shape) => shape.id));

          for (const node of nodes) {
            const id = nodeShapeId(node.id);
            const shape = editor.getShape(id);
            const update = {
              id,
              type: WORKFLOW_NODE_TYPE as typeof WORKFLOW_NODE_TYPE,
              x: node.position.x,
              y: node.position.y,
              props: {
                w: NODE_WIDTH,
                h: NODE_HEIGHT,
                title: node.title,
                kind: node.kind,
                setupState: node.setupState ?? "",
              },
              meta: { workflowGraphEntity: "node", workflowGraphId: node.id },
            };
            if (shape) editor.updateShape(update);
            else editor.createShape(update);
          }

          for (const edge of edges) {
            const source = nodesById.get(edge.sourceId);
            const target = nodesById.get(edge.targetId);
            if (!source || !target) continue;
            const id = edgeShapeId(edge.id);
            const update = {
              id,
              type: "arrow" as const,
              x: source.position.x + NODE_WIDTH / 2,
              y: source.position.y + NODE_HEIGHT / 2,
              props: {
                color: edge.kind === "binding" ? ("blue" as const) : ("grey" as const),
                dash: edge.kind === "binding" ? ("solid" as const) : ("dashed" as const),
                size: "s" as const,
                fill: "none" as const,
                arrowheadStart: "none" as const,
                arrowheadEnd: "arrow" as const,
                bend: edgeBends.get(edge.id) ?? 0,
                start: { x: 0, y: 0 },
                end: {
                  x: target.position.x - source.position.x,
                  y: target.position.y - source.position.y,
                },
                // Full port names live in the selection details, never over another connector.
                richText: toRichText(""),
              },
              meta: { workflowGraphEntity: "edge", workflowGraphId: edge.id },
            };
            if (editor.getShape(id)) editor.updateShape(update);
            else editor.createShape(update);

            // Bind both arrow terminals to managed node shapes. This makes
            // pointer endpoint drags observable as a semantic reconnect while
            // keeping the controlled graph authoritative after every save.
            const arrow = editor.getShape(id) as TLArrowShape | undefined;
            if (!arrow) continue;
            const endpoints = arrowEndpoints(editor, arrow);
            if (hasEndpoints(endpoints, edge)) continue;
            editor.deleteBindings(editor.getBindingsFromShape(id, "arrow"));
            editor.createBindings([
              {
                type: "arrow",
                fromId: id,
                toId: nodeShapeId(edge.sourceId),
                props: { terminal: "start", normalizedAnchor: { x: 0.5, y: 0.5 } },
              },
              {
                type: "arrow",
                fromId: id,
                toId: nodeShapeId(edge.targetId),
                props: { terminal: "end", normalizedAnchor: { x: 0.5, y: 0.5 } },
              },
            ]);
          }
        },
        { history: "ignore" },
      );
    });
    if (selection?.kind === "node") {
      const shapeId = nodeShapeId(selection.id);
      if (editor.getShape(shapeId)) editor.select(shapeId);
    } else if (selection?.kind === "edge") {
      const shapeId = edgeShapeId(selection.id);
      if (editor.getShape(shapeId)) editor.select(shapeId);
    } else {
      editor.selectNone();
    }
    if (!initialFitDoneRef.current && nodes.length > 0) {
      initialFitDoneRef.current = true;
      fitGraph(editor);
    }
    // Store notifications may be delivered after mergeRemoteChanges returns.
    // Remember the actual projected selection so those document-only changes
    // cannot overwrite a controlled selection intent with `undefined` while a
    // newly persisted node is still arriving from the mutation response.
    observedSelectionRef.current = graphSelection(editor);
    reconcilingRef.current = false;
    if (
      shouldClearRemovedWorkflowGraphSelection(
        selection,
        selectedShapeExisted,
        Boolean(selectedShapeId && editor.getShape(selectedShapeId)),
      )
    ) {
      callbacksRef.current.onSelect(undefined);
    }
  }, [editor, edges, nodes, nodesById, edgeBends, selection]);

  useEffect(
    () => () => {
      removeListenerRef.current?.();
    },
    [],
  );

  const onMount = (mountedEditor: Editor) => {
    removeListenerRef.current?.();
    setEditor(mountedEditor);
    observedSelectionRef.current = graphSelection(mountedEditor);
    removeListenerRef.current = mountedEditor.store.listen((entry) => {
      if (reconcilingRef.current) return;
      for (const shape of Object.values(entry.changes.removed)) {
        if (shape.typeName !== "shape") continue;
        const meta = workflowMeta(shape);
        if (meta?.entity !== "node" && meta?.entity !== "edge") continue;
        const key = `${meta.entity}:${meta.id}`;
        if (reconciledRemovalsRef.current.delete(key)) continue;
        if (meta.entity === "node") callbacksRef.current.onRemoveNode(meta.id);
        if (meta.entity === "edge") callbacksRef.current.onDisconnect(meta.id);
      }
      for (const [, shape] of Object.values(entry.changes.updated)) {
        if (shape.typeName !== "shape") continue;
        const meta = workflowMeta(shape);
        if (meta?.entity === "node") {
          const controlled = nodesRef.current.find((node) => node.id === meta.id);
          if (
            !controlled ||
            Math.abs(controlled.position.x - shape.x) > 0.1 ||
            Math.abs(controlled.position.y - shape.y) > 0.1
          ) {
            callbacksRef.current.onMoveNode(meta.id, { x: shape.x, y: shape.y });
          }
        }
        if (meta?.entity === "edge" && shape.type === "arrow") {
          const controlled = edgesRef.current.find((edge) => edge.id === meta.id);
          const endpoints = arrowEndpoints(mountedEditor, shape);
          if (controlled && endpoints && !hasEndpoints(endpoints, controlled)) {
            callbacksRef.current.onReconnect(meta.id, endpoints);
          }
        }
      }
      const nextSelection = graphSelection(mountedEditor);
      if (sameWorkflowGraphSelection(observedSelectionRef.current, nextSelection)) return;
      observedSelectionRef.current = nextSelection;
      callbacksRef.current.onSelect(nextSelection);
    });
  };

  const addNode = (kind: WorkflowGraphNode["kind"]) => {
    const lastNode = nodes[nodes.length - 1];
    callbacks.onAddNode({
      title: kind === "agent" ? "New agent step" : "New decision step",
      kind,
      summary:
        kind === "agent"
          ? "Configure the delegated outcome in the inspector"
          : "Configure the question and outcomes in the inspector",
      position: lastNode
        ? { x: lastNode.position.x + NODE_WIDTH + 80, y: lastNode.position.y }
        : { x: 120, y: 120 },
    });
  };

  const removeSelection = () => {
    if (selection?.kind === "node") callbacks.onRemoveNode(selection.id);
    if (selection?.kind === "edge") callbacks.onDisconnect(selection.id);
  };

  return (
    <VStack height="100%" gap={0}>
      <HStack aria-label="Workflow graph controls" gap={1} padding={2} vAlign="center" wrap="wrap">
        <Button
          label="Add decision"
          size="sm"
          variant="secondary"
          icon={<Icon icon={Plus} size="sm" />}
          onClick={() => addNode("decision")}
        />
        <Button
          label="Add agent"
          size="sm"
          variant="secondary"
          icon={<Icon icon={Plus} size="sm" />}
          onClick={() => addNode("agent")}
        />
        <Button
          label={selection?.kind === "edge" ? "Remove connection" : "Remove step"}
          size="sm"
          variant="ghost"
          icon={<Icon icon={Trash2} size="sm" />}
          isDisabled={!selection}
          onClick={removeSelection}
        />
        <StackItem size="fill" />
        <Button
          label="Fit graph"
          size="sm"
          variant="ghost"
          icon={<Icon icon={Maximize2} size="sm" />}
          onClick={() => editor && fitGraph(editor)}
        />
      </HStack>
      <Divider />
      <StackItem size="fill">
        <section className="workflow-graph-canvas-astryx" aria-label="Workflow graph editor">
          <Tldraw colorScheme={appearanceMode} shapeUtils={SHAPE_UTILS} hideUi onMount={onMount} />
        </section>
      </StackItem>
      <Divider />
      <VStack
        aria-label="Workflow graph details"
        gap={1}
        padding={2}
        height="calc(var(--spacing-10) * 2)"
      >
        <Text type="label" maxLines={1}>
          {selectedNode
            ? selectedNode.title
            : selectedEdge
              ? `${nodesById.get(selectedEdge.sourceId)?.title ?? selectedEdge.sourceId} → ${nodesById.get(selectedEdge.targetId)?.title ?? selectedEdge.targetId}`
              : `${nodes.length} steps · ${edges.length} connections`}
        </Text>
        <Text type="supporting" color="secondary" maxLines={2}>
          {selectedNode
            ? `${workflowGraphKindLabel(selectedNode.kind)}${selectedNode.summary ? ` · ${selectedNode.summary}` : ""}`
            : selectedEdge
              ? `${selectedEdge.kind === "binding" ? "Data binding" : "Dependency"} · ${selectedEdge.label ?? "depends on"}`
              : "Select a step or connection for details. Solid lines carry data; dashed lines show dependencies. Drag steps to rearrange."}
        </Text>
      </VStack>
    </VStack>
  );
}
