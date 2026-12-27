import type { ClaudeSubscriptionsAction, ClaudeSubscriptionsState } from "@agent-canvas/shared";
import { jsonRequest } from "./client-request";

export function claudeSubscriptionsClient(hostId: string) {
  const url = `/api/claude-subscriptions?${new URLSearchParams({ hostId })}`;
  return {
    state: () => jsonRequest<ClaudeSubscriptionsState>(url, { cache: "no-store" }),
    act: (action: ClaudeSubscriptionsAction) => jsonRequest<ClaudeSubscriptionsState>(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(action),
    }),
  };
}
