/**
 * Names the wake-up that is churning the tab's heap.
 *
 * Every store change funnels through one listener flush, and everything the app
 * derives from the snapshot is rebuilt inside it. When that derivation is not
 * proportional to what actually changed, the tab allocates megabytes per tick —
 * measured at 2.65 MB per wake-up at ~7 wake-ups/sec, roughly a gigabyte a
 * minute, on a tab that was only watching. Nothing leaked; the heap simply
 * sawtoothed between 50 and 160 MB forever, which is enough for Safari to
 * reclaim the tab out from under you.
 *
 * That is invisible from the outside: a CPU profile shows the main thread ~11%
 * busy (allocating is cheap, collecting is what hurts), and a heap snapshot
 * shows nothing retained. The only direct signal is allocation across the flush
 * itself, which is what this measures.
 *
 * Dev-only, and quiet by default: it warns once per cooldown when a single
 * wake-up exceeds the threshold, so a healthy app prints nothing at all.
 *
 * Chrome/Chromium only — `performance.memory` is non-standard and absent in
 * Safari and Firefox, where this degrades to running the flush untouched. Since
 * the app is often used in Safari, reach for Chrome when investigating this.
 */

const DEFAULT_THRESHOLD_BYTES = 1_048_576;
const COOLDOWN_MS = 10_000;

type PerformanceMemory = { usedJSHeapSize: number };

function heapUsed(): number | undefined {
  const memory = (performance as unknown as { memory?: PerformanceMemory }).memory;
  return memory ? memory.usedJSHeapSize : undefined;
}

let lastWarnedAt = 0;

export type EmitCostSpan = { calls: number; bytes: number };
export type EmitCostTotals = {
  flushes: number;
  bytes: number;
  /** Named sub-windows inside a flush. Nested spans double-count by design: the
   *  flush total is the denominator, and a span is a share of it. */
  spans: Record<string, EmitCostSpan>;
  /** SSE deltas by kind, to tell "one session is streaming" from "everything is
   *  being replaced by a refetch" — the two produce identical cache misses. */
  deltas: Record<string, number>;
  /** Whole-snapshot replacements, which invalidate every derivation at once,
   *  counted by what triggered them. */
  bootstraps: number;
  bootstrapCauses: Record<string, number>;
  /** Wall-clock of the most recent reloads, newest last, so a regular cadence
   *  can be matched against a specific timer rather than guessed at. */
  bootstrapAt: number[];
};

/**
 * Cumulative totals, exposed for ad-hoc measurement from the console:
 *
 *   const a = structuredClone(__emitCost); // wait; then compare
 *   ((__emitCost.bytes - a.bytes) / 1048576 / (__emitCost.flushes - a.flushes))
 *
 * Compare BYTES PER WAKE-UP, never MB per wall-clock minute: Chrome throttles
 * timers ~10x in an unfocused window, so the rate moves when the tick rate does
 * and the ratio does not.
 */
export const emitCostTotals: EmitCostTotals = {
  flushes: 0,
  bytes: 0,
  spans: {},
  deltas: {},
  bootstraps: 0,
  bootstrapCauses: {},
  bootstrapAt: [],
};

/**
 * Attributes one named sub-window of a flush.
 *
 * Counters are numeric and the label is a caller-side constant, so the
 * instrument allocates nothing per call — which matters more here than usual: a
 * previous attempt at this built a per-miss string on every miss and inflated
 * the very measurement it was taking.
 */
export function measureSpan<T>(label: string, run: () => T): T {
  const before = import.meta.env.DEV ? heapUsed() : undefined;
  if (before === undefined) return run();
  try {
    return run();
  } finally {
    const after = heapUsed();
    const delta = after === undefined ? 0 : after - before;
    let span = emitCostTotals.spans[label];
    if (!span) {
      span = { calls: 0, bytes: 0 };
      emitCostTotals.spans[label] = span;
    }
    span.calls += 1;
    if (delta > 0) span.bytes += delta;
  }
}

/** Counts an SSE delta by kind. Dev-only; a no-op in a production build. */
export function countDelta(kind: string): void {
  if (!import.meta.env.DEV) return;
  emitCostTotals.deltas[kind] = (emitCostTotals.deltas[kind] ?? 0) + 1;
}

/** Counts a whole-snapshot replacement (bootstrap / refetch), by trigger. */
export function countBootstrap(cause = "unknown"): void {
  if (!import.meta.env.DEV) return;
  emitCostTotals.bootstraps += 1;
  emitCostTotals.bootstrapCauses[cause] = (emitCostTotals.bootstrapCauses[cause] ?? 0) + 1;
  emitCostTotals.bootstrapAt.push(Date.now());
  if (emitCostTotals.bootstrapAt.length > 50) emitCostTotals.bootstrapAt.shift();
}

/**
 * Runs `flush`, and in dev accounts for what it allocated.
 *
 * The measurement is deliberately naive — one heap reading either side — because
 * anything cleverer would itself allocate inside the window it is measuring. A
 * GC landing mid-flush shows up as a negative delta, which is discarded rather
 * than clamped to zero so it cannot be mistaken for a free tick.
 */
export function withEmitCostAccounting(flush: () => void, thresholdBytes?: number): void {
  const before = import.meta.env.DEV ? heapUsed() : undefined;
  if (before === undefined) {
    flush();
    return;
  }
  try {
    flush();
  } finally {
    const after = heapUsed();
    const delta = after === undefined ? 0 : after - before;
    if (delta > 0) {
      emitCostTotals.flushes += 1;
      emitCostTotals.bytes += delta;
      const threshold = thresholdBytes ?? DEFAULT_THRESHOLD_BYTES;
      const now = Date.now();
      if (delta >= threshold && now - lastWarnedAt >= COOLDOWN_MS) {
        lastWarnedAt = now;
        console.warn(
          `[emit-cost] one store wake-up allocated ${(delta / 1_048_576).toFixed(1)} MB. ` +
            `Something in the subscriber path is rebuilding more than the delta changed — ` +
            `see fleet-store-selectors.ts. Totals: globalThis.__emitCost`,
        );
      }
    }
  }
}

if (import.meta.env.DEV) {
  (globalThis as unknown as { __emitCost?: EmitCostTotals }).__emitCost = emitCostTotals;
}
