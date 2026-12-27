import type { PreviewEnvironment } from "@agent-canvas/shared";

/**
 * Live preview-environment updates, from the daemon's `preview` SSE delta to
 * whichever surfaces are mounted.
 *
 * Deliberately not part of the big `State` object. A `PreviewEnvironment` is
 * derived on read from the penv ledger, `.env.preview` and a liveness probe —
 * nothing about it is persisted daemon-side, and mirroring it into the store
 * would create a second copy that can go stale exactly when the first one
 * changes. Surfaces hold what they fetched and take updates as they arrive.
 *
 * The daemon only emits when derived state actually flips, so this is quiet on
 * an idle fleet rather than a per-tick firehose.
 */

type Listener = (environment: PreviewEnvironment) => void;

const listeners = new Set<Listener>();

/** Subscribe to updates. Returns the unsubscribe function. */
export function subscribeToPreviewEnvironments(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function publishPreviewEnvironment(environment: PreviewEnvironment): void {
  for (const listener of [...listeners]) {
    try {
      listener(environment);
    } catch {
      // One surface throwing must not stop the others from updating.
    }
  }
}
