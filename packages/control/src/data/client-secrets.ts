import { SECRETS_ROUTES } from "@agent-canvas/shared/api-routes";
import { routeRequest } from "./client-request";
export function loadSecrets() { return routeRequest(SECRETS_ROUTES.listSecrets, {}); }
export function ignoreSecretSource(sourceId: string) { return routeRequest(SECRETS_ROUTES.ignoreSecretSource, { params: { sourceId } }); }
