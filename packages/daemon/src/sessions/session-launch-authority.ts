import type { StartSessionRequest } from "@agent-canvas/shared";
import { httpError } from "../http";

/** Process-local proof that a session request came from the durable launch queue. */
export const DAEMON_SESSION_LAUNCH_AUTHORITY = Symbol("daemon-session-launch-authority");

export type DaemonSessionLaunchAuthority = typeof DAEMON_SESSION_LAUNCH_AUTHORITY;

export type DaemonOwnedSessionLaunchOptions = {
  reservedSessionId?: string;
  daemonLaunchAuthority?: DaemonSessionLaunchAuthority;
};

export function assertDaemonOwnedSessionLaunchRequest(
  request: StartSessionRequest,
  options: DaemonOwnedSessionLaunchOptions,
) {
  if (!request.reservedSessionId && !request.workflowExtraction && !request.workflowAuthoring)
    return;
  if (options.daemonLaunchAuthority !== DAEMON_SESSION_LAUNCH_AUTHORITY) {
    throw httpError(
      400,
      "Session launch reservations and workflow authoring purpose are daemon-owned.",
    );
  }
  if (!request.reservedSessionId || options.reservedSessionId !== request.reservedSessionId) {
    throw httpError(409, "Session launch reservation does not match the durable queue authority.");
  }
}
