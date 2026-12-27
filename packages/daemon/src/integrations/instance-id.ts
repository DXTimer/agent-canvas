import type { IntegrationSetupPlanRecord } from "@agent-canvas/shared";
import { stableId } from "../system/ids";

export function integrationInstanceId(input: {
  definitionId: string;
  hostId: string;
  instanceLabel: string;
}) {
  return `integration-${stableId(
    `integration:${input.definitionId}:${input.hostId}:${input.instanceLabel}`,
  )}`;
}

export function integrationInstanceIdForPlan(
  plan: Pick<IntegrationSetupPlanRecord, "definitionId" | "hostId" | "instanceLabel">,
) {
  return integrationInstanceId(plan);
}
