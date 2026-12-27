import type { ClaudeSessionDiscoverySnapshot, SessionRecord } from "@agent-canvas/shared";
import { jsonRequest } from "./client-request";

export const sessionDiscoveryApi = {
  list: () => jsonRequest<ClaudeSessionDiscoverySnapshot>("/api/session-discovery"),
  refresh: () =>
    jsonRequest<ClaudeSessionDiscoverySnapshot>("/api/session-discovery/refresh", {
      method: "POST",
    }),
  adopt: (id: string) =>
    jsonRequest<{ session: SessionRecord }>(
      `/api/session-discovery/${encodeURIComponent(id)}/adopt`,
      { method: "POST" },
    ),
};
