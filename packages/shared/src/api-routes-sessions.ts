/**
 * Route table for the `sessions` subsystem (Issue #9 item 5(a) pilot). Covers
 * every endpoint `daemon/src/sessions/http-routes.ts` handles today —
 * provider instances, session CRUD/lifecycle, session launches, and session
 * relocations (both the durable-operation surface and the signed
 * daemon-to-daemon workspace/provider RPC legs).
 *
 * The five workspace-relocation and provider-relocation RPC routes near the
 * bottom carry `unknown` request/response types: their real payload types
 * (`WorkspaceTransferPreflightRequest`, `ProviderRelocationStageRequest`,
 * etc.) live in `daemon/src/sessions/workspace-transfer.ts` and
 * `daemon/src/sessions/provider-relocation-rpc.ts` — daemon-local files, not
 * `@agent-canvas/shared` types — because these RPCs are never called through
 * `packages/control`. Their handlers keep reading bodies with the precise
 * daemon-local type via `readJson<T>()` directly rather than
 * `readRouteJson()`; the table entry exists so their path matching still
 * flows through `matchApiRoute` like every other route here.
 */

import { defineRoute } from "./api-routes";
import type { ClaudeProfileSnapshot, CheckClaudeProfileRequest } from "./claude-profile-status";
import type {
  CreateProviderInstanceRequest,
  DeleteProviderInstanceResponse,
  ProviderInstanceMutationResponse,
  ProviderInstancesResponse,
  RuntimeEventsResponse,
  UpdateProviderInstanceRequest,
} from "./index";
import type { SessionPullRequestsResponse } from "./pull-requests";
import type { WorkspaceCopyRemovalReceipt } from "./projects";
import type {
  EnqueueSessionLaunchRequest,
  ForkSessionRequest,
  UpdateSessionLibraryOverlayRequest,
  UpdateSessionLibraryOverlayResponse,
  ForkSessionResponse,
  FollowUpRequest,
  FollowUpResponse,
  RenameSessionRequest,
  RenameSessionResponse,
  RespondToApprovalRequest,
  ProviderRequestsResponse,
  RespondToApprovalResponse,
  RespondToUserInputRequest,
  RespondToUserInputResponse,
  ReprovisionSessionWorkspaceResponse,
  ResumeSessionResponse,
  SessionDiffResponse,
  SessionLaunchOperation,
  SessionLaunchResponse,
  SessionPage,
  SessionPageQuery,
  SessionRecord,
  SessionRelocationOperation,
  SessionRelocationResponse,
  SessionReviewResponse,
  SessionSearchResponse,
  SetSessionDispositionRequest,
  SetSessionDispositionResponse,
  StartSessionRelocationRequest,
  SessionAllocationRequest,
  SessionAllocationResponse,
  StartSessionRequest,
  StartSessionResponse,
  StopSessionResponse,
  TerminalInputRequest,
  TerminalInputResponse,
} from "./sessions";

export const SESSION_ROUTES = {
  // --- provider instances -----------------------------------------------
  // Distinct scoped paths fail safely on gateways predating host routing.
  listHostProviderInstances: defineRoute<
    { hostId: string },
    { scope?: "all" },
    void,
    ProviderInstancesResponse
  >("GET", "/api/hosts/:hostId/provider-instances"),
  createHostProviderInstance: defineRoute<
    { hostId: string },
    void,
    CreateProviderInstanceRequest,
    ProviderInstanceMutationResponse
  >("POST", "/api/hosts/:hostId/provider-instances"),
  updateHostProviderInstance: defineRoute<
    { hostId: string; providerInstanceId: string },
    void,
    UpdateProviderInstanceRequest,
    ProviderInstanceMutationResponse
  >("PATCH", "/api/hosts/:hostId/provider-instances/:providerInstanceId"),
  deleteHostProviderInstance: defineRoute<
    { hostId: string; providerInstanceId: string },
    void,
    void,
    DeleteProviderInstanceResponse
  >("DELETE", "/api/hosts/:hostId/provider-instances/:providerInstanceId"),
  listProviderInstances: defineRoute<
    void,
    { scope?: "all"; hostId?: string },
    void,
    ProviderInstancesResponse
  >("GET", "/api/provider-instances"),
  createProviderInstance: defineRoute<
    void,
    { hostId?: string },
    CreateProviderInstanceRequest,
    ProviderInstanceMutationResponse
  >("POST", "/api/provider-instances"),
  updateProviderInstance: defineRoute<
    { providerInstanceId: string },
    { hostId?: string },
    UpdateProviderInstanceRequest,
    ProviderInstanceMutationResponse
  >("PATCH", "/api/provider-instances/:providerInstanceId"),
  deleteProviderInstance: defineRoute<
    { providerInstanceId: string },
    { hostId?: string },
    void,
    DeleteProviderInstanceResponse
  >("DELETE", "/api/provider-instances/:providerInstanceId"),
  claudeProfileStatus: defineRoute<
    { providerInstanceId: string },
    { hostId: string; contextId?: string },
    void,
    ClaudeProfileSnapshot
  >("GET", "/api/provider-instances/:providerInstanceId/claude-status"),
  checkClaudeProfile: defineRoute<
    { providerInstanceId: string },
    { hostId: string },
    CheckClaudeProfileRequest,
    ClaudeProfileSnapshot
  >("POST", "/api/provider-instances/:providerInstanceId/claude-status"),

  // --- session collection / search ---------------------------------------
  listSessionPage: defineRoute<
    void,
    Omit<SessionPageQuery, "sessionIds"> & { scope?: "local" | "fleet"; sessionIds?: string },
    void,
    SessionPage
  >("GET", "/api/sessions/page"),
  searchSessions: defineRoute<
    void,
    { q: string; limit: number; hostId?: string },
    void,
    SessionSearchResponse
  >("GET", "/api/sessions/search"),
  listSessions: defineRoute<void, { scope?: "local" }, void, SessionRecord[]>(
    "GET",
    "/api/sessions",
  ),
  createSession: defineRoute<void, void, StartSessionRequest, StartSessionResponse>(
    "POST",
    "/api/sessions",
  ),
  // Asks the owning host whether a reserved session id can still be allocated.
  // Declared before `/api/sessions/:sessionId` matching so the literal wins.
  allocateSession: defineRoute<void, void, SessionAllocationRequest, SessionAllocationResponse>(
    "POST",
    "/api/sessions/allocations",
  ),

  // --- single session ------------------------------------------------------
  renameSession: defineRoute<
    { sessionId: string },
    void,
    RenameSessionRequest,
    RenameSessionResponse
  >("PATCH", "/api/sessions/:sessionId"),
  deleteSession: defineRoute<{ sessionId: string }, void, void, { ok: boolean }>(
    "DELETE",
    "/api/sessions/:sessionId",
  ),
  sessionReview: defineRoute<{ sessionId: string }, void, void, SessionReviewResponse>(
    "GET",
    "/api/sessions/:sessionId/review",
  ),
  setSessionDisposition: defineRoute<
    { sessionId: string },
    void,
    SetSessionDispositionRequest,
    SetSessionDispositionResponse
  >("POST", "/api/sessions/:sessionId/disposition"),
  projectSessionWorkspaceCopyRemoval: defineRoute<
    { sessionId: string; contextId: string },
    void,
    { removedAt: string },
    WorkspaceCopyRemovalReceipt
  >("POST", "/api/sessions/:sessionId/workspace-copies/:contextId/removed"),
  sessionPullRequests: defineRoute<
    { sessionId: string },
    { refresh?: boolean },
    void,
    SessionPullRequestsResponse
  >("GET", "/api/sessions/:sessionId/pull-requests"),
  sessionDiff: defineRoute<{ sessionId: string }, void, void, SessionDiffResponse>(
    "GET",
    "/api/sessions/:sessionId/diff",
  ),
  /** Plain-text response (`sendText`), not JSON — matches `terminalLog` in client.ts, which stays on raw `fetch` (see item 5(a)'s out-of-band surface list). */
  terminalLog: defineRoute<{ sessionId: string }, void, void, string>(
    "GET",
    "/api/sessions/:sessionId/terminal-log",
  ),
  runtimeEvents: defineRoute<
    { sessionId: string },
    { afterSequence?: number },
    void,
    RuntimeEventsResponse
  >("GET", "/api/sessions/:sessionId/runtime-events"),
  followUp: defineRoute<{ sessionId: string }, void, FollowUpRequest, FollowUpResponse>(
    "POST",
    "/api/sessions/:sessionId/follow-ups",
  ),
  stopSession: defineRoute<{ sessionId: string }, void, void, StopSessionResponse>(
    "POST",
    "/api/sessions/:sessionId/stop",
  ),
  resumeSession: defineRoute<{ sessionId: string }, void, void, ResumeSessionResponse>(
    "POST",
    "/api/sessions/:sessionId/resume",
  ),
  reprovisionSessionWorkspace: defineRoute<
    { sessionId: string },
    void,
    void,
    ReprovisionSessionWorkspaceResponse
  >("POST", "/api/sessions/:sessionId/workspace/reprovision"),
  forkSession: defineRoute<{ sessionId: string }, void, ForkSessionRequest, ForkSessionResponse>(
    "POST",
    "/api/sessions/:sessionId/forks",
  ),
  updateSessionLibraryOverlay: defineRoute<
    { sessionId: string },
    void,
    UpdateSessionLibraryOverlayRequest,
    UpdateSessionLibraryOverlayResponse
  >("POST", "/api/sessions/:sessionId/library-overlay"),
  terminalInput: defineRoute<
    { sessionId: string },
    void,
    TerminalInputRequest,
    TerminalInputResponse
  >("POST", "/api/sessions/:sessionId/terminal-input"),
  listProviderRequests: defineRoute<{ sessionId: string }, void, void, ProviderRequestsResponse>(
    "GET",
    "/api/sessions/:sessionId/provider-requests",
  ),
  respondToApproval: defineRoute<
    { sessionId: string },
    void,
    RespondToApprovalRequest,
    RespondToApprovalResponse
  >("POST", "/api/sessions/:sessionId/approvals"),
  respondToUserInput: defineRoute<
    { sessionId: string },
    void,
    RespondToUserInputRequest,
    RespondToUserInputResponse
  >("POST", "/api/sessions/:sessionId/user-input"),

  // --- session launches ----------------------------------------------------
  listSessionLaunches: defineRoute<void, void, void, { operations: SessionLaunchOperation[] }>(
    "GET",
    "/api/session-launches",
  ),
  enqueueSessionLaunch: defineRoute<void, void, EnqueueSessionLaunchRequest, SessionLaunchResponse>(
    "POST",
    "/api/session-launches",
  ),
  getSessionLaunch: defineRoute<{ operationId: string }, void, void, SessionLaunchResponse>(
    "GET",
    "/api/session-launches/:operationId",
  ),
  cancelSessionLaunch: defineRoute<{ operationId: string }, void, void, SessionLaunchResponse>(
    "POST",
    "/api/session-launches/:operationId/cancel",
  ),
  retrySessionLaunch: defineRoute<{ operationId: string }, void, void, SessionLaunchResponse>(
    "POST",
    "/api/session-launches/:operationId/retry",
  ),

  // --- session relocations (durable operation surface) ----------------------
  listSessionRelocations: defineRoute<
    void,
    void,
    void,
    { operations: SessionRelocationOperation[] }
  >("GET", "/api/session-relocations"),
  startSessionRelocation: defineRoute<
    void,
    void,
    StartSessionRelocationRequest,
    SessionRelocationResponse
  >("POST", "/api/session-relocations"),
  getSessionRelocation: defineRoute<{ operationId: string }, void, void, SessionRelocationResponse>(
    "GET",
    "/api/session-relocations/:operationId",
  ),
  retrySessionRelocation: defineRoute<
    { operationId: string },
    void,
    void,
    SessionRelocationResponse
  >("POST", "/api/session-relocations/:operationId/retry"),

  // --- session relocations: signed workspace-transfer RPC legs --------------
  // See the module doc comment: request/response bodies here are daemon-local
  // types, not shared types, because these RPCs are daemon-to-daemon only.
  preflightSessionWorkspaceRelocation: defineRoute<{ operationId: string }, void, unknown, unknown>(
    "POST",
    "/api/session-relocations/:operationId/workspace/preflight",
  ),
  prepareSessionWorkspaceRelocation: defineRoute<{ operationId: string }, void, unknown, unknown>(
    "POST",
    "/api/session-relocations/:operationId/workspace/prepare",
  ),
  activateSessionWorkspaceRelocation: defineRoute<{ operationId: string }, void, unknown, unknown>(
    "POST",
    "/api/session-relocations/:operationId/workspace/activate",
  ),
  cleanupSessionWorkspaceRelocation: defineRoute<
    { operationId: string },
    void,
    void,
    { cleaned: true }
  >("DELETE", "/api/session-relocations/:operationId/workspace/cleanup"),

  // --- session relocations: signed provider RPC legs -------------------------
  preflightSessionProviderRelocation: defineRoute<{ operationId: string }, void, unknown, unknown>(
    "POST",
    "/api/session-relocations/:operationId/provider/preflight",
  ),
  stageSessionProviderRelocation: defineRoute<{ operationId: string }, void, unknown, unknown>(
    "POST",
    "/api/session-relocations/:operationId/provider/stage",
  ),
  validateSessionProviderRelocation: defineRoute<{ operationId: string }, void, unknown, unknown>(
    "POST",
    "/api/session-relocations/:operationId/provider/validate",
  ),
  activateSessionProviderRelocation: defineRoute<{ operationId: string }, void, unknown, unknown>(
    "POST",
    "/api/session-relocations/:operationId/provider/activate",
  ),
  rollbackSessionProviderRelocation: defineRoute<
    { operationId: string },
    void,
    unknown,
    { rolledBack: true }
  >("DELETE", "/api/session-relocations/:operationId/provider/rollback"),
} as const;
