import type { IncomingMessage, ServerResponse } from "node:http";
import { validateSessionPageIds } from "@agent-canvas/shared";
import type {
  CreateProviderInstanceRequest,
  DeleteProviderInstanceResponse,
  FollowUpRequest,
  FollowUpResponse,
  ForkSessionRequest,
  UpdateSessionLibraryOverlayRequest,
  UpdateSessionLibraryOverlayResponse,
  ForkSessionResponse,
  ProviderInstanceMutationResponse,
  RenameSessionRequest,
  RenameSessionResponse,
  ProviderInstanceRecord,
  RespondToApprovalRequest,
  ProviderRequestsResponse,
  RespondToApprovalResponse,
  RespondToUserInputRequest,
  RespondToUserInputResponse,
  RuntimeEventsResponse,
  EnqueueSessionLaunchRequest,
  SessionLaunchOperation,
  ReprovisionSessionWorkspaceResponse,
  ResumeSessionResponse,
  SessionDiffResponse,
  SessionPage,
  SessionPageQuery,
  SessionRecord,
  SessionAllocationRequest,
  SessionAllocationResponse,
  SessionRelocationOperation,
  SessionPullRequestsResponse,
  SessionSearchResponse,
  SessionReviewResponse,
  SetSessionDispositionRequest,
  SetSessionDispositionResponse,
  StopSessionResponse,
  StartSessionRequest,
  StartSessionRelocationRequest,
  StartSessionResponse,
  TerminalInputRequest,
  TerminalInputResponse,
  UpdateProviderInstanceRequest,
  WorkspaceCopyRemovalReceipt,
} from "@agent-canvas/shared";
import { matchApiRoute, SESSION_ROUTES } from "@agent-canvas/shared/api-routes";
import { httpError, readRouteJson, readValidatedJson, sendJson, sendText } from "../http";
import { ClaudeConfigurationError } from "./provider-runtime/claude/claude-profile-config";

function profileMutation<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof ClaudeConfigurationError) throw httpError(400, error.message);
    throw error;
  }
}
import {
  prepareWorkspaceTransferRequestSchema,
  providerRelocationContextRequestSchema,
  providerRelocationStageRequestSchema,
  workspaceTransferPreflightRequestSchema,
} from "./relocation-schemas";
import type {
  PrepareWorkspaceTransferRequest,
  WorkspaceTransferPreflightRequest,
  WorkspaceTransferPreflightResponse,
  WorkspaceTransferPrepared,
} from "./workspace-transfer";
import type {
  ProviderRelocationActivationResponse,
  ProviderRelocationContextRequest,
  ProviderRelocationImportResponse,
  ProviderRelocationPreflightResponse,
  ProviderRelocationStageRequest,
  ProviderRelocationValidationResponse,
} from "./provider-relocation-rpc";
import type { SessionStartRuntimeOptions } from "./local-session-lifecycle-types";
import { DAEMON_SESSION_LAUNCH_AUTHORITY } from "./session-launch-authority";

type DeleteSessionResponse = {
  ok: boolean;
  deletedSessionId?: string;
};

type SessionHttpRouteActions = {
  review?: (request: IncomingMessage, response: ServerResponse, url: URL) => Promise<boolean>;
  conversation?: (request: IncomingMessage, response: ServerResponse, url: URL) => Promise<boolean>;
  listSessions: () => SessionRecord[];
  fleetSessions: () => Promise<SessionRecord[]>;
  listSessionPage: (query?: SessionPageQuery) => SessionPage;
  fleetSessionPage: (query?: SessionPageQuery) => Promise<SessionPage>;
  searchSessions: (request: {
    query: string;
    hostId?: string;
    limit?: number;
    localOnly?: boolean;
    sessionIds?: readonly string[];
  }) => Promise<SessionSearchResponse>;
  sessionReview: (sessionId: string) => Promise<SessionReviewResponse>;
  setSessionDisposition: (
    sessionId: string,
    request: SetSessionDispositionRequest,
  ) => Promise<SetSessionDispositionResponse>;
  projectSessionWorkspaceCopyRemoval: (
    sessionId: string,
    contextId: string,
    removedAt: string,
  ) => Promise<WorkspaceCopyRemovalReceipt>;
  sessionPullRequests: (
    sessionId: string,
    refresh?: boolean,
  ) => Promise<SessionPullRequestsResponse>;
  /** Structured per-file unified diff for the session's worktree/context. */
  sessionDiff: (sessionId: string) => SessionDiffResponse;
  readTerminalLog: (sessionId: string) => Promise<string>;
  allocateSession: (request: SessionAllocationRequest) => SessionAllocationResponse;
  createSession: (
    request: StartSessionRequest,
    runtimeOptions?: SessionStartRuntimeOptions,
  ) => Promise<StartSessionResponse>;
  enqueueSessionLaunch: (request: EnqueueSessionLaunchRequest) => SessionLaunchOperation;
  listSessionLaunches: () => SessionLaunchOperation[];
  getSessionLaunch: (id: string) => SessionLaunchOperation;
  cancelSessionLaunch: (id: string) => SessionLaunchOperation;
  retrySessionLaunch: (id: string) => SessionLaunchOperation;
  startSessionRelocation: (request: StartSessionRelocationRequest) => SessionRelocationOperation;
  listSessionRelocations: () => SessionRelocationOperation[];
  getSessionRelocation: (id: string) => SessionRelocationOperation;
  retrySessionRelocation: (id: string) => SessionRelocationOperation;
  preflightSessionWorkspaceRelocation: (
    id: string,
    request: WorkspaceTransferPreflightRequest,
    signedSourceHostId: string,
  ) => Promise<WorkspaceTransferPreflightResponse>;
  prepareSessionWorkspaceRelocation: (
    id: string,
    request: PrepareWorkspaceTransferRequest,
    signedSourceHostId: string,
  ) => Promise<WorkspaceTransferPrepared>;
  activateSessionWorkspaceRelocation: (
    id: string,
    signedSourceHostId: string,
  ) => Promise<WorkspaceTransferPrepared>;
  cleanupSessionWorkspaceRelocation: (id: string, signedSourceHostId: string) => Promise<void>;
  preflightSessionProviderRelocation: (
    request: ProviderRelocationContextRequest,
    signedSourceHostId: string,
  ) => Promise<ProviderRelocationPreflightResponse>;
  stageSessionProviderRelocation: (
    request: ProviderRelocationStageRequest,
    signedSourceHostId: string,
  ) => Promise<ProviderRelocationImportResponse>;
  validateSessionProviderRelocation: (
    request: ProviderRelocationContextRequest,
    signedSourceHostId: string,
  ) => Promise<ProviderRelocationValidationResponse>;
  activateSessionProviderRelocation: (
    request: ProviderRelocationContextRequest,
    signedSourceHostId: string,
  ) => Promise<ProviderRelocationActivationResponse>;
  rollbackSessionProviderRelocation: (
    request: ProviderRelocationContextRequest,
    signedSourceHostId: string,
  ) => Promise<{ rolledBack: true }>;
  addFollowUp: (sessionId: string, request: FollowUpRequest) => Promise<FollowUpResponse>;
  stopSession: (sessionId: string) => Promise<StopSessionResponse>;
  resumeSession: (sessionId: string) => Promise<ResumeSessionResponse>;
  reprovisionSessionWorkspace: (sessionId: string) => Promise<ReprovisionSessionWorkspaceResponse>;
  forkSession: (
    parentSessionId: string,
    request: ForkSessionRequest,
  ) => Promise<ForkSessionResponse>;
  updateSessionLibraryOverlay: (
    sessionId: string,
    request: UpdateSessionLibraryOverlayRequest,
  ) => Promise<UpdateSessionLibraryOverlayResponse>;
  deleteSession: (sessionId: string) => Promise<DeleteSessionResponse>;
  renameSession: (
    sessionId: string,
    request: RenameSessionRequest,
  ) => Promise<RenameSessionResponse>;
  sendTerminalInput: (
    sessionId: string,
    request: TerminalInputRequest,
  ) => Promise<TerminalInputResponse>;
  /** Structured provider-level approval response (Phase-4 seam route). */
  listProviderRequests?: (sessionId: string) => Promise<ProviderRequestsResponse>;
  respondToApproval: (
    sessionId: string,
    request: RespondToApprovalRequest,
  ) => Promise<RespondToApprovalResponse>;
  /** Structured provider-level user-input response (Phase-4 seam route). */
  respondToUserInput: (
    sessionId: string,
    request: RespondToUserInputRequest,
  ) => Promise<RespondToUserInputResponse>;
  /**
   * Ordered oldest->newest RuntimeEvent replay, routed to the owning host. The
   * optional cursor returns only newer retained events; an out-of-window cursor
   * returns a reset window.
   */
  listRuntimeEvents: (sessionId: string, afterSequence?: number) => Promise<RuntimeEventsResponse>;
  /** Enabled provider instances — the profile catalog the composer picker uses. */
  listProviderInstances: () => ProviderInstanceRecord[];
  /** ALL provider instances (enabled + disabled) — the settings management list. */
  listAllProviderInstances: () => ProviderInstanceRecord[];
  /** Create a custom provider instance (validated; throws httpError on bad input). */
  createProviderInstance: (
    request: CreateProviderInstanceRequest,
  ) => ProviderInstanceMutationResponse;
  /** Patch an existing instance (label / transport / config / enabled). */
  updateProviderInstance: (
    id: string,
    request: UpdateProviderInstanceRequest,
  ) => ProviderInstanceMutationResponse;
  /** Delete a custom instance (seeded defaults are denied with a 4xx). */
  deleteProviderInstance: (id: string) => DeleteProviderInstanceResponse;
};

export async function handleSessionHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: SessionHttpRouteActions;
}) {
  const method = request.method ?? "";
  if (await actions.conversation?.(request, response, url)) return true;
  if (await actions.review?.(request, response, url)) return true;

  if (matchApiRoute(SESSION_ROUTES.listProviderInstances, method, url.pathname)) {
    // Default: enabled-only (the picker catalog). `?scope=all` returns every
    // instance (enabled + disabled) for the settings management panel.
    const instances =
      url.searchParams.get("scope") === "all"
        ? actions.listAllProviderInstances()
        : actions.listProviderInstances();
    sendJson(response, { instances });
    return true;
  }

  if (matchApiRoute(SESSION_ROUTES.listSessionPage, method, url.pathname)) {
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    if (
      rawLimit !== null &&
      (!/^\d+$/u.test(rawLimit) || !Number.isSafeInteger(limit) || (limit ?? 0) < 1)
    ) {
      throw httpError(400, "limit must be a positive integer.");
    }
    const rawStatus = url.searchParams.get("status");
    const status =
      rawStatus === "created" ||
      rawStatus === "queued" ||
      rawStatus === "starting" ||
      rawStatus === "running" ||
      rawStatus === "needs_attention" ||
      rawStatus === "finished" ||
      rawStatus === "failed" ||
      rawStatus === "stopping" ||
      rawStatus === "stopped" ||
      rawStatus === "archived"
        ? rawStatus
        : undefined;
    if (rawStatus && !status) throw httpError(400, "status is invalid.");
    let sessionIds: string[] | undefined;
    const rawIds = url.searchParams.get("sessionIds");
    if (rawIds !== null) {
      try {
        sessionIds = validateSessionPageIds(JSON.parse(rawIds));
      } catch {
        throw httpError(400, "sessionIds must be a JSON array of one to six nonempty strings.");
      }
    }
    const query: SessionPageQuery = {
      cursor: url.searchParams.get("cursor") ?? undefined,
      limit,
      hostId: url.searchParams.get("hostId") ?? undefined,
      status,
      sessionIds,
    };
    let page: SessionPage;
    try {
      page =
        url.searchParams.get("scope") === "local"
          ? actions.listSessionPage(query)
          : await actions.fleetSessionPage(query);
    } catch (error) {
      if (error instanceof Error && /cursor|limit/u.test(error.message)) {
        throw httpError(400, error.message);
      }
      throw error;
    }
    sendJson(response, page);
    return true;
  }

  if (matchApiRoute(SESSION_ROUTES.searchSessions, method, url.pathname)) {
    const query = url.searchParams.get("q") ?? "";
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    if (
      rawLimit !== null &&
      (!/^\d+$/u.test(rawLimit) || !Number.isSafeInteger(limit) || (limit ?? 0) < 1)
    ) {
      throw httpError(400, "limit must be a positive integer.");
    }
    try {
      sendJson(
        response,
        await actions.searchSessions({
          query,
          hostId: url.searchParams.get("hostId") ?? undefined,
          limit,
          localOnly: url.searchParams.get("scope") === "local",
          sessionIds: readSearchSessionIds(url),
        }),
      );
    } catch (error) {
      if (error instanceof Error && /Session search/u.test(error.message)) {
        throw httpError(400, error.message);
      }
      throw error;
    }
    return true;
  }

  if (matchApiRoute(SESSION_ROUTES.createProviderInstance, method, url.pathname)) {
    const body = await readRouteJson(SESSION_ROUTES.createProviderInstance, request);
    sendJson(
      response,
      profileMutation(() => actions.createProviderInstance(body)),
      201,
    );
    return true;
  }

  const updateProviderInstanceParams = matchApiRoute(
    SESSION_ROUTES.updateProviderInstance,
    method,
    url.pathname,
  );
  if (updateProviderInstanceParams) {
    const body = await readRouteJson(SESSION_ROUTES.updateProviderInstance, request);
    sendJson(
      response,
      profileMutation(() =>
        actions.updateProviderInstance(
          decodeURIComponent(updateProviderInstanceParams.providerInstanceId),
          body,
        ),
      ),
    );
    return true;
  }
  const deleteProviderInstanceParams = matchApiRoute(
    SESSION_ROUTES.deleteProviderInstance,
    method,
    url.pathname,
  );
  if (deleteProviderInstanceParams) {
    sendJson(
      response,
      actions.deleteProviderInstance(
        decodeURIComponent(deleteProviderInstanceParams.providerInstanceId),
      ),
    );
    return true;
  }

  if (matchApiRoute(SESSION_ROUTES.listSessions, method, url.pathname)) {
    sendJson(
      response,
      url.searchParams.get("scope") === "local"
        ? actions.listSessions()
        : await actions.fleetSessions(),
    );
    return true;
  }

  if (matchApiRoute(SESSION_ROUTES.listSessionLaunches, method, url.pathname)) {
    sendJson(response, { operations: actions.listSessionLaunches() });
    return true;
  }

  if (matchApiRoute(SESSION_ROUTES.listSessionRelocations, method, url.pathname)) {
    sendJson(response, { operations: actions.listSessionRelocations() });
    return true;
  }

  if (matchApiRoute(SESSION_ROUTES.startSessionRelocation, method, url.pathname)) {
    const body = await readRouteJson(SESSION_ROUTES.startSessionRelocation, request);
    sendJson(response, { operation: actions.startSessionRelocation(body) }, 202);
    return true;
  }

  const preflightWorkspaceRelocationParams = matchApiRoute(
    SESSION_ROUTES.preflightSessionWorkspaceRelocation,
    method,
    url.pathname,
  );
  if (preflightWorkspaceRelocationParams) {
    const signedSourceHostId = requiredSignedHostId(request);
    const body = await readValidatedJson(request, workspaceTransferPreflightRequestSchema);
    sendJson(
      response,
      await actions.preflightSessionWorkspaceRelocation(
        decodeURIComponent(preflightWorkspaceRelocationParams.operationId),
        body,
        signedSourceHostId,
      ),
    );
    return true;
  }

  const prepareWorkspaceRelocationParams = matchApiRoute(
    SESSION_ROUTES.prepareSessionWorkspaceRelocation,
    method,
    url.pathname,
  );
  if (prepareWorkspaceRelocationParams) {
    const signedSourceHostId = requiredSignedHostId(request);
    const body = await readValidatedJson(request, prepareWorkspaceTransferRequestSchema);
    sendJson(
      response,
      await actions.prepareSessionWorkspaceRelocation(
        decodeURIComponent(prepareWorkspaceRelocationParams.operationId),
        body,
        signedSourceHostId,
      ),
      201,
    );
    return true;
  }

  const activateWorkspaceRelocationParams = matchApiRoute(
    SESSION_ROUTES.activateSessionWorkspaceRelocation,
    method,
    url.pathname,
  );
  if (activateWorkspaceRelocationParams) {
    sendJson(
      response,
      await actions.activateSessionWorkspaceRelocation(
        decodeURIComponent(activateWorkspaceRelocationParams.operationId),
        requiredSignedHostId(request),
      ),
    );
    return true;
  }

  const cleanupWorkspaceRelocationParams = matchApiRoute(
    SESSION_ROUTES.cleanupSessionWorkspaceRelocation,
    method,
    url.pathname,
  );
  if (cleanupWorkspaceRelocationParams) {
    await actions.cleanupSessionWorkspaceRelocation(
      decodeURIComponent(cleanupWorkspaceRelocationParams.operationId),
      requiredSignedHostId(request),
    );
    sendJson(response, { cleaned: true });
    return true;
  }

  // The five provider-relocation RPC legs share one path *shape*
  // (`/api/session-relocations/:operationId/provider/<action>`); the old regex
  // matched all five actions in one alternation, independent of HTTP method, so
  // an unauthenticated non-POST/DELETE request to a validly-shaped URL still hit
  // `requiredSignedHostId` (403) before falling through to a 404 below. Checking
  // shape via each route's own declared method (not the request's) reproduces
  // that exactly: `providerRelocationShapeMatch` is non-null whenever the
  // pathname fits ANY of the five actions, regardless of what method was
  // actually used.
  const providerRelocationShapeMatch =
    matchApiRoute(SESSION_ROUTES.stageSessionProviderRelocation, "POST", url.pathname) ??
    matchApiRoute(SESSION_ROUTES.preflightSessionProviderRelocation, "POST", url.pathname) ??
    matchApiRoute(SESSION_ROUTES.validateSessionProviderRelocation, "POST", url.pathname) ??
    matchApiRoute(SESSION_ROUTES.activateSessionProviderRelocation, "POST", url.pathname) ??
    matchApiRoute(SESSION_ROUTES.rollbackSessionProviderRelocation, "DELETE", url.pathname);
  if (providerRelocationShapeMatch) {
    const id = decodeURIComponent(providerRelocationShapeMatch.operationId);
    const signedSourceHostId = requiredSignedHostId(request);
    if (
      method === "POST" &&
      matchApiRoute(SESSION_ROUTES.stageSessionProviderRelocation, method, url.pathname)
    ) {
      const body = await readValidatedJson(request, providerRelocationStageRequestSchema);
      assertRelocationRequestId(id, body);
      sendJson(
        response,
        await actions.stageSessionProviderRelocation(body, signedSourceHostId),
        201,
      );
      return true;
    }
    if (
      method === "POST" &&
      matchApiRoute(SESSION_ROUTES.preflightSessionProviderRelocation, method, url.pathname)
    ) {
      const body = await readValidatedJson(request, providerRelocationContextRequestSchema);
      assertRelocationRequestId(id, body);
      sendJson(
        response,
        await actions.preflightSessionProviderRelocation(body, signedSourceHostId),
      );
      return true;
    }
    if (
      method === "POST" &&
      matchApiRoute(SESSION_ROUTES.validateSessionProviderRelocation, method, url.pathname)
    ) {
      const body = await readValidatedJson(request, providerRelocationContextRequestSchema);
      assertRelocationRequestId(id, body);
      sendJson(response, await actions.validateSessionProviderRelocation(body, signedSourceHostId));
      return true;
    }
    if (
      method === "POST" &&
      matchApiRoute(SESSION_ROUTES.activateSessionProviderRelocation, method, url.pathname)
    ) {
      const body = await readValidatedJson(request, providerRelocationContextRequestSchema);
      assertRelocationRequestId(id, body);
      sendJson(response, await actions.activateSessionProviderRelocation(body, signedSourceHostId));
      return true;
    }
    if (
      method === "DELETE" &&
      matchApiRoute(SESSION_ROUTES.rollbackSessionProviderRelocation, method, url.pathname)
    ) {
      const body = await readValidatedJson(request, providerRelocationContextRequestSchema);
      assertRelocationRequestId(id, body);
      sendJson(response, await actions.rollbackSessionProviderRelocation(body, signedSourceHostId));
      return true;
    }
  }

  const sessionRelocationParams = matchApiRoute(
    SESSION_ROUTES.getSessionRelocation,
    method,
    url.pathname,
  );
  if (sessionRelocationParams) {
    sendJson(response, {
      operation: actions.getSessionRelocation(
        decodeURIComponent(sessionRelocationParams.operationId),
      ),
    });
    return true;
  }

  const retrySessionRelocationParams = matchApiRoute(
    SESSION_ROUTES.retrySessionRelocation,
    method,
    url.pathname,
  );
  if (retrySessionRelocationParams) {
    sendJson(response, {
      operation: actions.retrySessionRelocation(
        decodeURIComponent(retrySessionRelocationParams.operationId),
      ),
    });
    return true;
  }

  if (matchApiRoute(SESSION_ROUTES.enqueueSessionLaunch, method, url.pathname)) {
    const body = await readRouteJson(SESSION_ROUTES.enqueueSessionLaunch, request);
    sendJson(response, { operation: actions.enqueueSessionLaunch(body) }, 202);
    return true;
  }

  const sessionLaunchParams = matchApiRoute(SESSION_ROUTES.getSessionLaunch, method, url.pathname);
  if (sessionLaunchParams) {
    sendJson(response, {
      operation: actions.getSessionLaunch(decodeURIComponent(sessionLaunchParams.operationId)),
    });
    return true;
  }

  const cancelSessionLaunchParams = matchApiRoute(
    SESSION_ROUTES.cancelSessionLaunch,
    method,
    url.pathname,
  );
  if (cancelSessionLaunchParams) {
    sendJson(response, {
      operation: actions.cancelSessionLaunch(
        decodeURIComponent(cancelSessionLaunchParams.operationId),
      ),
    });
    return true;
  }

  const retrySessionLaunchParams = matchApiRoute(
    SESSION_ROUTES.retrySessionLaunch,
    method,
    url.pathname,
  );
  if (retrySessionLaunchParams) {
    sendJson(response, {
      operation: actions.retrySessionLaunch(
        decodeURIComponent(retrySessionLaunchParams.operationId),
      ),
    });
    return true;
  }

  const sessionReviewParams = matchApiRoute(SESSION_ROUTES.sessionReview, method, url.pathname);
  if (sessionReviewParams) {
    sendJson(response, await actions.sessionReview(sessionReviewParams.sessionId));
    return true;
  }

  const sessionDispositionParams = matchApiRoute(
    SESSION_ROUTES.setSessionDisposition,
    method,
    url.pathname,
  );
  if (sessionDispositionParams) {
    const body = await readRouteJson(SESSION_ROUTES.setSessionDisposition, request);
    sendJson(
      response,
      await actions.setSessionDisposition(
        decodeURIComponent(sessionDispositionParams.sessionId),
        body,
      ),
    );
    return true;
  }

  const workspaceCopyRemovalParams = matchApiRoute(
    SESSION_ROUTES.projectSessionWorkspaceCopyRemoval,
    method,
    url.pathname,
  );
  if (workspaceCopyRemovalParams) {
    const body = await readRouteJson(SESSION_ROUTES.projectSessionWorkspaceCopyRemoval, request);
    sendJson(
      response,
      await actions.projectSessionWorkspaceCopyRemoval(
        decodeURIComponent(workspaceCopyRemovalParams.sessionId),
        decodeURIComponent(workspaceCopyRemovalParams.contextId),
        body.removedAt,
      ),
    );
    return true;
  }

  const sessionPullRequestsParams = matchApiRoute(
    SESSION_ROUTES.sessionPullRequests,
    method,
    url.pathname,
  );
  if (sessionPullRequestsParams) {
    sendJson(
      response,
      await actions.sessionPullRequests(
        decodeURIComponent(sessionPullRequestsParams.sessionId),
        url.searchParams.get("refresh") === "true",
      ),
    );
    return true;
  }

  const sessionDiffParams = matchApiRoute(SESSION_ROUTES.sessionDiff, method, url.pathname);
  if (sessionDiffParams) {
    sendJson(response, actions.sessionDiff(sessionDiffParams.sessionId));
    return true;
  }

  const terminalLogParams = matchApiRoute(SESSION_ROUTES.terminalLog, method, url.pathname);
  if (terminalLogParams) {
    sendText(response, await actions.readTerminalLog(terminalLogParams.sessionId));
    return true;
  }

  const runtimeEventsParams = matchApiRoute(SESSION_ROUTES.runtimeEvents, method, url.pathname);
  if (runtimeEventsParams) {
    const rawAfterSequence = url.searchParams.get("afterSequence");
    let afterSequence: number | undefined;
    if (rawAfterSequence !== null) {
      const parsed = Number(rawAfterSequence);
      if (!/^\d+$/u.test(rawAfterSequence) || !Number.isSafeInteger(parsed) || parsed < 0) {
        throw httpError(400, "afterSequence must be a non-negative safe integer.");
      }
      afterSequence = parsed;
    }
    sendJson(
      response,
      await actions.listRuntimeEvents(
        decodeURIComponent(runtimeEventsParams.sessionId),
        afterSequence,
      ),
    );
    return true;
  }

  // Matched before `createSession` so `/api/sessions/allocations` is never read
  // as a session id by the `:sessionId` routes further down.
  if (matchApiRoute(SESSION_ROUTES.allocateSession, method, url.pathname)) {
    const body = await readRouteJson(SESSION_ROUTES.allocateSession, request);
    sendJson(response, actions.allocateSession(body));
    return true;
  }

  if (matchApiRoute(SESSION_ROUTES.createSession, method, url.pathname)) {
    const body = await readRouteJson(SESSION_ROUTES.createSession, request);
    const signedPeer = Boolean(request.headers["x-agent-canvas-host-id"]);
    sendJson(
      response,
      await actions.createSession(
        body,
        signedPeer
          ? {
              reservedSessionId: body.reservedSessionId,
              daemonLaunchAuthority: DAEMON_SESSION_LAUNCH_AUTHORITY,
            }
          : undefined,
      ),
      201,
    );
    return true;
  }

  const followUpParams = matchApiRoute(SESSION_ROUTES.followUp, method, url.pathname);
  if (followUpParams) {
    const body = await readRouteJson(SESSION_ROUTES.followUp, request);
    sendJson(response, await actions.addFollowUp(followUpParams.sessionId, body), 201);
    return true;
  }

  const stopParams = matchApiRoute(SESSION_ROUTES.stopSession, method, url.pathname);
  if (stopParams) {
    sendJson(response, await actions.stopSession(stopParams.sessionId));
    return true;
  }

  const resumeParams = matchApiRoute(SESSION_ROUTES.resumeSession, method, url.pathname);
  if (resumeParams) {
    sendJson(response, await actions.resumeSession(resumeParams.sessionId));
    return true;
  }

  const reprovisionParams = matchApiRoute(
    SESSION_ROUTES.reprovisionSessionWorkspace,
    method,
    url.pathname,
  );
  if (reprovisionParams) {
    sendJson(response, await actions.reprovisionSessionWorkspace(reprovisionParams.sessionId));
    return true;
  }

  const forkParams = matchApiRoute(SESSION_ROUTES.forkSession, method, url.pathname);
  if (forkParams) {
    const body = await readRouteJson(SESSION_ROUTES.forkSession, request).catch(() => ({}));
    sendJson(response, await actions.forkSession(forkParams.sessionId, body), 201);
    return true;
  }

  const overlayParams = matchApiRoute(
    SESSION_ROUTES.updateSessionLibraryOverlay,
    method,
    url.pathname,
  );
  if (overlayParams) {
    const body = await readRouteJson(SESSION_ROUTES.updateSessionLibraryOverlay, request);
    sendJson(response, await actions.updateSessionLibraryOverlay(overlayParams.sessionId, body));
    return true;
  }

  const renameSessionParams = matchApiRoute(SESSION_ROUTES.renameSession, method, url.pathname);
  if (renameSessionParams) {
    const body = await readRouteJson(SESSION_ROUTES.renameSession, request);
    sendJson(
      response,
      await actions.renameSession(decodeURIComponent(renameSessionParams.sessionId), body),
    );
    return true;
  }
  const deleteSessionParams = matchApiRoute(SESSION_ROUTES.deleteSession, method, url.pathname);
  if (deleteSessionParams) {
    sendJson(
      response,
      await actions.deleteSession(decodeURIComponent(deleteSessionParams.sessionId)),
    );
    return true;
  }

  const terminalInputParams = matchApiRoute(SESSION_ROUTES.terminalInput, method, url.pathname);
  if (terminalInputParams) {
    const body = await readRouteJson(SESSION_ROUTES.terminalInput, request);
    sendJson(response, await actions.sendTerminalInput(terminalInputParams.sessionId, body), 201);
    return true;
  }

  const providerRequestsParams = matchApiRoute(
    SESSION_ROUTES.listProviderRequests,
    method,
    url.pathname,
  );
  if (providerRequestsParams) {
    if (!actions.listProviderRequests)
      throw httpError(503, "Provider request inspection unavailable.");
    sendJson(response, await actions.listProviderRequests(providerRequestsParams.sessionId));
    return true;
  }
  const approvalsParams = matchApiRoute(SESSION_ROUTES.respondToApproval, method, url.pathname);
  if (approvalsParams) {
    if (request.headers.authorization)
      throw httpError(403, "Agent credentials cannot approve provider requests.");
    const body = await readRouteJson(SESSION_ROUTES.respondToApproval, request);
    sendJson(response, await actions.respondToApproval(approvalsParams.sessionId, body), 201);
    return true;
  }

  const userInputParams = matchApiRoute(SESSION_ROUTES.respondToUserInput, method, url.pathname);
  if (userInputParams) {
    if (request.headers.authorization)
      throw httpError(403, "Agent credentials cannot answer provider requests for the human.");
    const body = await readRouteJson(SESSION_ROUTES.respondToUserInput, request);
    sendJson(response, await actions.respondToUserInput(userInputParams.sessionId, body), 201);
    return true;
  }

  return false;
}

function readSearchSessionIds(url: URL): string[] | undefined {
  const raw = url.searchParams.get("sessionIds");
  if (raw === null) return undefined;
  try {
    const values: unknown = JSON.parse(raw);
    if (
      !Array.isArray(values) ||
      values.length > 100 ||
      values.some((value) => typeof value !== "string" || value.length > 200)
    )
      throw new Error();
    return values;
  } catch {
    throw httpError(400, "Invalid session search scope.");
  }
}

function requiredSignedHostId(request: IncomingMessage) {
  const value = request.headers["x-agent-canvas-host-id"];
  const hostId = Array.isArray(value) ? value[0] : value;
  if (!hostId) throw httpError(403, "Relocation target routes require a signed host caller.");
  return hostId;
}

function assertRelocationRequestId(
  id: string,
  request: Pick<ProviderRelocationContextRequest, "operation">,
) {
  if (request.operation?.id !== id) {
    throw httpError(409, "Relocation route id does not match the signed operation payload.");
  }
}
