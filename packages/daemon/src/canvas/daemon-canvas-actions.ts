import type {
  FilesystemContextRecord,
  HostRecord,
  NormalizedEventRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
  SessionRecord,
  SessionReviewResponse,
  StartSessionRequest,
  StartSessionResponse,
} from "@agent-canvas/shared";
import { createCanvasRuntimeActions } from "./runtime-actions";

type CanvasActionDatabaseStatement = {
  get<T = Record<string, never>>(...params: unknown[]): T;
  all<T = Record<string, never>>(...params: unknown[]): T[];
  run(...params: unknown[]): unknown;
};

type CanvasActionDatabase = {
  prepare(sql: string): CanvasActionDatabaseStatement;
};

type ProjectSet = {
  projects: ProjectRecord[];
  deployments: ProjectDeploymentRecord[];
};

type CreateDaemonCanvasActionsOptions = {
  db: CanvasActionDatabase;
  canvasId: string;
  now: () => string;
  emitCanvasDelta: (canvasId: string) => void;
  listSessions: () => SessionRecord[];
  getSession: (sessionId: string) => SessionRecord | undefined;
  listEvents: (sessionId?: string) => NormalizedEventRecord[];
  listContexts: () => FilesystemContextRecord[];
  refreshProjects: (contexts: FilesystemContextRecord[]) => ProjectSet;
  listHosts: () => HostRecord[];
  localSessionReview: (sessionId: string) => SessionReviewResponse;
  assertLocalWritable: (action: string) => void;
  createSession: (request: StartSessionRequest) => Promise<StartSessionResponse>;
  contextPackageRetrievalBaseUrl?: string;
};

export function createDaemonCanvasActions(options: CreateDaemonCanvasActionsOptions) {
  const canvasRuntimeActions = createCanvasRuntimeActions(options);

  return {
    listCanvasNodes: canvasRuntimeActions.listCanvasNodes,
    listCanvases: canvasRuntimeActions.listCanvases,
    listCanvasLinks: canvasRuntimeActions.listCanvasLinks,
    listCanvasFrames: canvasRuntimeActions.listCanvasFrames,
    createCanvas: canvasRuntimeActions.createCanvas,
    loadCanvasDocument: canvasRuntimeActions.loadCanvasDocument,
    applyCanvasDocumentMutations: canvasRuntimeActions.applyCanvasDocumentMutations,
    askCanvasAi: canvasRuntimeActions.askCanvasAi,
    getCanvasContextPackage: canvasRuntimeActions.getCanvasContextPackage,
    getCanvasAgentTaskReview: canvasRuntimeActions.getCanvasAgentTaskReview,
    runCanvasAgentTask: canvasRuntimeActions.runCanvasAgentTask,
    createCanvasWorkspace: canvasRuntimeActions.createCanvasWorkspace,
    addCanvasWorkspaceMember: canvasRuntimeActions.addCanvasWorkspaceMember,
    acceptCanvasProposal: canvasRuntimeActions.acceptCanvasProposal,
    rejectCanvasProposal: canvasRuntimeActions.rejectCanvasProposal,
    composeCanvasContext: canvasRuntimeActions.composeCanvasContext,
    finalizeCanvasNodeRuns: canvasRuntimeActions.finalizeCanvasNodeRuns,
    handleCanvasRuntimeEvent: canvasRuntimeActions.handleCanvasRuntimeEvent,
    runCanvasNode: canvasRuntimeActions.runCanvasNode,
  };
}
