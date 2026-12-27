import type { StopSessionResponse } from "@agent-canvas/shared";
import { httpError } from "../http";

/** Stop owns the lifecycle until both runtime cleanup and durable settlement finish. */
export function createSessionStopFence() {
  const pending = new Map<string, Promise<StopSessionResponse>>();
  const revisions = new Map<string, number>();
  return {
    run(sessionId: string, operation: () => Promise<StopSessionResponse>) {
      const previous = pending.get(sessionId);
      if (previous) return previous;
      revisions.set(sessionId, (revisions.get(sessionId) ?? 0) + 1);
      const result = Promise.resolve()
        .then(operation)
        .finally(() => {
          if (pending.get(sessionId) === result) pending.delete(sessionId);
        });
      pending.set(sessionId, result);
      return result;
    },
    resumeGuard(sessionId: string) {
      const revision = revisions.get(sessionId) ?? 0;
      return () => {
        if (pending.has(sessionId) || (revisions.get(sessionId) ?? 0) !== revision)
          throw httpError(
            409,
            "Session was stopped while resume was being prepared. Resume it again explicitly.",
          );
      };
    },
    assertInputAllowed(sessionId: string) {
      if (pending.has(sessionId))
        throw httpError(
          409,
          "Session stop is still being saved. Wait before resuming or sending input.",
        );
    },
  };
}
