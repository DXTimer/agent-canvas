import type { CodexRuntimeAction } from "@agent-canvas/shared";
import { CODEX_RUNTIME_ROUTES } from "@agent-canvas/shared/api-routes";
import { routeRequest } from "./client-request";

export function codexRuntimeClient(hostId: string) {
  return {
    state: () => routeRequest(CODEX_RUNTIME_ROUTES.state, { query: { hostId }, init: { cache: "no-store" } }),
    act: (body: CodexRuntimeAction) => routeRequest(CODEX_RUNTIME_ROUTES.action, { query: { hostId }, body }),
  };
}
