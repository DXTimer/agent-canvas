import { defineRoute } from "./api-routes";
import type { WorkflowExternalEventCatalogResponse } from "./workflow-external-event-catalog";

export const WORKFLOW_EXTERNAL_EVENT_CATALOG_ROUTES = {
  catalog: defineRoute<void, void, void, WorkflowExternalEventCatalogResponse>(
    "GET",
    "/api/workflow-external-event-catalog",
  ),
} as const;
