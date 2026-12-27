import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  FleetReadMeta,
  IgnoreSecretSourceResponse,
  SecretsSnapshotResponse,
} from "@agent-canvas/shared";
import { matchApiRoute, SECRETS_ROUTES } from "@agent-canvas/shared/api-routes";
import { sendJson } from "../http";
type SecretsHttpRouteActions = {
  localSecretsSnapshot(): { secrets: SecretsSnapshotResponse };
  fleetSecrets(): Promise<SecretsSnapshotResponse & FleetReadMeta>;
  ignoreSecretSource(sourceId: string): IgnoreSecretSourceResponse;
};
export async function handleSecretsHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: SecretsHttpRouteActions;
}) {
  const method = request.method ?? "";
  if (matchApiRoute(SECRETS_ROUTES.listSecrets, method, url.pathname)) {
    sendJson(
      response,
      url.searchParams.get("scope") === "local"
        ? actions.localSecretsSnapshot().secrets
        : await actions.fleetSecrets(),
    );
    return true;
  }
  const match = matchApiRoute(SECRETS_ROUTES.ignoreSecretSource, method, url.pathname);
  if (match) {
    sendJson(response, actions.ignoreSecretSource(decodeURIComponent(match.sourceId)));
    return true;
  }
  return false;
}
