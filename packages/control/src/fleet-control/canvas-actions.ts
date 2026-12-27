import type {
  CanvasDocument,
  CanvasDocumentMutation,
  RunCanvasAgentTaskRequest,
  RuntimeAdapter,
  SessionRecord,
} from "@agent-canvas/shared";
import * as api from "../data/client";
import type { Project, State } from "./types";
import { composedCanvasState } from "./session-compose-helpers";

type StateUpdate = Partial<State> | ((state: State) => Partial<State>);
type SetControlState = (update: StateUpdate) => void;

function actionError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export async function composeCanvasNodeAction({
  nodeId,
  storeLoaded,
  canvasId,
  projects,
  setState,
}: {
  nodeId: string;
  storeLoaded: boolean;
  canvasId: string;
  projects: Project[];
  setState: SetControlState;
}) {
  if (!storeLoaded) return;
  setState({ canvasComposeLoading: true, canvasComposeError: "" });
  try {
    const composed = await api.composeCanvasContext(canvasId, { sourceNodeId: nodeId });
    setState(composedCanvasState(composed, projects));
  } catch (error) {
    setState({ canvasComposeError: `compose failed: ${actionError(error)}` });
  } finally {
    setState({ canvasComposeLoading: false });
  }
}

export async function runCanvasNodeAction({
  nodeId,
  storeLoaded,
  canvasId,
  setState,
  applySession,
  reloadStore,
}: {
  nodeId: string;
  storeLoaded: boolean;
  canvasId: string;
  setState: SetControlState;
  applySession: (session: SessionRecord) => void;
  reloadStore: () => Promise<unknown>;
}) {
  if (!storeLoaded) return;
  setState({ canvasRunLoadingId: nodeId, canvasRunError: "" });
  try {
    const response = await api.runCanvasNode(canvasId, nodeId);
    if (response.session) applySession(response.session);
    await reloadStore();
    setState({
      canvasSel: { type: "node", id: nodeId },
      detailId: nodeId,
      canvasRunError: "",
    });
  } catch (error) {
    setState({ canvasRunError: `run failed: ${actionError(error)}` });
  } finally {
    setState((state) => ({
      canvasRunLoadingId: state.canvasRunLoadingId === nodeId ? "" : state.canvasRunLoadingId,
    }));
  }
}

export async function askCanvasAiAction({
  nodeId,
  objective,
  storeLoaded,
  canvasId,
  setState,
  reloadStore,
}: {
  nodeId: string;
  objective: string;
  storeLoaded: boolean;
  canvasId: string;
  setState: SetControlState;
  reloadStore: () => Promise<unknown>;
}) {
  if (!storeLoaded) return;
  const trimmed = objective.trim();
  if (!trimmed) return;
  setState({
    canvasAskAiNodeId: nodeId,
    canvasAskAiLoading: true,
    canvasAskAiError: "",
    canvasProposalBusyId: "",
  });
  try {
    const response = await api.askCanvasAi(canvasId, { sourceNodeId: nodeId, objective: trimmed });
    await reloadStore();
    const detailId = response.agentNodeId ?? nodeId;
    setState({
      canvasAskAiNodeId: detailId,
      canvasAskAiReview: response,
      canvasAskAiError: "",
      detailId,
      canvasSel: { type: "node", id: detailId },
    });
  } catch (error) {
    setState({ canvasAskAiError: `ask ai failed: ${actionError(error)}` });
  } finally {
    setState({ canvasAskAiLoading: false });
  }
}

export async function runCanvasAgentTaskAction({
  taskId,
  storeLoaded,
  canvasId,
  providerInstanceId,
  runtimeAdapter,
  launchOptions,
  setState,
}: {
  taskId: string;
  storeLoaded: boolean;
  canvasId: string;
  providerInstanceId: string;
  runtimeAdapter: RuntimeAdapter;
  launchOptions?: RunCanvasAgentTaskRequest["launchOptions"];
  setState: SetControlState;
}) {
  if (!storeLoaded) return;
  setState({ canvasAskAiNodeId: taskId, canvasAskAiLoading: true, canvasAskAiError: "" });
  try {
    const response = await api.runCanvasAgentTask(taskId, {
      canvasId,
      providerInstanceId,
      runtimeAdapter,
      launchOptions,
    });
    setState({ canvasAskAiNodeId: taskId, canvasAskAiReview: response, canvasAskAiError: "" });
  } catch (error) {
    let review;
    try {
      review = await api.getCanvasAgentTaskReview(taskId);
    } catch {
      review = undefined;
    }
    setState({
      canvasAskAiError: `run agent failed: ${actionError(error)}`,
      ...(review ? { canvasAskAiReview: review } : {}),
    });
  } finally {
    setState({ canvasAskAiLoading: false });
  }
}

export async function loadCanvasAgentTaskReviewAction({
  taskId,
  setState,
}: {
  taskId: string;
  setState: SetControlState;
}) {
  setState({ canvasAskAiNodeId: taskId, canvasAskAiLoading: true, canvasAskAiError: "" });
  try {
    const response = await api.getCanvasAgentTaskReview(taskId);
    setState({ canvasAskAiNodeId: taskId, canvasAskAiReview: response });
  } catch (error) {
    setState({ canvasAskAiError: `review failed: ${actionError(error)}` });
  } finally {
    setState({ canvasAskAiLoading: false });
  }
}

export async function acceptCanvasProposalAction({
  proposalId,
  storeLoaded,
  setState,
  reloadStore,
}: {
  proposalId: string;
  storeLoaded: boolean;
  setState: SetControlState;
  reloadStore: () => Promise<unknown>;
}) {
  if (!storeLoaded) return;
  setState({ canvasProposalBusyId: proposalId, canvasAskAiError: "" });
  try {
    const proposal = await api.acceptCanvasProposal(proposalId);
    setState((state) => ({
      canvasAskAiReview: state.canvasAskAiReview
        ? {
            ...state.canvasAskAiReview,
            proposals: state.canvasAskAiReview.proposals.map((candidate) =>
              candidate.id === proposal.id ? proposal : candidate,
            ),
          }
        : state.canvasAskAiReview,
    }));
    await reloadStore();
  } catch (error) {
    setState({ canvasAskAiError: `accept failed: ${actionError(error)}` });
  } finally {
    setState((state) => ({
      canvasProposalBusyId:
        state.canvasProposalBusyId === proposalId ? "" : state.canvasProposalBusyId,
    }));
  }
}

export async function rejectCanvasProposalAction({
  proposalId,
  storeLoaded,
  setState,
}: {
  proposalId: string;
  storeLoaded: boolean;
  setState: SetControlState;
}) {
  if (!storeLoaded) return;
  setState({ canvasProposalBusyId: proposalId, canvasAskAiError: "" });
  try {
    const proposal = await api.rejectCanvasProposal(proposalId);
    setState((state) => ({
      canvasAskAiReview: state.canvasAskAiReview
        ? {
            ...state.canvasAskAiReview,
            proposals: state.canvasAskAiReview.proposals.map((candidate) =>
              candidate.id === proposal.id ? proposal : candidate,
            ),
          }
        : state.canvasAskAiReview,
    }));
  } catch (error) {
    setState({ canvasAskAiError: `reject failed: ${actionError(error)}` });
  } finally {
    setState((state) => ({
      canvasProposalBusyId:
        state.canvasProposalBusyId === proposalId ? "" : state.canvasProposalBusyId,
    }));
  }
}

export async function createCanvasWorkspaceAction({
  storeLoaded,
  canvasId,
  title,
  objective,
  x,
  y,
  width,
  height,
  setState,
  reloadStore,
}: {
  storeLoaded: boolean;
  canvasId: string;
  title: string;
  objective: string;
  x: number;
  y: number;
  width: number;
  height: number;
  setState: SetControlState;
  reloadStore: () => Promise<unknown>;
}) {
  if (!storeLoaded) return;
  try {
    await api.createCanvasWorkspace(canvasId, { title, objective, x, y, width, height });
    await reloadStore();
    setState({ canvasAskAiError: "" });
  } catch (error) {
    setState({ canvasAskAiError: `workspace failed: ${actionError(error)}` });
  }
}

export async function addCanvasWorkspaceMemberAction({
  storeLoaded,
  canvasId,
  workspaceFrameId,
  nodeId,
  setState,
  reloadStore,
}: {
  storeLoaded: boolean;
  canvasId: string;
  workspaceFrameId: string;
  nodeId: string;
  setState: SetControlState;
  reloadStore: () => Promise<unknown>;
}) {
  if (!storeLoaded) return;
  try {
    await api.addCanvasWorkspaceMember(canvasId, { workspaceFrameId, nodeId });
    await reloadStore();
    setState({ canvasAskAiError: "" });
  } catch (error) {
    setState({ canvasAskAiError: `membership failed: ${actionError(error)}` });
  }
}

export async function createCanvasAction({
  storeLoaded,
  nextIndex,
  setState,
  reloadStore,
  switchCanvas,
}: {
  storeLoaded: boolean;
  nextIndex: number;
  setState: SetControlState;
  reloadStore: () => Promise<unknown>;
  switchCanvas: (canvasId: string) => void;
}) {
  if (!storeLoaded) return;
  const canvas = await api.createCanvas(`Canvas ${nextIndex}`);
  await reloadStore();
  switchCanvas(canvas.id);
  setState({ view: "canvas" });
}

export async function updateCanvasNodePromptAction(
  canvasId: string,
  presentationId: string,
  prompt: string,
) {
  return mutateLatestCanvasDocument(canvasId, (document) => {
    const presentation = document.presentations.find(
      (candidate) => candidate.id === presentationId,
    );
    const object = presentation?.objectId
      ? document.objects.find((candidate) => candidate.id === presentation.objectId)
      : undefined;
    if (!object) throw new Error(`Unknown canvas object for presentation: ${presentationId}`);
    const title =
      object.kind === "image"
        ? prompt.trim()
          ? "Image prompt"
          : "Untitled image prompt"
        : object.kind === "agent_task"
          ? "Agent task"
          : object.title;
    return [
      {
        type: "updateObject",
        id: object.id,
        patch: {
          title,
          content: {
            ...object.content,
            title,
            sub: prompt,
          },
        },
      },
    ];
  });
}

export async function updateCanvasPresentationMetadataAction(
  canvasId: string,
  presentationId: string,
  patch: Record<string, unknown>,
) {
  return mutateLatestCanvasDocument(canvasId, (document) => {
    const presentation = document.presentations.find(
      (candidate) => candidate.id === presentationId,
    );
    if (!presentation) throw new Error(`Unknown canvas presentation: ${presentationId}`);
    return [
      {
        type: "updatePresentation",
        id: presentationId,
        patch: { metadata: { ...presentation.metadata, ...patch } },
      },
    ];
  });
}

export async function deleteCanvasEdgeAction(canvasId: string, edgePresentationId: string) {
  return mutateLatestCanvasDocument(canvasId, (document) => {
    if (!document.edgePresentations.some((edge) => edge.id === edgePresentationId)) {
      return [];
    }
    return [{ type: "deleteEdgePresentation", id: edgePresentationId }];
  });
}

export async function createCanvasImageAction(
  canvasId: string,
  position: { x: number; y: number },
) {
  const objectId = globalThis.crypto.randomUUID();
  const presentationId = globalThis.crypto.randomUUID();
  const prompt = "A serene mountain landscape at sunset with dramatic clouds";
  const result = await mutateLatestCanvasDocument(canvasId, () => [
    {
      type: "createObject",
      object: {
        id: objectId,
        kind: "image",
        title: "Image prompt",
        content: {
          type: "image",
          kind: "image",
          title: "Image prompt",
          sub: prompt,
          glyph: "◆",
          glyphColor: "#e08aa7",
          tool: "image-gen",
          port: "blue",
        },
        metadata: {
          imageModel: "bytedance-seed/seedream-4.5",
          resolution: "2K",
          aspectRatio: "1:1",
          n: 1,
        },
        status: "active",
      },
    },
    {
      type: "createPresentation",
      presentation: {
        id: presentationId,
        canvasId,
        objectId,
        kind: "card",
        shapeType: "agent-canvas-card",
        x: position.x,
        y: position.y,
        width: 300,
        height: 200,
        rotation: 0,
        status: "visible",
      },
    },
  ]);
  return { ...result, presentationId };
}

async function mutateLatestCanvasDocument(
  canvasId: string,
  buildMutations: (document: CanvasDocument) => CanvasDocumentMutation[],
) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const document = await api.loadCanvasDocument(canvasId);
    const mutations = buildMutations(document);
    if (mutations.length === 0) return { document };
    try {
      return await api.mutateCanvasDocument({
        canvasId,
        expectedRevision: document.revision,
        idempotencyKey: globalThis.crypto.randomUUID(),
        mutations,
      });
    } catch (error) {
      lastError = error;
      if (
        attempt === 0 &&
        error instanceof Error &&
        error.message.includes("Canvas document revision conflict")
      ) {
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}
