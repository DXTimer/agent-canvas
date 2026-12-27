import { expect, test } from "bun:test";
import {
  bucketLabels,
  EVENT_LOOP_SAMPLE_MS,
  startEventLoopStallLog,
  type EventLoopStallTotals,
} from "./event-loop-stall-log";

// A fake loop: `tick(ms)` advances the clock by that much and fires the sampler
// once, so `ms - SAMPLE_MS` is the drift the sampler should attribute to a
// stall. Real timers are never used, so these are deterministic.
function harness(stallMs?: number) {
  let clock = 0;
  let fire: (() => void) | undefined;
  const stalls: number[] = [];
  const reports: Array<{ summary: string; totals: EventLoopStallTotals }> = [];
  const log = startEventLoopStallLog({
    stallMs,
    now: () => clock,
    onStall: (ms) => stalls.push(ms),
    onReport: (summary, totals) => reports.push({ summary, totals: { ...totals } }),
    timers: {
      setInterval: ((cb: () => void) => {
        fire = cb;
        return { unref() {} } as unknown as ReturnType<typeof setInterval>;
      }) as unknown as typeof setInterval,
      clearInterval: (() => {
        fire = undefined;
      }) as unknown as typeof clearInterval,
    },
  });
  return {
    log,
    stalls,
    reports,
    /** Advance the clock by `ms` and let the sampler observe it. */
    tick(ms: number) {
      clock += ms;
      fire?.();
    },
  };
}

test("a loop firing on schedule reports nothing", () => {
  const h = harness();
  for (let i = 0; i < 100; i += 1) h.tick(EVENT_LOOP_SAMPLE_MS);

  expect(h.log.totals.stalls).toBe(0);
  expect(h.stalls).toEqual([]);
  expect(h.reports).toEqual([]);
});

test("small jitter is not a stall", () => {
  // Scheduler noise below the threshold must not be named, or the log becomes
  // background hum and stops being read.
  const h = harness();
  for (let i = 0; i < 50; i += 1) h.tick(EVENT_LOOP_SAMPLE_MS + 5);

  expect(h.log.totals.stalls).toBe(0);
});

test("a blocked loop is measured by how late the timer was", () => {
  const h = harness();
  h.tick(EVENT_LOOP_SAMPLE_MS + 900);

  expect(h.log.totals.stalls).toBe(1);
  expect(h.log.totals.longestMs).toBe(900);
  expect(h.log.totals.blockedMs).toBe(900);
  expect(h.stalls).toEqual([900]);
});

test("stalls land in ascending buckets", () => {
  const h = harness();
  h.tick(EVENT_LOOP_SAMPLE_MS + 60); // 50-100
  h.tick(EVENT_LOOP_SAMPLE_MS + 300); // 250-500
  h.tick(EVENT_LOOP_SAMPLE_MS + 5_000); // overflow

  const labels = bucketLabels();
  expect(labels[0]).toBe("50-100ms");
  expect(labels.at(-1)).toBe("2000ms+");
  expect(h.log.totals.buckets[0]).toBe(1);
  expect(h.log.totals.buckets[2]).toBe(1);
  expect(h.log.totals.buckets.at(-1)).toBe(1);
});

test("individual stalls are rate limited but all of them are counted", () => {
  const h = harness();
  // Three stalls inside one cooldown: every one is measured, one is announced.
  for (let i = 0; i < 3; i += 1) h.tick(EVENT_LOOP_SAMPLE_MS + 200);

  expect(h.log.totals.stalls).toBe(3);
  expect(h.log.totals.blockedMs).toBe(600);
  expect(h.stalls.length).toBe(1);
});

test("a clean window produces no periodic report", () => {
  const h = harness();
  // Well past the report interval, entirely healthy.
  for (let i = 0; i < 2_000; i += 1) h.tick(EVENT_LOOP_SAMPLE_MS);

  expect(h.reports).toEqual([]);
});

test("a window with stalls reports once and then starts clean", () => {
  const h = harness();
  h.tick(EVENT_LOOP_SAMPLE_MS + 400);
  for (let i = 0; i < 1_500; i += 1) h.tick(EVENT_LOOP_SAMPLE_MS);

  expect(h.reports.length).toBe(1);
  expect(h.reports[0]?.totals.stalls).toBe(1);
  expect(h.reports[0]?.summary).toContain("longest 400ms");

  // The window resets; the cumulative total does not.
  for (let i = 0; i < 1_500; i += 1) h.tick(EVENT_LOOP_SAMPLE_MS);
  expect(h.reports.length).toBe(1);
  expect(h.log.totals.stalls).toBe(1);
});

test("stopping ends sampling", () => {
  const h = harness();
  h.log.stop();
  h.tick(EVENT_LOOP_SAMPLE_MS + 900);

  expect(h.log.totals.stalls).toBe(0);
});
