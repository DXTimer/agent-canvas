/** Synchronous startup, stale-while-refresh reads, and one asynchronous refresh at a time. */
export function createCapabilityCache<T>(options: {
  probeSync: () => T;
  probeAsync: () => Promise<T>;
  ttlMs: number;
  now?: () => number;
  onError?: (error: unknown) => void;
}) {
  const now = options.now ?? Date.now;
  let cached: { at: number; value: T } | undefined;
  let refreshing: Promise<void> | undefined;
  return {
    async refresh() {
      refreshing ??= Promise.resolve()
        .then(options.probeAsync)
        .then((value) => {
          cached = { at: now(), value };
        })
        .finally(() => {
          refreshing = undefined;
        });
      await refreshing;
    },
    get(): T {
      if (!cached) {
        cached = { at: now(), value: options.probeSync() };
        cached.at = now();
        return cached.value;
      }
      if (now() - cached.at >= options.ttlMs && !refreshing) {
        // Start after this synchronous read has returned, even if a supplied probe has work before its first await.
        refreshing = Promise.resolve()
          .then(options.probeAsync)
          .then(
            (value) => {
              cached = { at: now(), value };
            },
            (error) => {
              if (cached) cached.at = now();
              options.onError?.(error);
            },
          )
          .finally(() => {
            refreshing = undefined;
          });
      }
      return cached.value;
    },
    async settled() {
      await refreshing;
    },
  };
}
