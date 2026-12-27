import type {
  CanvasRecord,
  RunCanvasAgentTaskRequest,
  RuntimeAdapter,
  SessionRecord,
} from "@agent-canvas/shared";
import { buildCanvasCardModels, type CanvasCardModelCache } from "./canvas-card-model";
import { canvasDetailState } from "./canvas-detail-state";
import type { CanvasNode, Frame, Link, State } from "./types";

type CanvasChangeEvent = { target: { value: string } };

type CanvasRenderModelOptions = {
  state: State;
  nodes: CanvasNode[];
  links: Link[];
  frames: Frame[];
  nodePositions: Record<string, { x: number; y: number }>;
  nodeSizes: Record<string, number>;
  sessions: SessionRecord[];
  canvases: CanvasRecord[];
  activeCanvasId: string;
  storeLoaded: boolean;
  colors: Record<string, string>;
  monoFont: string;
  advanced: boolean;
  /**
   * Optional memo slot owned by the caller (one per `FleetControl` instance).
   * Without it the card models are rebuilt — and get a fresh array identity —
   * on every render, which busts the snapshot memo in TldrawCanvasView.tsx.
   */
  cardModelCache?: CanvasCardModelCache;
  toggleAdvanced: () => void;
  openDetail: (nodeId: string) => void;
  setAskAiObjective: (objective: string) => void;
  updateNodePrompt: (nodeId: string, prompt: string) => void;
  updatePresentationMetadata: (nodeId: string, patch: Record<string, unknown>) => void;
  removeLink: (edgePresentationId: string) => void;
  startWithContext: (nodeId: string) => void;
  runNode: (nodeId: string) => void;
  askAi: (nodeId: string, objective: string) => void;
  agentProviderOptions: { id: string; label: string; runtimeAdapter: RuntimeAdapter }[];
  selectedAgentProviderId: string;
  selectAgentProvider: (providerInstanceId: string) => void;
  runAgentTask: (
    taskId: string,
    providerInstanceId: string,
    runtimeAdapter: RuntimeAdapter,
    launchOptions?: RunCanvasAgentTaskRequest["launchOptions"],
  ) => void;
  acceptProposal: (proposalId: string) => void;
  rejectProposal: (proposalId: string) => void;
  addToWorkspace: (workspaceFrameId: string, nodeId: string) => void;
  openForkDialog: (sessionId: string) => void;
  placedSourceItemIds: string[];
  placeSource: (sourceItemId: string, position?: { x: number; y: number }) => Promise<void>;
  manageSources: () => void;
  addWorkspace: (position?: { x: number; y: number }) => void;
  addImage: (position?: { x: number; y: number }) => void;
  switchCanvas: (canvasId: string) => void;
  createCanvas: () => void;
  reloadCanvas: () => void;
  closeDetail: () => void;
};

export function uniqueCanvasOptions(canvases: Pick<CanvasRecord, "id" | "title">[]) {
  return [
    ...new Map(
      canvases.map((canvas) => [
        canvas.id,
        {
          id: canvas.id,
          title: canvas.title || canvas.id,
        },
      ]),
    ).values(),
  ];
}

/**
 * Renderer-neutral semantic state consumed by the tldraw canvas and detail
 * panel. No pointer, camera, selection, geometry, or history controller lives
 * here; those responsibilities belong to tldraw.
 */
export function buildCanvasRenderModel({
  state,
  nodes,
  links,
  frames,
  nodePositions,
  nodeSizes,
  sessions,
  canvases,
  activeCanvasId,
  storeLoaded,
  colors,
  monoFont,
  advanced,
  cardModelCache,
  toggleAdvanced,
  openDetail,
  setAskAiObjective,
  updateNodePrompt,
  updatePresentationMetadata,
  removeLink,
  startWithContext,
  runNode,
  askAi,
  agentProviderOptions,
  selectedAgentProviderId,
  selectAgentProvider,
  runAgentTask,
  acceptProposal,
  rejectProposal,
  addToWorkspace,
  openForkDialog,
  placedSourceItemIds,
  placeSource,
  manageSources,
  addWorkspace,
  addImage,
  switchCanvas,
  createCanvas,
  reloadCanvas,
  closeDetail,
}: CanvasRenderModelOptions) {
  const detailNode = state.detailId ? nodes.find((node) => node.id === state.detailId) : null;
  const detail = canvasDetailState({
    node: detailNode,
    nodes,
    links,
    frames,
    nodePosition: detailNode ? nodePositions[detailNode.id] : undefined,
    sessions,
    colors,
    monoFont,
    storeLoaded,
    composeLoading: state.canvasComposeLoading,
    composeError: state.canvasComposeError,
    askAiNodeId: state.canvasAskAiNodeId,
    askAiLoading: state.canvasAskAiLoading,
    askAiError: state.canvasAskAiError,
    askAiObjective: state.canvasAskAiObjective,
    askAiReview: state.canvasAskAiReview,
    proposalBusyId: state.canvasProposalBusyId,
    runLoadingId: state.canvasRunLoadingId,
    runError: state.canvasRunError,
    removeLink,
    startWithContext,
    runNode,
    askAi,
    setAskAiObjective,
    updateNodePrompt,
    updatePresentationMetadata,
    agentProviderOptions,
    selectedAgentProviderId,
    selectAgentProvider,
    runAgentTask,
    acceptProposal,
    rejectProposal,
    addToWorkspace,
    openForkDialog,
  });
  const canvasOptions =
    canvases.length > 0
      ? canvases
      : [
          {
            id: activeCanvasId,
            title: "Local canvas",
            createdAt: "",
            updatedAt: "",
          },
        ];

  return {
    nodes: buildCanvasCardModels(
      {
        nodes,
        links,
        nodePositions,
        nodeSizes,
        colors,
        advanced,
      },
      cardModelCache,
    ),
    frameRecords: frames,
    placedSourceItemIds,
    placeSource,
    manageSources,
    addWorkspace,
    addImage,
    canvasId: activeCanvasId,
    canvasRevision: canvases.find((canvas) => canvas.id === activeCanvasId)?.revision ?? 0,
    canvasOptions: uniqueCanvasOptions(canvasOptions),
    onCanvasChange: (event: CanvasChangeEvent) => switchCanvas(event.target.value),
    createCanvas,
    saveError: state.canvasSaveErrorCanvasId === activeCanvasId ? state.canvasSaveError : "",
    reloadAfterSaveError: reloadCanvas,
    advanced,
    toggleAdvanced,
    storeLoaded,
    openDetail,
    detailOpen: detail.open,
    detail,
    closeDetail,
  };
}
