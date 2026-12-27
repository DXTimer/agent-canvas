import type { IncomingMessage, ServerResponse } from "node:http";
import { httpError, sendJson } from "../http";
import type { BrowserTargetCatalog } from "./browser-target-catalog";

export const WORKFLOW_BROWSER_TARGET_CATALOG_PATH = "/api/workflow-browser-targets";

export function isWorkflowBrowserTargetCatalogRequestPath(pathname: string) {
  return pathname === WORKFLOW_BROWSER_TARGET_CATALOG_PATH;
}

export async function handleWorkflowBrowserTargetCatalogHttpRoute(input: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  catalog: BrowserTargetCatalog;
}) {
  if (!isWorkflowBrowserTargetCatalogRequestPath(input.url.pathname)) return false;
  if (input.request.method !== "GET") {
    throw httpError(
      404,
      `No workflow browser target catalog route for ${input.request.method} ${input.url.pathname}.`,
    );
  }
  if ([...input.url.searchParams.keys()].length > 0) {
    throw httpError(400, "Workflow browser target catalog does not accept query parameters.");
  }
  sendJson(input.response, await input.catalog.list());
  return true;
}
