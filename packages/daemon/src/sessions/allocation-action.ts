import type {
  RuntimeAdapter,
  SessionAllocationRequest,
  SessionAllocationResponse,
  SessionLaunchProgressReport,
  SessionRecord,
} from "@agent-canvas/shared";
import { httpError } from "../http";

type SessionAllocationOptions = {
  /** The local sessions table — the only store that can answer "do I own this id?". */
  getSession: (sessionId: string) => SessionRecord | undefined;
  /** Progress for a create executing in this process right now, if any. */
  getInFlight: (reservedSessionId: string) => SessionLaunchProgressReport | undefined;
  /** Throws when this host is read-only for the caller. */
  assertLocalWritable: (action: string) => void;
  /** Throws when this host does not permit the requested runtime. */
  assertRuntimeAllowed: (adapter: RuntimeAdapter) => void;
  /** False when the adapter exists in the protocol but has no implementation here. */
  runtimeImplemented: (adapter: RuntimeAdapter) => boolean;
};

/**
 * Answer whether this host can still allocate a reserved session id.
 *
 * The launch queue reuses one `reservedSessionId` for every attempt of a launch.
 * Nothing in the create path looks at that id until the very end — context
 * resolution, provider naming and a full `wt` provisioning run all happen first
 * — so a retry against a host that already inserted the session burns minutes of
 * work and then dies on `UNIQUE constraint failed: sessions.id`, which carries no
 * HTTP status and reaches the operator as a bare 500.
 *
 * Asking first turns that into an answer: the id is free, the host already owns a
 * session under it (adopt that one), or the host refuses and says why.
 */
export function createSessionAllocationAction({
  getSession,
  getInFlight,
  assertLocalWritable,
  assertRuntimeAllowed,
  runtimeImplemented,
}: SessionAllocationOptions) {
  return (request: SessionAllocationRequest): SessionAllocationResponse => {
    const reservedSessionId = request.reservedSessionId?.trim();
    if (!reservedSessionId) {
      throw httpError(400, "reservedSessionId is required.");
    }
    if (!request.runtimeAdapter) {
      throw httpError(400, "runtimeAdapter is required.");
    }

    // A create running right now outranks everything else: it is the answer a
    // caller waiting on this id needs, and the session row does not exist until
    // that create is nearly finished.
    const running = getInFlight(reservedSessionId);
    if (running) {
      return {
        verdict: "in_progress",
        progress: running,
        reason: `A session launch for ${reservedSessionId} is running on this host (${running.phase}).`,
      };
    }

    // Occupancy next: an id this host already owns is the answer regardless of
    // current policy, because the caller's next move is to adopt that session
    // rather than to start anything new.
    const existing = getSession(reservedSessionId);
    if (existing) {
      return {
        verdict: "occupied",
        session: existing,
        reason: `This host already owns session ${reservedSessionId} (${existing.status}).`,
      };
    }

    // The same gates the create path applies, hoisted ahead of the expensive work
    // so a refusal costs one round trip instead of a whole provisioning run.
    try {
      assertLocalWritable("Session start");
    } catch (error) {
      return { verdict: "refused", reason: allocationReason(error) };
    }
    if (!runtimeImplemented(request.runtimeAdapter)) {
      return {
        verdict: "refused",
        reason: `Runtime adapter is not implemented yet: ${request.runtimeAdapter}`,
      };
    }
    try {
      assertRuntimeAllowed(request.runtimeAdapter);
    } catch (error) {
      return { verdict: "refused", reason: allocationReason(error) };
    }

    return { verdict: "available" };
  };
}

function allocationReason(error: unknown) {
  if (error instanceof Error && error.message) return error.message;
  return "This host declined the session allocation.";
}
