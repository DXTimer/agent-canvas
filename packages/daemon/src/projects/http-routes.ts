import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  AddProjectRequest,
  FilesystemContextRecord,
  FleetReadMeta,
  ProjectDeploymentRecord,
  ProjectRecord,
  SetupDeploymentRequest,
} from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import { PROJECT_ROUTES } from "@agent-canvas/shared/api-routes";
import { readRouteJson, sendJson } from "../http";

type ProjectSet = {
  projects: ProjectRecord[];
  deployments: ProjectDeploymentRecord[];
};

type AddProjectResponse = {
  project: ProjectRecord;
  deployments: ProjectDeploymentRecord[];
};

type SetupDeploymentResponse = {
  project: ProjectRecord;
  deployment: ProjectDeploymentRecord;
};

type ProjectHttpRouteActions = {
  refreshContexts: () => FilesystemContextRecord[];
  refreshProjects: (contexts: FilesystemContextRecord[]) => ProjectSet;
  /**
   * Fleet scope only: the response carries `partial`/`failures` so the control
   * UI can tell "that machine reported nothing" apart from "that machine is
   * asleep". `?scope=local` — the shape paired daemons of possibly different
   * versions read — stays a bare `ProjectSet`.
   */
  fleetProjects: (contexts: FilesystemContextRecord[]) => Promise<ProjectSet & FleetReadMeta>;
  addProject: (request: AddProjectRequest) => Promise<AddProjectResponse>;
  setupDeployment: (
    projectId: string,
    request: SetupDeploymentRequest,
  ) => Promise<SetupDeploymentResponse>;
};

export async function handleProjectHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: ProjectHttpRouteActions;
}) {
  const method = request.method ?? "";

  if (matchApiRoute(PROJECT_ROUTES.listProjects, method, url.pathname)) {
    const contexts = actions.refreshContexts();
    sendJson(
      response,
      url.searchParams.get("scope") === "local"
        ? actions.refreshProjects(contexts)
        : await actions.fleetProjects(contexts),
    );
    return true;
  }

  if (matchApiRoute(PROJECT_ROUTES.addProject, method, url.pathname)) {
    const body = await readRouteJson(PROJECT_ROUTES.addProject, request);
    sendJson(response, await actions.addProject(body), 201);
    return true;
  }

  const projectDeploymentParams = matchApiRoute(
    PROJECT_ROUTES.setupDeployment,
    method,
    url.pathname,
  );
  if (projectDeploymentParams) {
    const body = await readRouteJson(PROJECT_ROUTES.setupDeployment, request);
    sendJson(response, await actions.setupDeployment(projectDeploymentParams.projectId, body), 201);
    return true;
  }

  return false;
}
