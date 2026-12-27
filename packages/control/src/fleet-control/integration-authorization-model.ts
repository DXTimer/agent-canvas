import type {
  IntegrationAuthorizationBindingRecord,
  IntegrationAuthorizationRequestRecord,
} from "@agent-canvas/shared";

export function fulfilledAuthorizationTarget(
  request: IntegrationAuthorizationRequestRecord,
  bindings: IntegrationAuthorizationBindingRecord[],
) {
  if (request.state !== "fulfilled") {
    throw new Error("The authorization has not been fulfilled.");
  }
  const requirementIds = new Set(request.requirementIds);
  const relevant = bindings.filter((binding) => requirementIds.has(binding.requirementId));
  if (new Set(relevant.map((binding) => binding.requirementId)).size !== requirementIds.size) {
    throw new Error("The fulfilled authorization has incomplete credential bindings on this host.");
  }
  const instanceIds = new Set(relevant.map((binding) => binding.integrationInstanceId));
  if (instanceIds.size !== 1) {
    throw new Error("The fulfilled authorization bindings do not belong to one integration.");
  }
  return {
    instanceId: [...instanceIds][0]!,
    active: relevant.every((binding) => binding.state === "active"),
  };
}
