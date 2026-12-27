import { HOST_HEARTBEAT_MS } from "@agent-canvas/shared";

export type StartupSchedulerTimers = {
  setInterval: typeof setInterval;
  setTimeout: typeof setTimeout;
  clearInterval: typeof clearInterval;
  clearTimeout: typeof clearTimeout;
};

export type StartupSchedulerIntervals = Partial<
  Record<
    "heartbeatMs" | "contextCleanupMs" | "oauthRefreshMs" | "retentionMs" | "deferredStartupMs",
    number
  >
>;

export type StartupSchedulerDeps = {
  heartbeat(): void | Promise<void>;
  cleanupExpiredContextMaterializations(): Promise<unknown>;
  refreshDueOAuthBindings(): Promise<unknown>;
  runExternalDataRetention(): Promise<unknown>;
  deferredStartupReconciliation(): Promise<void>;
  log?: (message: string, error?: unknown) => void;
  intervals?: StartupSchedulerIntervals;
  timers?: StartupSchedulerTimers;
};

const defaultTimers: StartupSchedulerTimers = {
  setInterval,
  setTimeout,
  clearInterval,
  clearTimeout,
};

/**
 * Owns every recurring/deferred timer the daemon starts once the HTTP server
 * is listening: heartbeat, context-materialization cleanup, OAuth binding
 * refresh, external-data retention, and the one-shot deferred startup
 * reconciliation. `start()` fires the eager kickoffs (OAuth refresh and
 * retention run once immediately, matching the pre-extraction behavior),
 * registers every interval/timeout, `.unref()`s each handle so the timers
 * never pin the event loop open on their own (the live server socket is what
 * keeps the process alive), and attaches a catch handler to every voided
 * promise. `stop()` clears every timer it registered.
 */
export function createStartupScheduler(deps: StartupSchedulerDeps): {
  start(): void;
  stop(): void;
} {
  const timers = deps.timers ?? defaultTimers;
  const log = deps.log ?? ((message: string, error?: unknown) => console.error(message, error));
  const intervals = deps.intervals ?? {};
  const heartbeatMs = intervals.heartbeatMs ?? HOST_HEARTBEAT_MS;
  const contextCleanupMs = intervals.contextCleanupMs ?? 60_000;
  const oauthRefreshMs = intervals.oauthRefreshMs ?? 60_000;
  const retentionMs = intervals.retentionMs ?? 24 * 60 * 60_000;
  const deferredStartupMs = intervals.deferredStartupMs ?? 1_000;

  const handles: Array<
    ReturnType<typeof timers.setInterval> | ReturnType<typeof timers.setTimeout>
  > = [];

  const runOAuthRefresh = () => {
    void deps
      .refreshDueOAuthBindings()
      .catch((error) => log("OAuth authorization refresh reconciliation failed.", error));
  };

  const runRetention = () => {
    void deps
      .runExternalDataRetention()
      .catch((error) => log("External data retention failed.", error));
  };

  const runContextCleanup = () => {
    void deps
      .cleanupExpiredContextMaterializations()
      .catch((error) => log("External context cleanup failed.", error));
  };

  function start(): void {
    const heartbeatTimer = timers.setInterval(() => {
      try {
        void Promise.resolve(deps.heartbeat()).catch((error) => log("Heartbeat failed.", error));
      } catch (error) {
        log("Heartbeat failed.", error);
      }
    }, heartbeatMs);
    heartbeatTimer.unref?.();
    handles.push(heartbeatTimer);

    const contextCleanupTimer = timers.setInterval(runContextCleanup, contextCleanupMs);
    contextCleanupTimer.unref?.();
    handles.push(contextCleanupTimer);

    // Eager kickoff, in addition to the recurring schedule below.
    runOAuthRefresh();
    const oauthTimer = timers.setInterval(runOAuthRefresh, oauthRefreshMs);
    oauthTimer.unref?.();
    handles.push(oauthTimer);

    // Eager kickoff, in addition to the recurring schedule below.
    runRetention();
    const retentionTimer = timers.setInterval(runRetention, retentionMs);
    retentionTimer.unref?.();
    handles.push(retentionTimer);

    const deferredTimer = timers.setTimeout(() => {
      void deps
        .deferredStartupReconciliation()
        .catch((error) => log("External data startup reconciliation failed.", error));
    }, deferredStartupMs);
    deferredTimer.unref?.();
    handles.push(deferredTimer);
  }

  function stop(): void {
    for (const handle of handles) {
      timers.clearInterval(handle as ReturnType<typeof timers.setInterval>);
      timers.clearTimeout(handle as ReturnType<typeof timers.setTimeout>);
    }
    handles.length = 0;
  }

  return { start, stop };
}
