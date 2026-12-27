import type { IncomingMessage, ServerResponse } from "node:http";
import type { FilesystemContextRecord } from "@agent-canvas/shared";
import { httpError, sendJson } from "../http";
import { WORKFLOW_EXTERNAL_EVENT_CATALOG_ROUTES } from "../../../shared/src/api-routes-workflow-external-events";
import {
  buildWorkflowExternalEventCatalog,
  type WorkflowExternalEventCatalogHost,
} from "../../../shared/src/workflow-external-event-catalog";
import {
  listGitHubExternalEventCatalogCandidates,
  type GitHubExternalEventCatalogSource,
} from "./github-external-event-catalog";

export type WorkflowExternalEventCatalogReadSource = Omit<
  GitHubExternalEventCatalogSource,
  "hostId" | "listContexts"
> & {
  host: WorkflowExternalEventCatalogHost;
  listContexts: () => readonly FilesystemContextRecord[];
  contextAvailable: (context: FilesystemContextRecord) => boolean;
};

/**
 * Compose the authoring catalog only from installed contracts and public server
 * metadata. Credential brokers and provider clients are intentionally absent.
 */
export function createWorkflowExternalEventCatalogReadService(
  source: WorkflowExternalEventCatalogReadSource,
) {
  return {
    catalog() {
      const contexts = source.listContexts();
      const integrations = listGitHubExternalEventCatalogCandidates({
        ...source,
        hostId: source.host.hostId,
        listContexts: () => contexts,
      });
      return buildWorkflowExternalEventCatalog({
        eventContracts: source.eventContracts,
        integrations,
        hosts: [source.host],
        contexts: contexts.map((context) => ({
          contextId: context.id,
          hostId: context.hostId,
          label: context.label,
          available: source.contextAvailable(context),
        })),
      });
    },
  };
}

export type WorkflowExternalEventCatalogReadService = ReturnType<
  typeof createWorkflowExternalEventCatalogReadService
>;

export async function handleWorkflowExternalEventCatalogHttpRoute({
  request,
  response,
  url,
  service,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  service: WorkflowExternalEventCatalogReadService;
}): Promise<boolean> {
  const route = WORKFLOW_EXTERNAL_EVENT_CATALOG_ROUTES.catalog;
  if (url.pathname !== route.path) return false;
  if (request.method !== route.method) {
    throw httpError(405, "The workflow external-event catalog requires GET.");
  }
  if ([...url.searchParams].length !== 0) {
    throw httpError(400, "The workflow external-event catalog does not accept query parameters.");
  }
  sendJson(response, service.catalog());
  return true;
}
