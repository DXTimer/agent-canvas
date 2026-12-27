/**
 * React's development build emits User Timing measures containing serialized
 * prop diffs. Browsers retain those measures until explicitly cleared, even
 * when no profiler is recording. A live desktop window accumulated 3.45 million
 * entries and a 12 GB WebKit footprint in under an hour.
 *
 * Drain React's entries after observer delivery. Other observers still receive
 * them, but getEntriesByType("measure") is no longer an unbounded render log.
 * Install only in development; ordinary application timings are left alone.
 */
export function installReactPerformanceCleanup(): () => void {
  if (typeof PerformanceObserver === "undefined") return () => {};

  const clearReactMeasures = (entries: PerformanceEntry[]) => {
    const names = new Set<string>();
    for (const entry of entries) {
      if (names.has(entry.name)) continue;
      const detail = (entry as PerformanceMeasure).detail;
      if (
        detail?.devtools?.track === "Components \u269b" ||
        detail?.devtools?.trackGroup === "Scheduler \u269b"
      ) {
        names.add(entry.name);
      }
    }
    for (const name of names) performance.clearMeasures(name);
  };

  const observer = new PerformanceObserver((list) => clearReactMeasures(list.getEntries()));
  observer.observe({ entryTypes: ["measure"] });
  // Also release records created before installation (including hot reload).
  clearReactMeasures(performance.getEntriesByType("measure"));
  return () => observer.disconnect();
}
