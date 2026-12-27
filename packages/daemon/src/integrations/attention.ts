import type {
  AttentionItemRecord,
  IntegrationAuthorizationBindingRecord,
  IntegrationAuthorizationRequestRecord,
} from "@agent-canvas/shared";
import type { createDaemonAttentionActions } from "../attention/daemon-attention-actions";
import { stableId } from "../system/ids";
import type { createIntegrationCatalog } from "./catalog";

export function createIntegrationAttention({
  hostId,
  catalog,
  attention,
  now,
}: {
  hostId: string;
  catalog: ReturnType<typeof createIntegrationCatalog>;
  attention: ReturnType<typeof createDaemonAttentionActions>;
  now: () => string;
}) {
  const persistRequest = (request: IntegrationAuthorizationRequestRecord) => {
    const id = stableId(`integration-authorization-attention:${request.id}`);
    const existing = attention.listAttention().find((item) => item.id === id);
    if (request.state !== "awaiting_user") {
      if (existing?.state === "open") {
        attention.persistAttention({ ...existing, state: "resolved", resolvedAt: now() });
      }
      return;
    }
    const plan = catalog.getSetupPlan(request.setupPlanId);
    const definition = plan ? catalog.getDefinition(plan.definitionId) : undefined;
    const item: AttentionItemRecord = {
      id,
      hostId,
      type: "approval_needed",
      severity: "normal",
      title: `Authorize ${definition?.label ?? "integration"} on this host`,
      body: plan
        ? `${plan.instanceLabel} needs reviewed ${plan.authorizationProfileIds.join(", ")} authorization for ${plan.objective}.`
        : "An integration authorization request needs review on this host.",
      suggestedActions: ["Open Sources", "Review authorization", "Authorize on target host"],
      createdAt: existing?.createdAt ?? request.createdAt,
      state: "open",
    };
    attention.persistAttention(item);
  };

  const persistBinding = (binding: IntegrationAuthorizationBindingRecord) => {
    const id = stableId(`integration-binding-attention:${binding.id}`);
    const existing = attention.listAttention().find((item) => item.id === id);
    if (binding.state !== "needs_reauthentication" && binding.state !== "invalid") {
      if (existing?.state === "open") {
        attention.persistAttention({ ...existing, state: "resolved", resolvedAt: now() });
      }
      return;
    }
    const instance = catalog.getInstance(binding.integrationInstanceId);
    attention.persistAttention({
      id,
      hostId: binding.hostId,
      type: "approval_needed",
      severity: "high",
      title:
        binding.state === "needs_reauthentication"
          ? `Reconnect ${instance?.label ?? "integration"}`
          : `Fix ${instance?.label ?? "integration"} authorization`,
      body:
        binding.reauthenticationReason ??
        "Provider authorization is invalid and must be reviewed on its credential host.",
      suggestedActions: ["Open Sources", "Review least-privilege scopes", "Reauthorize"],
      createdAt: existing?.createdAt ?? now(),
      state: "open",
    });
  };

  return { persistRequest, persistBinding };
}
