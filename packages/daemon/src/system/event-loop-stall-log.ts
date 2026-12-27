/**
 * Measures the thing the user actually feels.
 *
 * Every terminal WebSocket, every SSE delta and every HTTP response is served
 * from one thread. When that thread is busy, keystrokes are not read and PTY
 * output is not forwarded — so "the terminal lags" and "the event loop stalled"
 * are the same sentence. Query timings and CPU profiles are proxies for it; this
 * is the quantity itself.
 *
 * It works by drift. A timer asked to fire every `SAMPLE_MS` can only be late,
 * and it is late by however long the loop was blocked when its turn came. That
 * makes the measurement independent of what did the blocking — SQLite, a
 * synchronous spawn, JSON serialization of a large response, or something not
 * yet suspected — which is the property that matters, because every time this
 * codebase has been profiled the cause has been somewhere other than expected.
 *
 * Quiet by default. A healthy daemon logs nothing at all: individual stalls are
 * reported only past the threshold and behind a cooldown, and the periodic
 * summary is skipped entirely when the window was clean.
 */

import { cpus, freemem, loadavg, totalmem } from "node:os";

const SAMPLE_MS = 50;
/** Below this, drift is scheduler noise rather than a stall worth naming. */
const STALL_MS = 50;
const REPORT_MS = 60_000;
const COOLDOWN_MS = 10_000;

/** Upper bounds, ascending; the last bucket is unbounded. */
const BUCKET_BOUNDS_MS = [100, 250, 500, 1_000, 2_000];

export type EventLoopStallTotals = {
  /** Stalls at or above STALL_MS. */
  stalls: number;
  /** Milliseconds lost to them, so a few long stalls can be told from many short. */
  blockedMs: number;
  longestMs: number;
  /** Counts per bucket, aligned with `bucketLabels()`. */
  buckets: number[];
};

export function bucketLabels(): string[] {
  return BUCKET_BOUNDS_MS.map((bound, index) => {
    const lower = index === 0 ? STALL_MS : BUCKET_BOUNDS_MS[index - 1];
    return `${lower}-${bound}ms`;
  }).concat(`${BUCKET_BOUNDS_MS[BUCKET_BOUNDS_MS.length - 1]}ms+`);
}

function emptyTotals(): EventLoopStallTotals {
  return {
    stalls: 0,
    blockedMs: 0,
    longestMs: 0,
    buckets: BUCKET_BOUNDS_MS.map(() => 0).concat(0),
  };
}

function record(totals: EventLoopStallTotals, stallMs: number) {
  totals.stalls += 1;
  totals.blockedMs += stallMs;
  totals.longestMs = Math.max(totals.longestMs, stallMs);
  const index = BUCKET_BOUNDS_MS.findIndex((bound) => stallMs < bound);
  totals.buckets[index === -1 ? BUCKET_BOUNDS_MS.length : index] += 1;
}

/**
 * What the machine was doing while the window was measured.
 *
 * A stall figure is only interpretable next to this. A box deep in swap turns
 * every page fault into a disk read, so the same daemon reports wildly
 * different stalls on a loaded machine and an idle one — and a report without
 * that context invites blaming the code for the machine, or the machine for the
 * code. Attaching it means the number can never be quoted without its caveat.
 */
function machineState() {
  const cpuCount = Math.max(1, cpus().length);
  const load = loadavg()[0] ?? 0;
  const total = totalmem();
  const used = total - freemem();
  const memoryPercent = total > 0 ? Math.round((used / total) * 100) : 0;
  return `load ${load.toFixed(1)}/${cpuCount}, memory ${memoryPercent}%`;
}

function summarize(totals: EventLoopStallTotals, windowMs: number) {
  const labels = bucketLabels();
  const histogram = totals.buckets
    .map((count, index) => (count ? `${labels[index]}=${count}` : ""))
    .filter(Boolean)
    .join(" ");
  const share = ((totals.blockedMs / windowMs) * 100).toFixed(1);
  return (
    `${totals.stalls} stalls, ${(totals.blockedMs / 1000).toFixed(1)}s blocked ` +
    `(${share}% of ${(windowMs / 1000).toFixed(0)}s), longest ${totals.longestMs.toFixed(0)}ms  ${histogram}` +
    `\n        machine at report time: ${machineState()}`
  );
}

export type StallLogTimers = {
  setInterval: typeof setInterval;
  clearInterval: typeof clearInterval;
};

/**
 * Starts sampling. Returns cumulative totals (live, for tests and ad-hoc reads)
 * and a `stop`.
 */
export function startEventLoopStallLog(
  options: {
    timers?: StallLogTimers;
    now?: () => number;
    stallMs?: number;
    onStall?: (stallMs: number) => void;
    onReport?: (summary: string, totals: EventLoopStallTotals) => void;
  } = {},
) {
  const timers = options.timers ?? { setInterval, clearInterval };
  const now = options.now ?? (() => performance.now());
  const stallMs = options.stallMs ?? STALL_MS;
  const onStall =
    options.onStall ??
    ((stall: number) =>
      console.error(
        `[stall] main thread blocked ${stall.toFixed(0)}ms — no keystroke was read and no PTY ` +
          `output was forwarded for that long. Totals every ${REPORT_MS / 1000}s.`,
      ));
  const onReport = options.onReport ?? ((summary: string) => console.error(`[stall] ${summary}`));

  const total = emptyTotals();
  let window = emptyTotals();
  let last = now();
  let windowStartedAt = last;
  let lastWarnedAt = -Infinity;

  const sample = timers.setInterval(() => {
    const at = now();
    // Late by however long the loop was blocked when this callback's turn came.
    const drift = at - last - SAMPLE_MS;
    last = at;
    if (drift >= stallMs) {
      record(total, drift);
      record(window, drift);
      if (at - lastWarnedAt >= COOLDOWN_MS) {
        lastWarnedAt = at;
        onStall(drift);
      }
    }
    if (at - windowStartedAt >= REPORT_MS) {
      // Silent when the window was clean, which is the point.
      if (window.stalls > 0) onReport(summarize(window, at - windowStartedAt), window);
      window = emptyTotals();
      windowStartedAt = at;
    }
  }, SAMPLE_MS);
  sample.unref?.();

  return {
    totals: total,
    summary: () => summarize(total, now() - windowStartedAt),
    stop() {
      timers.clearInterval(sample);
    },
  };
}

export const EVENT_LOOP_SAMPLE_MS = SAMPLE_MS;
export const EVENT_LOOP_STALL_MS = STALL_MS;
