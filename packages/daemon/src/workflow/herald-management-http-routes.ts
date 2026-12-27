import type { IncomingMessage, ServerResponse } from "node:http";
import { WORKFLOW_HERALD_ROUTES } from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import {
  bootstrapWorkflowHeraldSourceRequestSchema,
  bindWorkflowHeraldSourceRequestSchema,
  setWorkflowHeraldSourceStatusRequestSchema,
  updateWorkflowHeraldSourceConfigRequestSchema,
} from "@agent-canvas/shared/schemas/workflow-herald-management";
import { isLoopbackRequest } from "../auth/signed-mutations";
import { httpError, readValidatedJson, sendJson } from "../http";
import type { WorkflowHeraldManagementService } from "./herald-management";

export const WORKFLOW_HERALD_REQUEST_BODY_LIMIT_BYTES = 64 * 1024;

export function isWorkflowHeraldManagementPath(pathname: string) {
  return pathname.startsWith("/api/workflows/external-triggers/sources");
}

export async function handleWorkflowHeraldManagementHttpRoute({
  request,
  response,
  url,
  service,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  service: WorkflowHeraldManagementService;
}): Promise<boolean> {
  if (!isWorkflowHeraldManagementPath(url.pathname)) return false;
  const method = request.method ?? "GET";
  if (matchApiRoute(WORKFLOW_HERALD_ROUTES.bootstrap, method, url.pathname)) {
    if (!isLoopbackRequest(request))
      throw httpError(403, "Herald source bootstrap is available only through loopback control.");
    const body = await readValidatedJson(
      request,
      bootstrapWorkflowHeraldSourceRequestSchema,
      WORKFLOW_HERALD_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(response, service.bootstrap(body));
    return true;
  }
  if (matchApiRoute(WORKFLOW_HERALD_ROUTES.listSources, method, url.pathname)) {
    sendJson(response, service.list());
    return true;
  }
  const get = matchApiRoute(WORKFLOW_HERALD_ROUTES.getSource, method, url.pathname);
  if (get) {
    sendJson(response, service.read(decodeURIComponent(get.sourceId)));
    return true;
  }
  const config = matchApiRoute(WORKFLOW_HERALD_ROUTES.updateConfig, method, url.pathname);
  if (config) {
    const body = await readValidatedJson(
      request,
      updateWorkflowHeraldSourceConfigRequestSchema,
      WORKFLOW_HERALD_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(response, await service.updateConfig(decodeURIComponent(config.sourceId), body));
    return true;
  }
  const check = matchApiRoute(WORKFLOW_HERALD_ROUTES.check, method, url.pathname);
  if (check) {
    sendJson(response, await service.check(decodeURIComponent(check.sourceId)));
    return true;
  }
  const status = matchApiRoute(WORKFLOW_HERALD_ROUTES.setStatus, method, url.pathname);
  if (status) {
    const body = await readValidatedJson(
      request,
      setWorkflowHeraldSourceStatusRequestSchema,
      WORKFLOW_HERALD_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(response, service.setStatus(decodeURIComponent(status.sourceId), body));
    return true;
  }
  const bind = matchApiRoute(WORKFLOW_HERALD_ROUTES.bind, method, url.pathname);
  if (bind) {
    const body = await readValidatedJson(
      request,
      bindWorkflowHeraldSourceRequestSchema,
      WORKFLOW_HERALD_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(response, service.bind(decodeURIComponent(bind.sourceId), body));
    return true;
  }
  throw httpError(404, `No Herald workflow-source route for ${method} ${url.pathname}.`);
}
