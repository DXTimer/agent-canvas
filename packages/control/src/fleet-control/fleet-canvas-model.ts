/* eslint-disable @typescript-eslint/no-explicit-any */
import { MONO } from "../ui/fonts";
import { externalDataApi } from "../data/client-external-data";
import { buildCanvasRenderModel } from "./canvas-render-model";
import { CANVAS_ADVANCED_STORAGE_KEY } from "./initial-state";
import {
  pickerProviderInstances,
  providerInstanceOptionLabel,
  resolveSelectedProviderInstance,
  uiToolForKind,
} from "./provider-instance-picker";

type FleetCanvasModelOptions = {
  controller: any;
  state: any;
  colors: any;
};

export function buildFleetCanvasModel({ controller, state, colors }: FleetCanvasModelOptions) {
  const activeCanvasId = controller.currentCanvasId();
  const providerInstances = pickerProviderInstances(
    (controller.store.snapshot.providerInstances ?? []).filter(
      (instance: import("@agent-canvas/shared").ProviderInstanceRecord) =>
        instance.hostId === controller.selectedHostId(),
    ),
  );
  const selectedProvider = resolveSelectedProviderInstance({
    instances: providerInstances,
    cTool: state.cTool,
    cProviderInstanceId: state.cProviderInstanceId,
  });
  const placeSource = async (sourceItemId: string, position?: { x: number; y: number }) => {
    const response = await externalDataApi.place(sourceItemId, activeCanvasId, position);
    await controller.store.loadCanvasGraph(activeCanvasId);
    controller.canvasSyncState = null;
    controller.syncCanvasFromStore();
    controller.setState({
      canvasSel: { type: "node", id: response.presentationId },
      detailId: response.presentationId,
      canvasSaveError: "",
      canvasSaveErrorCanvasId: "",
    });
  };

  return buildCanvasRenderModel({
    state,
    nodes: controller.nodes,
    links: controller.links,
    frames: controller.frames,
    nodePositions: controller.nodePos,
    nodeSizes: controller.nodeSize,
    sessions: controller.store.snapshot.sessions,
    canvases: controller.store.snapshot.canvases,
    activeCanvasId,
    storeLoaded: controller.store.loaded,
    colors,
    monoFont: MONO,
    advanced: !!state.canvasAdvanced,
    cardModelCache: controller.canvasCardModelCache,
    toggleAdvanced: () => {
      const next = !state.canvasAdvanced;
      try {
        globalThis.localStorage?.setItem(CANVAS_ADVANCED_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // ignore storage failures — the toggle still works for this session
      }
      controller.setState({ canvasAdvanced: next });
    },
    openDetail: (nodeId) => controller.openDetail(nodeId),
    setAskAiObjective: (objective) => controller.setState({ canvasAskAiObjective: objective }),
    updateNodePrompt: (nodeId, prompt) => controller.updateCanvasNodePrompt(nodeId, prompt),
    updatePresentationMetadata: (nodeId, patch) =>
      controller.updateCanvasPresentationMetadata(nodeId, patch),
    removeLink: (edgePresentationId) => controller.removeCanvasEdge(edgePresentationId),
    startWithContext: (nodeId) => void controller.startCanvasNodeWithContext(nodeId),
    runNode: (nodeId) => void controller.runCanvasNode(nodeId),
    askAi: (nodeId, objective) => void controller.askCanvasAi(nodeId, objective),
    agentProviderOptions: providerInstances.map((instance) => ({
      id: instance.id,
      label: `${instance.label} · ${providerInstanceOptionLabel(instance)}`,
      runtimeAdapter: instance.kind,
    })),
    selectedAgentProviderId: selectedProvider.instanceId,
    selectAgentProvider: (providerInstanceId) => {
      const instance = providerInstances.find((candidate) => candidate.id === providerInstanceId);
      if (instance) {
        controller.setState({
          cProviderInstanceId: instance.id,
          cTool: uiToolForKind(instance.kind),
        });
      }
    },
    runAgentTask: (taskId, providerInstanceId, runtimeAdapter, launchOptions) =>
      void controller.runCanvasAgentTask(taskId, providerInstanceId, runtimeAdapter, launchOptions),
    acceptProposal: (proposalId) => void controller.acceptCanvasProposal(proposalId),
    rejectProposal: (proposalId) => void controller.rejectCanvasProposal(proposalId),
    addToWorkspace: (workspaceFrameId, nodeId) =>
      void controller.addCanvasWorkspaceMember(workspaceFrameId, nodeId),
    openForkDialog: (sessionId) => controller.openForkDialog(sessionId),
    placedSourceItemIds: controller.nodes
      .map((node: { metadata?: Record<string, unknown> }) => node.metadata?.sourceItemId)
      .filter((id: unknown): id is string => typeof id === "string"),
    placeSource,
    manageSources: () => controller.setState({ view: "sources" }),
    addWorkspace: (position) => controller.createCanvasWorkspace(position),
    addImage: (position) => void controller.createCanvasImage(position),
    switchCanvas: (canvasId) => controller.switchCanvas(canvasId),
    createCanvas: () => controller.createCanvas(),
    reloadCanvas: () => void controller.reloadCanvas(),
    closeDetail: () => controller.setState({ detailId: null }),
  });
}
