import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  BootstrapResponse,
  EnqueueWorkspaceCleanupRequest,
  FilesystemContextRecord,
  FleetReadMeta,
  SnapshotResponse,
  WorkspaceCleanupOperation,
  WorkspaceCleanupResponse,
} from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import { SYSTEM_ROUTES } from "@agent-canvas/shared/api-routes";
import { readJson, readRouteJson, sendJson } from "../http";
import type { WorkspaceCleanupRuntimeOptions } from "../contexts/cleanup-actions";
import { reportedReleaseMetadata } from "../release";
import type { LiveTerminalBackend } from "../terminal/backends";
import { rmuxDiagnostics } from "../terminal/diagnostics";
import { desktopMaintenanceActive } from "../desktop-maintenance";

type SystemHttpRouteActions = {
  daemonVersion: string;
  hostId: string;
  dataDir: string;
  liveTerminalSessions: Map<string, LiveTerminalBackend>;
  refreshContexts: () => FilesystemContextRecord[];
  fleetContexts: () => Promise<{ records: FilesystemContextRecord[] } & FleetReadMeta>;
  cleanupContext: (
    contextId: string,
    options?: WorkspaceCleanupRuntimeOptions,
  ) => Promise<WorkspaceCleanupResponse>;
  enqueueWorkspaceCleanup: (
    request: EnqueueWorkspaceCleanupRequest,
  ) => Promise<WorkspaceCleanupOperation>;
  listWorkspaceCleanups: () => WorkspaceCleanupOperation[];
  getWorkspaceCleanup: (id: string) => WorkspaceCleanupOperation;
  cancelWorkspaceCleanup: (id: string) => WorkspaceCleanupOperation;
  retryWorkspaceCleanup: (id: string) => WorkspaceCleanupOperation;
  snapshot: (scope?: "fleet" | "local") => Promise<SnapshotResponse>;
  bootstrap: (scope?: "fleet" | "local", refresh?: boolean) => Promise<BootstrapResponse>;
  desktopActiveWork?: () => number;
};

export async function handleSystemHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: SystemHttpRouteActions;
}) {
  const method = request.method ?? "";

  if (method === "GET" && url.pathname === "/api/desktop/update-readiness") {
    const address = request.socket.remoteAddress;
    if (
      !process.env.AGENT_CANVAS_CONTROL_DIR ||
      !(address === "::1" || /^(?:::ffff:)?127\./.test(address ?? ""))
    )
      return false;
    const activeWork = actions.desktopActiveWork?.();
    sendJson(response, {
      protocol: 1,
      ready: activeWork === 0,
      activeWork: activeWork ?? null,
      maintenance: desktopMaintenanceActive(),
      dataDir: actions.dataDir,
    });
    return true;
  }

  if (matchApiRoute(SYSTEM_ROUTES.health, method, url.pathname)) {
    sendJson(response, {
      ok: true,
      daemonVersion: actions.daemonVersion,
      hostId: actions.hostId,
      nativeTerminalViewport: 1,
      dataDir: actions.dataDir,
      release: reportedReleaseMetadata(),
    });
    return true;
  }

  if (matchApiRoute(SYSTEM_ROUTES.contexts, method, url.pathname)) {
    sendJson(
      response,
      url.searchParams.get("scope") === "local"
        ? actions.refreshContexts()
        : await actions.fleetContexts(),
    );
    return true;
  }

  if (matchApiRoute(SYSTEM_ROUTES.listWorkspaceCleanups, method, url.pathname)) {
    sendJson(response, { operations: actions.listWorkspaceCleanups() });
    return true;
  }

  if (matchApiRoute(SYSTEM_ROUTES.enqueueWorkspaceCleanup, method, url.pathname)) {
    const body = await readRouteJson(SYSTEM_ROUTES.enqueueWorkspaceCleanup, request);
    sendJson(response, { operation: await actions.enqueueWorkspaceCleanup(body) }, 202);
    return true;
  }

  const workspaceCleanupParams = matchApiRoute(
    SYSTEM_ROUTES.getWorkspaceCleanup,
    method,
    url.pathname,
  );
  if (workspaceCleanupParams) {
    sendJson(response, {
      operation: actions.getWorkspaceCleanup(
        decodeURIComponent(workspaceCleanupParams.operationId),
      ),
    });
    return true;
  }

  const cancelWorkspaceCleanupParams = matchApiRoute(
    SYSTEM_ROUTES.cancelWorkspaceCleanup,
    method,
    url.pathname,
  );
  if (cancelWorkspaceCleanupParams) {
    sendJson(response, {
      operation: actions.cancelWorkspaceCleanup(
        decodeURIComponent(cancelWorkspaceCleanupParams.operationId),
      ),
    });
    return true;
  }

  const retryWorkspaceCleanupParams = matchApiRoute(
    SYSTEM_ROUTES.retryWorkspaceCleanup,
    method,
    url.pathname,
  );
  if (retryWorkspaceCleanupParams) {
    sendJson(response, {
      operation: actions.retryWorkspaceCleanup(
        decodeURIComponent(retryWorkspaceCleanupParams.operationId),
      ),
    });
    return true;
  }

  const cleanupContextParams = matchApiRoute(SYSTEM_ROUTES.cleanupContext, method, url.pathname);
  if (cleanupContextParams) {
    const hasJsonBody = String(request.headers["content-type"] ?? "")
      .toLowerCase()
      .includes("application/json");
    const options = hasJsonBody
      ? await readJson<WorkspaceCleanupRuntimeOptions>(request)
      : undefined;
    sendJson(response, await actions.cleanupContext(cleanupContextParams.contextId, options));
    return true;
  }

  if (matchApiRoute(SYSTEM_ROUTES.rmuxDiagnostics, method, url.pathname)) {
    sendJson(response, await rmuxDiagnostics(actions.liveTerminalSessions));
    return true;
  }

  if (matchApiRoute(SYSTEM_ROUTES.snapshot, method, url.pathname)) {
    sendJson(
      response,
      await actions.snapshot(url.searchParams.get("scope") === "local" ? "local" : "fleet"),
    );
    return true;
  }

  if (matchApiRoute(SYSTEM_ROUTES.bootstrap, method, url.pathname)) {
    sendJson(
      response,
      await actions.bootstrap(
        url.searchParams.get("scope") === "local" ? "local" : "fleet",
        url.searchParams.get("refresh") === "wait",
      ),
    );
    return true;
  }

  return false;
}
