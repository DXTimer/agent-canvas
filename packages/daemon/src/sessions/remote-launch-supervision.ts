import type { SessionAllocationResponse } from "@agent-canvas/shared";
import { httpError } from "../http";

/** How long a healthy-but-silent remote launch may run before we call it hung. */
export const REMOTE_LAUNCH_DEADLINE_MS = 10 * 60_000;
/** How often the target is asked whether it is still working on the launch. */
export const REMOTE_LAUNCH_PROBE_INTERVAL_MS = 30_000;
/** Consecutive unanswered probes that mean the target is gone rather than busy. */
export const REMOTE_LAUNCH_UNREACHABLE_LIMIT = 3;

export type RemoteLaunchSupervisionOptions<T> = {
  /** The create request already in flight against the target. */
  create: (signal: AbortSignal) => Promise<T>;
  /** Ask the target what it is doing with this reserved id. */
  probe: (signal: AbortSignal) => Promise<SessionAllocationResponse>;
  /** Called when the target reports a phase we have not shown yet. */
  onRemoteProgress?: (progress: { phase: string; message: string }) => void;
  /** Cancellation from the caller (queue cancel, daemon shutdown). */
  signal?: AbortSignal;
  now?: () => number;
  deadlineMs?: number;
  probeIntervalMs?: number;
  unreachableLimit?: number;
  /** Injected for tests; resolves after `ms` unless `signal` aborts first. */
  delay?: (ms: number, signal: AbortSignal) => Promise<void>;
};

/**
 * Wait on a remote session create for as long as the target says it is working.
 *
 * A remote create is one long POST that does context resolution, provider naming
 * and a full `wt` provisioning run before it answers. Bounding that with a fixed
 * HTTP timeout meant picking a number that is simultaneously too short for a real
 * launch (one project's setup steps take ~38s, and the budget was 30s)
 * and too long for a target that has died, which blocks the caller for the whole
 * budget with nothing running on the other end.
 *
 * So the duration stops being the signal. Every `probeIntervalMs` the target is
 * asked what it is doing with the reserved id, and the answer decides:
 *
 *   in_progress -> still executing; keep waiting however long it takes
 *   occupied    -> finished and inserted; the response is imminent, keep waiting
 *   available   -> not running it and does not have it, so the create is dead
 *   unreachable -> gone, after `unreachableLimit` consecutive failures
 *
 * Only a target that stays reachable and keeps claiming progress it never makes
 * reaches `deadlineMs`. That is a hang, and a hang looks the same on every
 * project, which is why the deadline is one global number and not a per-project
 * budget.
 */
export async function superviseRemoteLaunch<T>({
  create,
  probe,
  onRemoteProgress,
  signal,
  now = () => Date.now(),
  deadlineMs = REMOTE_LAUNCH_DEADLINE_MS,
  probeIntervalMs = REMOTE_LAUNCH_PROBE_INTERVAL_MS,
  unreachableLimit = REMOTE_LAUNCH_UNREACHABLE_LIMIT,
  delay = sleep,
}: RemoteLaunchSupervisionOptions<T>): Promise<T> {
  const startedAt = now();
  const createControl = new AbortController();
  const stopSupervisor = new AbortController();
  const abortCreate = () => createControl.abort();
  signal?.addEventListener("abort", abortCreate, { once: true });
  if (signal?.aborted) createControl.abort();

  // Set by the supervisor when it decides the wait is over. The create is then
  // aborted, so it rejects with an AbortError that we replace with this cause —
  // the operator needs the reason, not "aborted".
  let supervisorVerdict: Error | undefined;
  let lastPhase: string | undefined;
  let unreachable = 0;

  const supervise = async () => {
    while (!stopSupervisor.signal.aborted) {
      try {
        await delay(probeIntervalMs, stopSupervisor.signal);
      } catch {
        return; // the create settled first
      }
      if (stopSupervisor.signal.aborted) return;

      if (now() - startedAt >= deadlineMs) {
        supervisorVerdict = httpError(
          504,
          `The target host was still provisioning this session after ${Math.round(
            deadlineMs / 60_000,
          )} minutes and stopped making progress.`,
        );
        abortCreate();
        return;
      }

      let answer: SessionAllocationResponse;
      try {
        answer = await probe(stopSupervisor.signal);
        unreachable = 0;
      } catch (error) {
        if (stopSupervisor.signal.aborted) return;
        unreachable += 1;
        if (unreachable >= unreachableLimit) {
          supervisorVerdict = httpError(
            504,
            `The target host stopped answering while provisioning this session (${unreachable} consecutive checks failed): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          abortCreate();
          return;
        }
        continue;
      }

      if (answer.verdict === "available") {
        // It is not running the launch and does not have the session. Whatever
        // was happening on the other end is over, and waiting out the deadline
        // would tell us nothing more.
        supervisorVerdict = httpError(
          502,
          "The target host is no longer running this session launch and has no session for it.",
        );
        abortCreate();
        return;
      }
      if (answer.verdict === "refused") {
        supervisorVerdict = httpError(
          409,
          answer.reason ?? "The target host refused the session allocation.",
        );
        abortCreate();
        return;
      }
      // `in_progress` and `occupied` both mean the far side is healthy. Surface
      // the remote phase so the operator sees real movement instead of the one
      // message the caller emitted before the request left.
      if (answer.verdict === "in_progress" && answer.progress) {
        if (answer.progress.phase !== lastPhase) {
          lastPhase = answer.progress.phase;
          onRemoteProgress?.({
            phase: answer.progress.phase,
            message: answer.progress.message,
          });
        }
      }
    }
  };

  const supervision = supervise();
  try {
    return await create(createControl.signal);
  } catch (error) {
    if (supervisorVerdict) throw supervisorVerdict;
    throw error;
  } finally {
    stopSupervisor.abort();
    signal?.removeEventListener("abort", abortCreate);
    // The supervisor never rejects, but await it so a test or a shutdown does
    // not race a probe that is still resolving.
    await supervision.catch(() => undefined);
  }
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
