import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  AskCanvasAiRequest,
  AskCanvasAiResponse,
  AddCanvasWorkspaceMemberRequest,
  AddCanvasWorkspaceMemberResponse,
  CanvasFrameRecord,
  CanvasDocument,
  CanvasContextPackageRecord,
  CanvasLinkRecord,
  CanvasNodeRecord,
  CanvasProposalRecord,
  CanvasRecord,
  ComposeCanvasContextRequest,
  ComposeCanvasContextResponse,
  CreateCanvasWorkspaceRequest,
  CreateCanvasWorkspaceResponse,
  RunCanvasNodeRequest,
  RunCanvasNodeResponse,
  MutateCanvasDocumentRequest,
  MutateCanvasDocumentResponse,
  RunCanvasAgentTaskRequest,
  RunCanvasAgentTaskResponse,
} from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import { CANVAS_ROUTES } from "@agent-canvas/shared/api-routes";
import { httpError, readRouteJson, sendJson } from "../http";

type CanvasHttpRouteActions = {
  listCanvases: () => CanvasRecord[];
  createCanvas: (title?: string) => CanvasRecord;
  composeCanvasContext: (
    canvasId: string,
    request: ComposeCanvasContextRequest,
  ) => ComposeCanvasContextResponse;
  runCanvasNode: (
    canvasId: string,
    nodeId: string,
    request: RunCanvasNodeRequest,
  ) => Promise<RunCanvasNodeResponse>;
  listCanvasNodes: () => CanvasNodeRecord[];
  listCanvasLinks: (canvasId: string) => CanvasLinkRecord[];
  listCanvasFrames: (canvasId: string) => CanvasFrameRecord[];
  loadCanvasDocument: (canvasId: string) => CanvasDocument;
  applyCanvasDocumentMutations: (
    canvasId: string,
    request: MutateCanvasDocumentRequest,
  ) => MutateCanvasDocumentResponse;
  askCanvasAi: (canvasId: string, request: AskCanvasAiRequest) => AskCanvasAiResponse;
  getCanvasContextPackage: (contextPackageId: string) => CanvasContextPackageRecord;
  getCanvasAgentTaskReview: (taskId: string) => AskCanvasAiResponse;
  runCanvasAgentTask: (
    taskId: string,
    request: RunCanvasAgentTaskRequest,
  ) => Promise<RunCanvasAgentTaskResponse>;
  createCanvasWorkspace: (
    canvasId: string,
    request: CreateCanvasWorkspaceRequest,
  ) => CreateCanvasWorkspaceResponse;
  addCanvasWorkspaceMember: (
    canvasId: string,
    request: AddCanvasWorkspaceMemberRequest,
  ) => AddCanvasWorkspaceMemberResponse;
  acceptCanvasProposal: (proposalId: string) => CanvasProposalRecord;
  rejectCanvasProposal: (proposalId: string) => CanvasProposalRecord;
};

export async function handleCanvasHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: CanvasHttpRouteActions;
}) {
  const method = request.method ?? "";

  if (matchApiRoute(CANVAS_ROUTES.listCanvases, method, url.pathname)) {
    sendJson(response, actions.listCanvases());
    return true;
  }

  if (matchApiRoute(CANVAS_ROUTES.createCanvas, method, url.pathname)) {
    const body = await readRouteJson(CANVAS_ROUTES.createCanvas, request);
    sendJson(response, actions.createCanvas(body.title), 201);
    return true;
  }

  const canvasComposeParams = matchApiRoute(
    CANVAS_ROUTES.composeCanvasContext,
    method,
    url.pathname,
  );
  if (canvasComposeParams) {
    const body = await readRouteJson(CANVAS_ROUTES.composeCanvasContext, request);
    sendJson(response, actions.composeCanvasContext(canvasComposeParams.canvasId, body));
    return true;
  }

  const canvasNodeRunParams = matchApiRoute(CANVAS_ROUTES.runCanvasNode, method, url.pathname);
  if (canvasNodeRunParams) {
    const body = await readRouteJson(CANVAS_ROUTES.runCanvasNode, request).catch(
      (): RunCanvasNodeRequest => ({}),
    );
    sendJson(
      response,
      await actions.runCanvasNode(canvasNodeRunParams.canvasId, canvasNodeRunParams.nodeId, body),
      201,
    );
    return true;
  }

  const canvasAskAiParams = matchApiRoute(CANVAS_ROUTES.askCanvasAi, method, url.pathname);
  if (canvasAskAiParams) {
    const body = await readRouteJson(CANVAS_ROUTES.askCanvasAi, request);
    sendJson(response, actions.askCanvasAi(canvasAskAiParams.canvasId, body), 201);
    return true;
  }

  const canvasAgentTaskRunParams = matchApiRoute(
    CANVAS_ROUTES.runCanvasAgentTask,
    method,
    url.pathname,
  );
  if (canvasAgentTaskRunParams) {
    const body = await readRouteJson(CANVAS_ROUTES.runCanvasAgentTask, request);
    sendJson(
      response,
      await actions.runCanvasAgentTask(canvasAgentTaskRunParams.taskId, body),
      201,
    );
    return true;
  }

  const contextPackageParams = matchApiRoute(
    CANVAS_ROUTES.getCanvasContextPackage,
    method,
    url.pathname,
  );
  if (contextPackageParams) {
    sendJson(
      response,
      actions.getCanvasContextPackage(decodeURIComponent(contextPackageParams.contextPackageId)),
    );
    return true;
  }

  const canvasAgentTaskParams = matchApiRoute(
    CANVAS_ROUTES.getCanvasAgentTaskReview,
    method,
    url.pathname,
  );
  if (canvasAgentTaskParams) {
    sendJson(response, actions.getCanvasAgentTaskReview(canvasAgentTaskParams.taskId));
    return true;
  }

  const canvasWorkspaceParams = matchApiRoute(
    CANVAS_ROUTES.createCanvasWorkspace,
    method,
    url.pathname,
  );
  if (canvasWorkspaceParams) {
    const body = await readRouteJson(CANVAS_ROUTES.createCanvasWorkspace, request);
    sendJson(response, actions.createCanvasWorkspace(canvasWorkspaceParams.canvasId, body), 201);
    return true;
  }

  const canvasWorkspaceMemberParams = matchApiRoute(
    CANVAS_ROUTES.addCanvasWorkspaceMember,
    method,
    url.pathname,
  );
  if (canvasWorkspaceMemberParams) {
    const body = await readRouteJson(CANVAS_ROUTES.addCanvasWorkspaceMember, request);
    sendJson(
      response,
      actions.addCanvasWorkspaceMember(canvasWorkspaceMemberParams.canvasId, body),
      201,
    );
    return true;
  }

  const proposalAcceptParams = matchApiRoute(
    CANVAS_ROUTES.acceptCanvasProposal,
    method,
    url.pathname,
  );
  if (proposalAcceptParams) {
    sendJson(response, actions.acceptCanvasProposal(proposalAcceptParams.proposalId));
    return true;
  }

  const proposalRejectParams = matchApiRoute(
    CANVAS_ROUTES.rejectCanvasProposal,
    method,
    url.pathname,
  );
  if (proposalRejectParams) {
    sendJson(response, actions.rejectCanvasProposal(proposalRejectParams.proposalId));
    return true;
  }

  const canvasGraphParams = matchApiRoute(CANVAS_ROUTES.canvasGraph, method, url.pathname);
  if (canvasGraphParams) {
    const id = canvasGraphParams.canvasId;
    const canvas = actions.listCanvases().find((candidate) => candidate.id === id);
    if (!canvas) throw httpError(404, `Unknown canvas: ${id}`);
    sendJson(response, {
      canvasId: id,
      revision: canvas.revision ?? 0,
      nodes: actions.listCanvasNodes().filter((node) => node.canvasId === id),
      links: actions.listCanvasLinks(id),
      frames: actions.listCanvasFrames(id),
    });
    return true;
  }

  const canvasDocumentParams = matchApiRoute(
    CANVAS_ROUTES.loadCanvasDocument,
    method,
    url.pathname,
  );
  if (canvasDocumentParams) {
    sendJson(response, actions.loadCanvasDocument(canvasDocumentParams.canvasId));
    return true;
  }

  const canvasMutationsParams = matchApiRoute(
    CANVAS_ROUTES.applyCanvasDocumentMutations,
    method,
    url.pathname,
  );
  if (canvasMutationsParams) {
    const body = await readRouteJson(CANVAS_ROUTES.applyCanvasDocumentMutations, request);
    sendJson(response, actions.applyCanvasDocumentMutations(canvasMutationsParams.canvasId, body));
    return true;
  }

  return false;
}
