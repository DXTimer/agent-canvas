import type {
  AddProjectRequest,
  AskCanvasAiRequest,
  AddCanvasWorkspaceMemberRequest,
  BackupScope,
  CanvasFrameRecord,
  CanvasGraphNodeRecord,
  CanvasLinkRecord,
  ComposeCanvasContextRequest,
  CreateCanvasWorkspaceRequest,
  CreateProviderInstanceRequest,
  ExportContentBearingBackupRequest,
  ForkSessionRequest,
  UpdateSessionLibraryOverlayRequest,
  FollowUpRequest,
  ImportBackupRequest,
  RestoreContentBearingBackupRequest,
  RenameSessionRequest,
  ResolveAttentionRequest,
  RespondToApprovalRequest,
  RespondToUserInputRequest,
  RunCanvasAgentTaskRequest,
  RunCanvasNodeRequest,
  MutateCanvasDocumentRequest,
  SetSessionDispositionRequest,
  SessionPageQuery,
  SessionUsageQuery,
  SessionUsagePageQuery,
  SetupDeploymentRequest,
  StartSessionRequest,
  StartSessionRelocationRequest,
  TerminalInputRequest,
  UpdateProviderInstanceRequest,
  UpdateScheduledBackupConfigRequest,
  EnqueueWorkspaceCleanupRequest,
} from "@agent-canvas/shared";
import { API_ROUTES } from "@agent-canvas/shared/api-routes";
import { ATTENTION_ROUTES } from "@agent-canvas/shared/api-routes";
import { BACKUP_ROUTES } from "@agent-canvas/shared/api-routes";
import { CANVAS_ROUTES } from "@agent-canvas/shared/api-routes";
import { PROJECT_ROUTES } from "@agent-canvas/shared/api-routes";
import { SYSTEM_ROUTES } from "@agent-canvas/shared/api-routes";

import { routeRequest } from "./client-request";
export * from "./client-hosts";
export * from "./client-library";
export * from "./client-secrets";
export * from "./client-claude-profiles";

export type CanvasGraphResponse = {
  canvasId: string;
  revision: number;
  nodes: CanvasGraphNodeRecord[];
  links: CanvasLinkRecord[];
  frames: CanvasFrameRecord[];
};

export function loadSnapshot() {
  return routeRequest(SYSTEM_ROUTES.snapshot, { init: { cache: "no-store" }, sessionRead: true });
}

export function loadSessions() {
  return routeRequest(API_ROUTES.sessions.listSessions, { init: { cache: "no-store" }, sessionRead: true });
}

export function loadBootstrap(scope: "local" | "fleet" = "fleet", refresh = false) {
  return routeRequest(SYSTEM_ROUTES.bootstrap, {
    sessionRead: true,
    query: { scope, refresh: refresh ? "wait" : undefined },
    init: { cache: "no-store" },
  });
}

export function loadSessionPage(query: SessionPageQuery & { scope?: "local" | "fleet" } = {}) {
  return routeRequest(API_ROUTES.sessions.listSessionPage, {
    sessionRead: true,
    query: {
      scope: query.scope,
      cursor: query.cursor,
      limit: query.limit,
      hostId: query.hostId,
      status: query.status,
      sessionIds: query.sessionIds === undefined ? undefined : JSON.stringify(query.sessionIds),
    },
  });
}

export function searchSessions(query: string, hostId?: string, limit = 50) {
  return routeRequest(API_ROUTES.sessions.searchSessions, {
    sessionRead: true,
    query: { q: query, limit, hostId },
    init: { cache: "no-store" },
  });
}

export function exportPortableBackup(scope: BackupScope = "local") {
  return routeRequest(BACKUP_ROUTES.exportBackup, { body: { scope } });
}

export function importPortableBackup(request: ImportBackupRequest) {
  return routeRequest(BACKUP_ROUTES.importBackup, { body: request });
}

export function exportContentBearingBackup(request: ExportContentBearingBackupRequest) {
  return routeRequest(BACKUP_ROUTES.exportContentBackup, { body: request });
}

export function restoreContentBearingBackup(request: RestoreContentBearingBackupRequest) {
  return routeRequest(BACKUP_ROUTES.restoreContentBackup, { body: request });
}

export function loadScheduledBackupState() {
  return routeRequest(BACKUP_ROUTES.scheduledBackupState, {});
}

export function updateScheduledBackupConfig(request: UpdateScheduledBackupConfigRequest) {
  return routeRequest(BACKUP_ROUTES.updateScheduledBackupConfig, { body: request });
}

export function runScheduledBackup() {
  return routeRequest(BACKUP_ROUTES.runScheduledBackup, {});
}

export function retryScheduledBackup(backupId: string) {
  return routeRequest(BACKUP_ROUTES.retryScheduledBackup, { params: { backupId } });
}

export function validateScheduledBackup(backupId: string) {
  return routeRequest(BACKUP_ROUTES.validateScheduledBackup, { params: { backupId } });
}

export function restoreScheduledBackup(backupId: string) {
  return routeRequest(BACKUP_ROUTES.restoreScheduledBackup, { params: { backupId } });
}

// The enabled provider instances (profile catalog). The snapshot already carries
// this list on initial load; this endpoint refetches it standalone.
export function loadProviderInstances(hostId?: string) {
  if (hostId) return routeRequest(API_ROUTES.sessions.listHostProviderInstances, { params: { hostId } });
  return routeRequest(API_ROUTES.sessions.listProviderInstances, { query: { hostId } });
}

// EVERY provider instance (enabled + disabled) — the settings management panel
// needs disabled ones too so a profile can be re-enabled.
export function loadAllProviderInstances(hostId?: string) {
  if (hostId) return routeRequest(API_ROUTES.sessions.listHostProviderInstances, { params: { hostId }, query: { scope: "all" } });
  return routeRequest(API_ROUTES.sessions.listProviderInstances, { query: { scope: "all", hostId } });
}

// Create a custom provider instance (profile). The daemon validates the id slug,
// kind, and transport; a bad request rejects with a 4xx (jsonRequest throws).
export function createProviderInstance(request: CreateProviderInstanceRequest) {
  if (request.hostId) return routeRequest(API_ROUTES.sessions.createHostProviderInstance, { params: { hostId: request.hostId }, body: request });
  return routeRequest(API_ROUTES.sessions.createProviderInstance, { body: request, query: { hostId: request.hostId } });
}

export function updateProviderInstance(id: string, request: UpdateProviderInstanceRequest, hostId?: string) {
  if (hostId) return routeRequest(API_ROUTES.sessions.updateHostProviderInstance, { params: { hostId, providerInstanceId: id }, body: request });
  return routeRequest(API_ROUTES.sessions.updateProviderInstance, {
    params: { providerInstanceId: id },
    body: request,
    query: { hostId },
  });
}

export function deleteProviderInstance(id: string, hostId?: string) {
  if (hostId) return routeRequest(API_ROUTES.sessions.deleteHostProviderInstance, { params: { hostId, providerInstanceId: id } });
  return routeRequest(API_ROUTES.sessions.deleteProviderInstance, {
    params: { providerInstanceId: id },
    query: { hostId },
  });
}


export function startSession(request: StartSessionRequest) {
  return routeRequest(API_ROUTES.sessions.createSession, { body: request });
}

export function enqueueSessionLaunch(idempotencyKey: string, request: StartSessionRequest) {
  return routeRequest(API_ROUTES.sessions.enqueueSessionLaunch, {
    body: { idempotencyKey, request },
  });
}

export function cancelSessionLaunch(operationId: string) {
  return routeRequest(API_ROUTES.sessions.cancelSessionLaunch, { params: { operationId } });
}

export function retrySessionLaunch(operationId: string) {
  return routeRequest(API_ROUTES.sessions.retrySessionLaunch, { params: { operationId } });
}

export function listSessionRelocations() {
  return routeRequest(API_ROUTES.sessions.listSessionRelocations, {
    init: { cache: "no-store" },
  });
}

export function inspectSessionRelocation(operationId: string) {
  return routeRequest(API_ROUTES.sessions.getSessionRelocation, {
    params: { operationId },
    init: { cache: "no-store" },
  });
}

export function startSessionRelocation(request: StartSessionRelocationRequest) {
  return routeRequest(API_ROUTES.sessions.startSessionRelocation, { body: request });
}

export function retrySessionRelocation(operationId: string) {
  return routeRequest(API_ROUTES.sessions.retrySessionRelocation, { params: { operationId } });
}

export function followUp(sessionId: string, request: FollowUpRequest) {
  return routeRequest(API_ROUTES.sessions.followUp, { params: { sessionId }, body: request });
}

export function renameSession(sessionId: string, request: RenameSessionRequest) {
  return routeRequest(API_ROUTES.sessions.renameSession, { params: { sessionId }, body: request });
}

export function setSessionDisposition(sessionId: string, request: SetSessionDispositionRequest) {
  return routeRequest(API_ROUTES.sessions.setSessionDisposition, {
    params: { sessionId },
    body: request,
  });
}

export function stopSession(sessionId: string) {
  return routeRequest(API_ROUTES.sessions.stopSession, { params: { sessionId } });
}

export function resumeSession(sessionId: string) {
  return routeRequest(API_ROUTES.sessions.resumeSession, { params: { sessionId } });
}

export function reprovisionSessionWorkspace(sessionId: string) {
  return routeRequest(API_ROUTES.sessions.reprovisionSessionWorkspace, { params: { sessionId } });
}

export function forkSession(sessionId: string, request: ForkSessionRequest) {
  return routeRequest(API_ROUTES.sessions.forkSession, { params: { sessionId }, body: request });
}

export function updateSessionLibraryOverlay(
  sessionId: string,
  request: UpdateSessionLibraryOverlayRequest,
) {
  return routeRequest(API_ROUTES.sessions.updateSessionLibraryOverlay, {
    params: { sessionId },
    body: request,
  });
}

export function terminalInput(sessionId: string, request: TerminalInputRequest) {
  return routeRequest(API_ROUTES.sessions.terminalInput, {
    params: { sessionId },
    body: request,
  });
}

// Structured provider-level approval response (Phase-4 seam). Answers an
// `approval_request` RuntimeEvent through ProviderService.respondToApproval — the
// provider path, distinct from the raw terminalInput keystroke path above.
export function respondToApproval(sessionId: string, request: RespondToApprovalRequest) {
  return routeRequest(API_ROUTES.sessions.respondToApproval, {
    params: { sessionId },
    body: request,
  });
}

export function loadProviderRequests(sessionId: string, signal?: AbortSignal) {
  return routeRequest(API_ROUTES.sessions.listProviderRequests, {
    params: { sessionId },
    init: { signal, cache: "no-store" },
  });
}

// Structured provider-level user-input response, answering a `user_input_request`
// RuntimeEvent through ProviderService.respondToUserInput.
export function respondToUserInput(sessionId: string, request: RespondToUserInputRequest) {
  return routeRequest(API_ROUTES.sessions.respondToUserInput, {
    params: { sessionId },
    body: request,
  });
}

export function deleteSession(sessionId: string) {
  return routeRequest(API_ROUTES.sessions.deleteSession, { params: { sessionId } });
}

export function cleanupWorkspaceContext(contextId: string) {
  return routeRequest(SYSTEM_ROUTES.cleanupContext, { params: { contextId } });
}

export function enqueueWorkspaceCleanup(
  contextId: string,
  idempotencyKey: string,
  options: Omit<EnqueueWorkspaceCleanupRequest, "contextId" | "idempotencyKey"> = {},
) {
  return routeRequest(SYSTEM_ROUTES.enqueueWorkspaceCleanup, {
    body: { contextId, idempotencyKey, ...options },
  });
}

export function cancelWorkspaceCleanup(operationId: string) {
  return routeRequest(SYSTEM_ROUTES.cancelWorkspaceCleanup, { params: { operationId } });
}

export function retryWorkspaceCleanup(operationId: string) {
  return routeRequest(SYSTEM_ROUTES.retryWorkspaceCleanup, { params: { operationId } });
}

export async function terminalLog(sessionId: string) {
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/terminal-log`);
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return response.text();
}

export function sessionReview(sessionId: string) {
  return routeRequest(API_ROUTES.sessions.sessionReview, { params: { sessionId } });
}

export function sessionPullRequests(sessionId: string, refresh = false) {
  return routeRequest(API_ROUTES.sessions.sessionPullRequests, {
    params: { sessionId },
    query: refresh ? { refresh: true } : undefined,
  });
}

// Structured per-file unified diff for the session's worktree/context, computed
// by the daemon against a resolved base ref. Lazily fetched by the right-panel
// Diff surface (on first show + on the changed-file set changing); a non-git
// context returns `{ notGit: true, files: [], ... }` rather than erroring.
export function getSessionDiff(sessionId: string) {
  return routeRequest(API_ROUTES.sessions.sessionDiff, { params: { sessionId } });
}

// Preview environments. All three are derived reads on the daemon side — the
// GET routes probe liveness but never persist, so calling them is free of side
// effects. See docs/specs/preview-environment-spec.md.
export function getContextPreview(contextId: string) {
  return routeRequest(API_ROUTES.preview.getContextPreview, { params: { contextId } });
}

export function listPreviewEnvironments() {
  return routeRequest(API_ROUTES.preview.listPreviews);
}

export function destroyPreviewEnvironment(penvId: string) {
  return routeRequest(API_ROUTES.preview.destroyPreview, { params: { penvId } });
}

// Replay the bounded, durable per-session RuntimeEvent stream. A sequence cursor
// requests only missed events after reconnect; omitting it returns the retained
// window for first open.
export function getRuntimeEvents(sessionId: string, afterSequence?: number) {
  return routeRequest(API_ROUTES.sessions.runtimeEvents, {
    params: { sessionId },
    query: afterSequence === undefined ? undefined : { afterSequence },
  });
}

export function loadUsage(query: SessionUsageQuery & { scope?: "local" | "fleet" } = {}) {
  return routeRequest(API_ROUTES.usage.listUsage, {
    query: {
      scope: query.scope,
      sessionId: query.sessionId,
      hostId: query.hostId,
      adapter: query.adapter,
      model: query.model,
      status: query.status,
      from: query.from,
      to: query.to,
    },
  });
}

function usageQueryParams(query: SessionUsagePageQuery & { scope?: "local" | "fleet" } = {}) {
  return {
    scope: query.scope,
    sessionId: query.sessionId,
    hostId: query.hostId,
    adapter: query.adapter,
    model: query.model,
    status: query.status,
    from: query.from,
    to: query.to,
    cursor: query.cursor,
    limit: query.limit,
  };
}

export function loadUsagePage(query: SessionUsagePageQuery & { scope?: "local" | "fleet" } = {}) {
  return routeRequest(API_ROUTES.usage.listUsagePage, { query: usageQueryParams(query) });
}

export function loadUsageSummary(query: SessionUsageQuery & { scope?: "local" | "fleet" } = {}) {
  return routeRequest(API_ROUTES.usage.usageSummary, { query: usageQueryParams(query) });
}

export function addProject(request: AddProjectRequest) {
  return routeRequest(PROJECT_ROUTES.addProject, { body: request });
}

export function setupDeployment(projectId: string, request: SetupDeploymentRequest) {
  return routeRequest(PROJECT_ROUTES.setupDeployment, { params: { projectId }, body: request });
}

export function resolveAttention(_request: ResolveAttentionRequest) {
  return routeRequest(ATTENTION_ROUTES.resolveAttention, {
    params: { itemId: _request.itemId },
    body: _request,
  });
}

export function loadCanvasGraph(canvasId: string) {
  return routeRequest(CANVAS_ROUTES.canvasGraph, { params: { canvasId } });
}

export function loadCanvasDocument(canvasId: string) {
  return routeRequest(CANVAS_ROUTES.loadCanvasDocument, {
    params: { canvasId },
    init: { cache: "no-store" },
  });
}

export function mutateCanvasDocument(request: MutateCanvasDocumentRequest) {
  return routeRequest(CANVAS_ROUTES.applyCanvasDocumentMutations, {
    params: { canvasId: request.canvasId },
    body: request,
  });
}

export function composeCanvasContext(canvasId: string, request: ComposeCanvasContextRequest) {
  return routeRequest(CANVAS_ROUTES.composeCanvasContext, { params: { canvasId }, body: request });
}

export function runCanvasNode(
  canvasId: string,
  nodeId: string,
  request: RunCanvasNodeRequest = {},
) {
  return routeRequest(CANVAS_ROUTES.runCanvasNode, {
    params: { canvasId, nodeId },
    body: request,
  });
}

export function askCanvasAi(canvasId: string, request: AskCanvasAiRequest) {
  return routeRequest(CANVAS_ROUTES.askCanvasAi, { params: { canvasId }, body: request });
}

export function runCanvasAgentTask(taskId: string, request: RunCanvasAgentTaskRequest) {
  return routeRequest(CANVAS_ROUTES.runCanvasAgentTask, { params: { taskId }, body: request });
}

export function getCanvasAgentTaskReview(taskId: string) {
  return routeRequest(CANVAS_ROUTES.getCanvasAgentTaskReview, { params: { taskId } });
}

export function createCanvasWorkspace(canvasId: string, request: CreateCanvasWorkspaceRequest) {
  return routeRequest(CANVAS_ROUTES.createCanvasWorkspace, { params: { canvasId }, body: request });
}

export function addCanvasWorkspaceMember(
  canvasId: string,
  request: AddCanvasWorkspaceMemberRequest,
) {
  return routeRequest(CANVAS_ROUTES.addCanvasWorkspaceMember, {
    params: { canvasId },
    body: request,
  });
}

export function acceptCanvasProposal(proposalId: string) {
  return routeRequest(CANVAS_ROUTES.acceptCanvasProposal, { params: { proposalId } });
}

export function rejectCanvasProposal(proposalId: string) {
  return routeRequest(CANVAS_ROUTES.rejectCanvasProposal, { params: { proposalId } });
}

export function createCanvas(title?: string) {
  return routeRequest(CANVAS_ROUTES.createCanvas, { body: { title } });
}
