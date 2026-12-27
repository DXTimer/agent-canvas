/**
 * Runs tasks strictly in the order they were submitted, one at a time.
 *
 * The runtime-event ingest path is a single synchronous chain today, and that
 * synchronicity is doing real work: a provider emits events in order, and every
 * consequence — the persisted sequence number, the SSE delta carrying it, the
 * projected event record — depends on being applied in that same order. Nothing
 * enforces it because nothing could interleave.
 *
 * Moving the database off the thread makes those steps asynchronous, which
 * removes that guarantee exactly where it is load-bearing. This restores it
 * explicitly: submissions are processed in submission order regardless of how
 * long each takes, so two sessions streaming at once cannot have their events
 * applied interleaved, and a client can never see a delta for an event that has
 * not been persisted.
 *
 * It runs a task INLINE when the queue is idle, which is what makes adopting it
 * a no-op rather than a behaviour change: while the work is still synchronous
 * the timing is exactly as before, and the queue only starts deferring once
 * there is genuinely something in flight to wait for.
 */

export type SerialQueue = {
  /** Submit work. Fire and forget, matching the event callbacks it serves. */
  push(task: () => unknown | Promise<unknown>): void;
  /** Resolves when everything submitted so far has settled. For tests and shutdown. */
  drain(): Promise<void>;
  /** How many submissions are waiting behind the one in flight. */
  readonly depth: number;
};

export function createSerialQueue(
  options: { onError?: (error: unknown) => void } = {},
): SerialQueue {
  const onError =
    options.onError ??
    ((error: unknown) => {
      console.error("Serialized task failed.", error);
    });

  let tail: Promise<void> | undefined;
  let depth = 0;

  const settle = (result: unknown): void | Promise<void> => {
    if (result && typeof (result as Promise<unknown>).then === "function") {
      return (result as Promise<unknown>).then(
        () => undefined,
        (error) => {
          // Swallowed deliberately: one failed event must not stop the queue,
          // or a single bad record would silently halt ingest for every session.
          onError(error);
        },
      );
    }
    return undefined;
  };

  return {
    get depth() {
      return depth;
    },

    push(task) {
      if (!tail) {
        // Idle: run now, exactly as the caller would have. Only if the task
        // turns out to be asynchronous does a tail form for the next one.
        // Claim the queue before invoking user code: a synchronous reentrant
        // push must queue behind this task as well.
        let release!: () => void;
        const mine = new Promise<void>((resolve) => {
          release = resolve;
        });
        tail = mine;
        const finish = () => {
          release();
          // A successor may already own the tail. Never clear its reservation.
          if (tail === mine) tail = undefined;
        };
        let pending: void | Promise<void>;
        try {
          pending = settle(task());
        } catch (error) {
          try {
            onError(error);
          } finally {
            finish();
          }
          return;
        }
        if (pending) {
          void pending.then(finish, finish);
        } else finish();
        return;
      }

      depth += 1;
      tail = tail.then(() => {
        depth -= 1;
        try {
          return settle(task());
        } catch (error) {
          onError(error);
          return undefined;
        }
      });
      const mine = tail;
      void mine.then(() => {
        // Only the last owner clears the tail; successors reserve their own link.
        if (tail === mine) tail = undefined;
      });
    },

    async drain() {
      // Loop: draining can itself let queued work append a further link.
      while (tail) {
        const current = tail;
        await current;
        if (tail === current) break;
      }
    },
  };
}
