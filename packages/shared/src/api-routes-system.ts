/**
 * Route table for the `system` subsystem (Issue #9 item 5(a) rollout). Covers
 * every endpoint `daemon/src/system/http-routes.ts` handles today — health,
 * fleet/local contexts, workspace-cleanup operations, rmux diagnostics, and
 * the snapshot/bootstrap composite reads.
 *
 * `contexts`'s response shape differs by `?scope=local` (a bare
 * `FilesystemContextRecord[]`) vs fleet scope (`{ records, partial,
 * failures }`) — this table types it `unknown` rather than picking one shape,
 * per the standing rule that this split must not be disturbed.
 *
 * `cleanupContext`'s request type (`WorkspaceCleanupRuntimeOptions`) is
 * daemon-local (`daemon/src/contexts/cleanup-actions.ts`), not exported from
 * `@agent-canvas/shared` — typed `unknown` here rather than moved or invented.
 */

import { defineRoute } from "./api-routes";
import type {
  BootstrapResponse,
  EnqueueWorkspaceCleanupRequest,
  RmuxDiagnosticsResponse,
  SnapshotResponse,
  WorkspaceCleanupOperation,
  WorkspaceCleanupOperationResponse,
  WorkspaceCleanupResponse,
} from "./index";

export const SYSTEM_ROUTES = {
  health: defineRoute<
    void,
    void,
    void,
    { ok: true; daemonVersion: string; hostId: string; dataDir: string; release: unknown }
  >("GET", "/health"),
  contexts: defineRoute<void, { scope?: "local" }, void, unknown>("GET", "/api/contexts"),
  listWorkspaceCleanups: defineRoute<void, void, void, { operations: WorkspaceCleanupOperation[] }>(
    "GET",
    "/api/context-cleanups",
  ),
  enqueueWorkspaceCleanup: defineRoute<
    void,
    void,
    EnqueueWorkspaceCleanupRequest,
    WorkspaceCleanupOperationResponse
  >("POST", "/api/context-cleanups"),
  getWorkspaceCleanup: defineRoute<
    { operationId: string },
    void,
    void,
    WorkspaceCleanupOperationResponse
  >("GET", "/api/context-cleanups/:operationId"),
  cancelWorkspaceCleanup: defineRoute<
    { operationId: string },
    void,
    void,
    WorkspaceCleanupOperationResponse
  >("POST", "/api/context-cleanups/:operationId/cancel"),
  retryWorkspaceCleanup: defineRoute<
    { operationId: string },
    void,
    void,
    WorkspaceCleanupOperationResponse
  >("POST", "/api/context-cleanups/:operationId/retry"),
  cleanupContext: defineRoute<{ contextId: string }, void, unknown, WorkspaceCleanupResponse>(
    "POST",
    "/api/contexts/:contextId/cleanup",
  ),
  rmuxDiagnostics: defineRoute<void, void, void, RmuxDiagnosticsResponse>(
    "GET",
    "/api/rmux/diagnostics",
  ),
  snapshot: defineRoute<void, { scope?: "local" | "fleet" }, void, SnapshotResponse>(
    "GET",
    "/api/snapshot",
  ),
  bootstrap: defineRoute<
    void,
    { scope?: "local" | "fleet"; refresh?: "wait" },
    void,
    BootstrapResponse
  >("GET", "/api/bootstrap"),
} as const;
