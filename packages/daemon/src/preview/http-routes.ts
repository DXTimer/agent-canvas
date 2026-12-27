import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  DestroyPreviewEnvironmentResponse,
  PreviewEnvironmentListResponse,
  PreviewEnvironmentResponse,
} from "@agent-canvas/shared";
import { matchApiRoute, PREVIEW_ROUTES } from "@agent-canvas/shared/api-routes";
import { sendJson } from "../http";

type PreviewHttpRouteActions = {
  getContextPreview: (contextId: string) => Promise<PreviewEnvironmentResponse>;
  listPreviews: () => Promise<PreviewEnvironmentListResponse>;
  destroyPreview: (penvId: string) => Promise<DestroyPreviewEnvironmentResponse>;
};

export async function handlePreviewHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: PreviewHttpRouteActions;
}) {
  const method = request.method ?? "";

  const contextPreview = matchApiRoute(PREVIEW_ROUTES.getContextPreview, method, url.pathname);
  if (contextPreview) {
    sendJson(response, await actions.getContextPreview(contextPreview.contextId));
    return true;
  }

  if (matchApiRoute(PREVIEW_ROUTES.listPreviews, method, url.pathname)) {
    sendJson(response, await actions.listPreviews());
    return true;
  }

  const destroy = matchApiRoute(PREVIEW_ROUTES.destroyPreview, method, url.pathname);
  if (destroy) {
    sendJson(response, await actions.destroyPreview(destroy.penvId));
    return true;
  }

  return false;
}
