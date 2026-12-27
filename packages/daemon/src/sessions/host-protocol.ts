import type { HostRecord } from "@agent-canvas/shared";
import { httpError } from "../http";
/** Missing capability is an old owner, not implicit support for a write protocol. */
export function assertHostProtocol(
  host: HostRecord,
  capability:
    | "coding.conversation.v1"
    | "coding.review.v1"
    | "provider.setup.v1"
    | "coding.runtime-events.v2",
): void {
  const advertised = host.capabilities?.find((item) => item.id === capability);
  if (
    !advertised?.available ||
    !advertised.values?.includes(capability.endsWith(".v2") ? "2" : "1")
  )
    throw httpError(
      409,
      `The owning host does not advertise ${capability}. Update that daemon before using this feature.`,
    );
}
