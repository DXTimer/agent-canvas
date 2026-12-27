import { jsonRequest } from "./client-request";

export type WorkflowBrowserTargetCatalogEntryV1 = {
  version: 1;
  targetId: string;
  contextId: string;
  trackedHtmlPath: string;
  availability: "context_available" | "context_unavailable";
};

export type WorkflowBrowserTargetCatalogV1 = {
  version: 1;
  targets: readonly WorkflowBrowserTargetCatalogEntryV1[];
};

const WORKFLOW_BROWSER_TARGET_CATALOG_PATH = "/api/workflow-browser-targets";

/** Read-only discovery. Resolution-only URL, revision, digest, and marker data never enter control. */
export const workflowBrowserTargetsApi = {
  list: () =>
    jsonRequest<WorkflowBrowserTargetCatalogV1>(WORKFLOW_BROWSER_TARGET_CATALOG_PATH, {
      method: "GET",
      cache: "no-store",
    }),
};
