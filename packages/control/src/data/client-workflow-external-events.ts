import {
  WORKFLOW_EXTERNAL_EVENT_CATALOG_ROUTES,
  type WorkflowExternalEventCatalogResponse,
} from "@agent-canvas/shared";
import { routeRequest } from "./client-request";

/** Read-only authoring choices; the daemon derives host and context scope. */
export const workflowExternalEventApi = {
  catalog: (): Promise<WorkflowExternalEventCatalogResponse> =>
    routeRequest(WORKFLOW_EXTERNAL_EVENT_CATALOG_ROUTES.catalog, {
      init: { cache: "no-store" },
    }),
};
