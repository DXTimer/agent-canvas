import { AsyncLocalStorage } from "node:async_hooks";

/** Created after signature and membership verification, never from browser input. */
export type DeploymentActor =
  | { memberId: string; deviceId: string; source?: "daemon" }
  | { memberId: string; source: "browser"; browserSessionId: string; deviceId?: never };
export const deploymentActor = new AsyncLocalStorage<DeploymentActor>();
export function forwardedMemberId() {
  return deploymentActor.getStore()?.memberId;
}
