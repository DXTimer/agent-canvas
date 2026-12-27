/**
 * Route table for the `canvas` subsystem (Issue #9 item 5(a) rollout). Covers
 * every endpoint `daemon/src/canvas/http-routes.ts` handles today — canvas
 * CRUD, node/AI/agent-task runs, workspaces, proposals, and the
 * graph/document/mutation surface the tldraw canvas view reads.
 *
 * `createCanvas`'s request body (`{ title?: string }`) is a daemon-local
 * inline type (declared in `http-routes.ts`, not exported from
 * `@agent-canvas/shared`), so it is reproduced here inline rather than
 * inventing a shared type name.
 *
 * `canvasGraph`'s response is likewise assembled ad hoc by the daemon handler
 * (mirrored as `CanvasGraphResponse` in `control/src/data/client.ts`, a
 * control-local type, not a shared one) — reproduced here inline from shared
 * record types.
 */

import { defineRoute } from "./api-routes";
import type {
  AddCanvasWorkspaceMemberRequest,
  AddCanvasWorkspaceMemberResponse,
  AskCanvasAiRequest,
  AskCanvasAiResponse,
  CanvasContextPackageRecord,
  CanvasDocument,
  CanvasFrameRecord,
  CanvasGraphNodeRecord,
  CanvasLinkRecord,
  CanvasProposalRecord,
  CanvasRecord,
  ComposeCanvasContextRequest,
  ComposeCanvasContextResponse,
  CreateCanvasWorkspaceRequest,
  CreateCanvasWorkspaceResponse,
  MutateCanvasDocumentRequest,
  MutateCanvasDocumentResponse,
  RunCanvasAgentTaskRequest,
  RunCanvasAgentTaskResponse,
  RunCanvasNodeRequest,
  RunCanvasNodeResponse,
} from "./index";

export const CANVAS_ROUTES = {
  listCanvases: defineRoute<void, void, void, CanvasRecord[]>("GET", "/api/canvases"),
  createCanvas: defineRoute<void, void, { title?: string }, CanvasRecord>("POST", "/api/canvases"),
  composeCanvasContext: defineRoute<
    { canvasId: string },
    void,
    ComposeCanvasContextRequest,
    ComposeCanvasContextResponse
  >("POST", "/api/canvases/:canvasId/compose"),
  runCanvasNode: defineRoute<
    { canvasId: string; nodeId: string },
    void,
    RunCanvasNodeRequest,
    RunCanvasNodeResponse
  >("POST", "/api/canvases/:canvasId/nodes/:nodeId/run"),
  askCanvasAi: defineRoute<{ canvasId: string }, void, AskCanvasAiRequest, AskCanvasAiResponse>(
    "POST",
    "/api/canvases/:canvasId/ask-ai",
  ),
  runCanvasAgentTask: defineRoute<
    { taskId: string },
    void,
    RunCanvasAgentTaskRequest,
    RunCanvasAgentTaskResponse
  >("POST", "/api/canvas-agent-tasks/:taskId/run"),
  getCanvasContextPackage: defineRoute<
    { contextPackageId: string },
    void,
    void,
    CanvasContextPackageRecord
  >("GET", "/api/context-packages/:contextPackageId"),
  getCanvasAgentTaskReview: defineRoute<{ taskId: string }, void, void, AskCanvasAiResponse>(
    "GET",
    "/api/canvas-agent-tasks/:taskId",
  ),
  createCanvasWorkspace: defineRoute<
    { canvasId: string },
    void,
    CreateCanvasWorkspaceRequest,
    CreateCanvasWorkspaceResponse
  >("POST", "/api/canvases/:canvasId/workspaces"),
  addCanvasWorkspaceMember: defineRoute<
    { canvasId: string },
    void,
    AddCanvasWorkspaceMemberRequest,
    AddCanvasWorkspaceMemberResponse
  >("POST", "/api/canvases/:canvasId/workspace-members"),
  acceptCanvasProposal: defineRoute<{ proposalId: string }, void, void, CanvasProposalRecord>(
    "POST",
    "/api/canvas-proposals/:proposalId/accept",
  ),
  rejectCanvasProposal: defineRoute<{ proposalId: string }, void, void, CanvasProposalRecord>(
    "POST",
    "/api/canvas-proposals/:proposalId/reject",
  ),
  canvasGraph: defineRoute<
    { canvasId: string },
    void,
    void,
    {
      canvasId: string;
      revision: number;
      nodes: CanvasGraphNodeRecord[];
      links: CanvasLinkRecord[];
      frames: CanvasFrameRecord[];
    }
  >("GET", "/api/canvases/:canvasId/graph"),
  loadCanvasDocument: defineRoute<{ canvasId: string }, void, void, CanvasDocument>(
    "GET",
    "/api/canvases/:canvasId/document",
  ),
  applyCanvasDocumentMutations: defineRoute<
    { canvasId: string },
    void,
    MutateCanvasDocumentRequest,
    MutateCanvasDocumentResponse
  >("POST", "/api/canvases/:canvasId/mutations"),
} as const;
