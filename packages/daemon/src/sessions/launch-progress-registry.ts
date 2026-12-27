import type { SessionLaunchProgressReport } from "@agent-canvas/shared";

/**
 * What this host is currently doing with a reserved session id.
 *
 * A remote launch is one long POST, so the caller cannot tell "still working" from
 * "died and will never answer" by waiting alone — which is why it used to give up
 * on a fixed 30s budget and call a healthy launch failed. This registry is the
 * other half of that answer: while a create is executing, the id is in here, and
 * the allocation route reports it as `in_progress`. Liveness is then a fact the
 * host states, not a duration the caller guesses from.
 *
 * In-memory on purpose. An entry means "a create is running in this process right
 * now"; a daemon restart ends every such create, so surviving one would be a lie.
 */
export function createLaunchProgressRegistry({ now }: { now: () => string }) {
  const inFlight = new Map<string, SessionLaunchProgressReport>();

  const report = (reservedSessionId: string, progress: { phase: string; message: string }) => {
    const existing = inFlight.get(reservedSessionId);
    if (!existing) return;
    inFlight.set(reservedSessionId, {
      ...existing,
      phase: progress.phase,
      message: progress.message,
      updatedAt: now(),
    });
  };

  return {
    get: (reservedSessionId: string) => inFlight.get(reservedSessionId),

    /**
     * Run a create with its progress visible to the allocation route for exactly
     * as long as it is running. The entry is removed however the work ends, so a
     * thrown create stops claiming liveness immediately rather than at a timeout.
     */
    track: async <T>(
      reservedSessionId: string | undefined,
      run: (onProgress: (progress: { phase: string; message: string }) => void) => Promise<T>,
    ): Promise<T> => {
      // Nothing to answer for: a create without a reserved id is never the
      // subject of an allocation probe.
      if (!reservedSessionId) return run(() => undefined);
      const startedAt = now();
      inFlight.set(reservedSessionId, {
        phase: "resolving_context",
        message: "Starting the session launch…",
        startedAt,
        updatedAt: startedAt,
      });
      try {
        return await run((progress) => report(reservedSessionId, progress));
      } finally {
        inFlight.delete(reservedSessionId);
      }
    },
  };
}

export type LaunchProgressRegistry = ReturnType<typeof createLaunchProgressRegistry>;
