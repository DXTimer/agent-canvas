import { defineRoute } from "./api-routes";
import type { CodexRuntimeAction, CodexRuntimeState } from "./codex-runtime";
export const CODEX_RUNTIME_ROUTES = {
  state: defineRoute<void, { hostId?: string }, void, CodexRuntimeState>(
    "GET",
    "/api/codex-runtime",
  ),
  action: defineRoute<void, { hostId?: string }, CodexRuntimeAction, CodexRuntimeState>(
    "POST",
    "/api/codex-runtime",
  ),
};
