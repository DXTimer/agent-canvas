import type { RunCanvasAgentTaskRequest, RuntimeAdapter } from "@agent-canvas/shared";
import type { FleetStore } from "../data/store";
import type {
  CanvasNode,
  Frame,
  Link,
  Project,
  Session,
  SetFleetState,
  State,
  Status,
} from "./types";
import {
  acceptCanvasProposalAction,
  addCanvasWorkspaceMemberAction,
  askCanvasAiAction,
  composeCanvasNodeAction,
  createCanvasImageAction,
  createCanvasAction,
  createCanvasWorkspaceAction,
  deleteCanvasEdgeAction,
  loadCanvasAgentTaskReviewAction,
  rejectCanvasProposalAction,
  runCanvasAgentTaskAction,
  runCanvasNodeAction,
  updateCanvasNodePromptAction,
  updateCanvasPresentationMetadataAction,
} from "./canvas-actions";
import { syncedCanvasModelFromSnapshot, type CanvasSyncState } from "./canvas-store-sync";

type FleetCanvasController = {
  state: Pick<State, "selectedCanvasId" | "canvasPromptSaving">;
  setState: SetFleetState;
  store: Pick<FleetStore, "loaded" | "snapshot" | "applyDelta" | "load" | "loadCanvasGraph">;
  statusMeta: Record<Status, { glyph: string; color: string }>;
  canvasSyncState: CanvasSyncState | null;
  canvasPromptSaveTimers: Map<string, number>;
  nodes: CanvasNode[];
  nodePos: Record<string, { x: number; y: number }>;
  nodeSize: Record<string, number>;
  links: Link[];
  frames: Frame[];
  currentCanvasId(): string;
  currentSessions(): Session[];
  currentProjects(): Project[];
  syncCanvasFromStore(): void;
  switchCanvas(canvasId: string): Promise<void>;
};

export function syncCanvasFromStore(controller: FleetCanvasController) {
  const canvasId = controller.currentCanvasId();
  if (!controller.store.loaded || controller.state.canvasPromptSaving) {
    return;
  }
  const model = syncedCanvasModelFromSnapshot({
    canvasId,
    snapshot: controller.store.snapshot,
    sessions: controller.currentSessions(),
    statusMeta: controller.statusMeta,
    currentSyncState: controller.canvasSyncState,
  });
  if (!model) return;
  controller.canvasSyncState = model.syncState;
  controller.nodes = model.nodes;
  controller.nodePos = model.nodePos;
  controller.nodeSize = model.nodeSize;
  controller.links = model.links;
  controller.frames = model.frames;
}

export async function startCanvasNodeWithContext(
  controller: FleetCanvasController,
  nodeId: string,
) {
  return composeCanvasNodeAction({
    nodeId,
    storeLoaded: controller.store.loaded,
    canvasId: controller.currentCanvasId(),
    projects: controller.currentProjects(),
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
  });
}

export async function runCanvasNode(controller: FleetCanvasController, nodeId: string) {
  return runCanvasNodeAction({
    nodeId,
    storeLoaded: controller.store.loaded,
    canvasId: controller.currentCanvasId(),
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applySession: (session) => controller.store.applyDelta({ kind: "session_status", session }),
    reloadStore: () => controller.store.load(),
  });
}

export async function askCanvasAi(
  controller: FleetCanvasController,
  nodeId: string,
  objective: string,
) {
  return askCanvasAiAction({
    nodeId,
    objective,
    storeLoaded: controller.store.loaded,
    canvasId: controller.currentCanvasId(),
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    reloadStore: () => controller.store.load(),
  });
}

export async function runCanvasAgentTask(
  controller: FleetCanvasController,
  taskId: string,
  providerInstanceId: string,
  runtimeAdapter: RuntimeAdapter,
  launchOptions?: RunCanvasAgentTaskRequest["launchOptions"],
) {
  return runCanvasAgentTaskAction({
    taskId,
    storeLoaded: controller.store.loaded,
    canvasId: controller.currentCanvasId(),
    providerInstanceId,
    runtimeAdapter,
    launchOptions,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
  });
}

export async function loadCanvasAgentTaskReview(controller: FleetCanvasController, taskId: string) {
  return loadCanvasAgentTaskReviewAction({
    taskId,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
  });
}

export async function acceptCanvasProposal(controller: FleetCanvasController, proposalId: string) {
  return acceptCanvasProposalAction({
    proposalId,
    storeLoaded: controller.store.loaded,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    reloadStore: () => controller.store.load(),
  });
}

export async function rejectCanvasProposal(controller: FleetCanvasController, proposalId: string) {
  return rejectCanvasProposalAction({
    proposalId,
    storeLoaded: controller.store.loaded,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
  });
}

export async function createCanvasWorkspace(
  controller: FleetCanvasController,
  position?: { x: number; y: number },
) {
  const title = `Workspace ${controller.frames.length + 1}`;
  return createCanvasWorkspaceAction({
    storeLoaded: controller.store.loaded,
    canvasId: controller.currentCanvasId(),
    title,
    objective: title,
    x: position?.x ?? 160,
    y: position?.y ?? 140,
    width: 420,
    height: 300,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    reloadStore: () => controller.store.load(),
  });
}

export async function addCanvasWorkspaceMember(
  controller: FleetCanvasController,
  workspaceFrameId: string,
  nodeId: string,
) {
  return addCanvasWorkspaceMemberAction({
    storeLoaded: controller.store.loaded,
    canvasId: controller.currentCanvasId(),
    workspaceFrameId,
    nodeId,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    reloadStore: () => controller.store.load(),
  });
}

export function currentCanvasId(controller: {
  state: Pick<State, "selectedCanvasId">;
  store: { loaded: boolean; snapshot: { canvases: Array<{ id: string }> } };
}) {
  // The initial empty snapshot cannot invalidate a restored workspace selection.
  if (!controller.store.loaded && controller.state.selectedCanvasId) {
    return controller.state.selectedCanvasId;
  }
  const canvases = controller.store.snapshot.canvases;
  if (canvases.some((canvas) => canvas.id === controller.state.selectedCanvasId)) {
    return controller.state.selectedCanvasId;
  }
  return canvases[0]?.id ?? "local-phase-1";
}

// Narrower than `FleetCanvasController`: only the members `switchCanvas` itself
// reads, so the bare-object test fixtures in canvas-controller-actions.test.ts
// (which stub just these) keep typechecking without a cast.
type SwitchCanvasController = {
  state: Pick<State, "selectedCanvasId">;
  setState: SetFleetState;
  store: Pick<FleetStore, "loadCanvasGraph">;
  canvasSyncState: CanvasSyncState | null;
  syncCanvasFromStore(): void;
};

export async function switchCanvas(controller: SwitchCanvasController, canvasId: string) {
  await new Promise<void>((resolve) =>
    controller.setState(
      {
        selectedCanvasId: canvasId,
        canvasSel: null,
        detailId: null,
        canvasAskAiNodeId: "",
        canvasAskAiReview: null,
        canvasAskAiError: "",
      },
      resolve,
    ),
  );

  controller.canvasSyncState = null;
  controller.syncCanvasFromStore();
  controller.setState((state: State) => ({ tick: state.tick + 1 }));

  try {
    await controller.store.loadCanvasGraph(canvasId);
  } catch {
    return;
  }
  if (controller.state.selectedCanvasId !== canvasId) return;
  controller.canvasSyncState = null;
  controller.syncCanvasFromStore();
  controller.setState((state: State) => ({ tick: state.tick + 1 }));
}

export async function createCanvas(controller: FleetCanvasController) {
  return createCanvasAction({
    storeLoaded: controller.store.loaded,
    nextIndex: controller.store.snapshot.canvases.length + 1,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    reloadStore: () => controller.store.load(),
    switchCanvas: (canvasId) => controller.switchCanvas(canvasId),
  });
}

export async function updateCanvasNodePrompt(
  controller: FleetCanvasController,
  nodeId: string,
  prompt: string,
) {
  const canvasId = controller.currentCanvasId();
  const node = controller.nodes.find((candidate: { id: string }) => candidate.id === nodeId);
  if (!node) return;
  node.sub = prompt;
  if (node.type === "image") {
    node.title = prompt.trim() ? "Image prompt" : "Untitled image prompt";
  } else if (node.type === "agent_task") {
    node.title = "Agent task";
  }
  controller.setState((state: State) => ({ tick: state.tick + 1 }));
  const priorTimer = controller.canvasPromptSaveTimers.get(nodeId);
  if (priorTimer !== undefined) globalThis.clearTimeout(priorTimer);
  const timer = globalThis.setTimeout(async () => {
    controller.canvasPromptSaveTimers.delete(nodeId);
    controller.setState({ canvasPromptSaving: true });
    try {
      await updateCanvasNodePromptAction(canvasId, nodeId, prompt);
      await controller.store.loadCanvasGraph(canvasId);
      controller.canvasSyncState = null;
      controller.syncCanvasFromStore();
      controller.setState({
        canvasPromptSaving: false,
        canvasSaveError: "",
        canvasSaveErrorCanvasId: "",
      });
    } catch (error) {
      controller.setState({
        canvasPromptSaving: false,
        canvasSaveErrorCanvasId: canvasId,
        canvasSaveError: errorMessage(error),
      });
    }
  }, 500);
  // `globalThis.setTimeout` resolves through the ambient Node types (returns
  // `NodeJS.Timeout`) rather than the DOM overload the field is declared with
  // (`Map<string, number>`, matching every other timer handle in this class) —
  // same runtime handle, so the cast is type-level only.
  controller.canvasPromptSaveTimers.set(nodeId, timer as unknown as number);
}

export async function updateCanvasPresentationMetadata(
  controller: FleetCanvasController,
  presentationId: string,
  patch: Record<string, unknown>,
) {
  const canvasId = controller.currentCanvasId();
  try {
    await updateCanvasPresentationMetadataAction(canvasId, presentationId, patch);
    await controller.store.loadCanvasGraph(canvasId);
    controller.canvasSyncState = null;
    controller.syncCanvasFromStore();
    controller.setState({ canvasSaveError: "", canvasSaveErrorCanvasId: "" });
  } catch (error) {
    controller.setState({
      canvasSaveErrorCanvasId: canvasId,
      canvasSaveError: errorMessage(error),
    });
  }
}

export async function removeCanvasEdge(
  controller: FleetCanvasController,
  edgePresentationId: string,
) {
  const canvasId = controller.currentCanvasId();
  try {
    await deleteCanvasEdgeAction(canvasId, edgePresentationId);
    await controller.store.loadCanvasGraph(canvasId);
    controller.canvasSyncState = null;
    controller.syncCanvasFromStore();
    controller.setState((state: State) => ({
      tick: state.tick + 1,
      canvasSaveError: "",
      canvasSaveErrorCanvasId: "",
    }));
  } catch (error) {
    controller.setState({
      canvasSaveErrorCanvasId: canvasId,
      canvasSaveError: errorMessage(error),
    });
  }
}

export async function createCanvasImage(
  controller: FleetCanvasController,
  position?: { x: number; y: number },
) {
  const canvasId = controller.currentCanvasId();
  try {
    const result = await createCanvasImageAction(canvasId, position ?? { x: 280, y: 260 });
    await controller.store.loadCanvasGraph(canvasId);
    controller.canvasSyncState = null;
    controller.syncCanvasFromStore();
    controller.setState((state: State) => ({
      tick: state.tick + 1,
      canvasSel: { type: "node", id: result.presentationId },
      detailId: result.presentationId,
      canvasSaveError: "",
      canvasSaveErrorCanvasId: "",
    }));
  } catch (error) {
    controller.setState({
      canvasSaveErrorCanvasId: canvasId,
      canvasSaveError: errorMessage(error),
    });
  }
}

export async function reloadCanvas(controller: FleetCanvasController) {
  const canvasId = controller.currentCanvasId();
  await controller.store.loadCanvasGraph(canvasId);
  controller.setState({ canvasSaveError: "", canvasSaveErrorCanvasId: "" });
  controller.canvasSyncState = null;
  controller.syncCanvasFromStore();
  controller.setState((state: State) => ({ tick: state.tick + 1 }));
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
