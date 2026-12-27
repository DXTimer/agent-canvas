import { defineRoute } from "./api-routes";
import type {
  BindWorkflowHeraldSourceRequest,
  BindWorkflowHeraldSourceResponse,
  BootstrapWorkflowHeraldSourceRequest,
  SetWorkflowHeraldSourceStatusRequest,
  UpdateWorkflowHeraldSourceConfigRequest,
  WorkflowHeraldSourceResponse,
  WorkflowHeraldSourcesResponse,
} from "./workflow-herald-management";

export const WORKFLOW_HERALD_ROUTES = {
  bootstrap: defineRoute<
    void,
    void,
    BootstrapWorkflowHeraldSourceRequest,
    WorkflowHeraldSourceResponse
  >("POST", "/api/workflows/external-triggers/sources/bootstrap"),
  listSources: defineRoute<void, void, void, WorkflowHeraldSourcesResponse>(
    "GET",
    "/api/workflows/external-triggers/sources",
  ),
  getSource: defineRoute<{ sourceId: string }, void, void, WorkflowHeraldSourceResponse>(
    "GET",
    "/api/workflows/external-triggers/sources/:sourceId",
  ),
  updateConfig: defineRoute<
    { sourceId: string },
    void,
    UpdateWorkflowHeraldSourceConfigRequest,
    WorkflowHeraldSourceResponse
  >("PATCH", "/api/workflows/external-triggers/sources/:sourceId/config"),
  check: defineRoute<{ sourceId: string }, void, void, WorkflowHeraldSourceResponse>(
    "POST",
    "/api/workflows/external-triggers/sources/:sourceId/check",
  ),
  setStatus: defineRoute<
    { sourceId: string },
    void,
    SetWorkflowHeraldSourceStatusRequest,
    WorkflowHeraldSourceResponse
  >("POST", "/api/workflows/external-triggers/sources/:sourceId/status"),
  bind: defineRoute<
    { sourceId: string },
    void,
    BindWorkflowHeraldSourceRequest,
    BindWorkflowHeraldSourceResponse
  >("POST", "/api/workflows/external-triggers/sources/:sourceId/bindings"),
} as const;
