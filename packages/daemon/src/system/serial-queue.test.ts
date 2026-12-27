import { expect, test } from "bun:test";
import { createSerialQueue } from "./serial-queue";

// Order is the whole point. The ingest path's synchronicity is currently doing
// the work of a queue for free — a persisted sequence, the delta carrying it,
// and the projected record all depend on being applied in emission order. Once
// the database is a hop away that guarantee disappears exactly where it matters,
// so these pin it back.

test("a task runs inline while the queue is idle", () => {
  // This is what makes adopting the queue a no-op rather than a behaviour
  // change: while the work is still synchronous, the timing is unchanged.
  const queue = createSerialQueue();
  let ran = false;
  queue.push(() => {
    ran = true;
  });
  expect(ran).toBe(true);
});

test("asynchronous tasks run in submission order, not completion order", async () => {
  const queue = createSerialQueue();
  const finished: number[] = [];
  // Descending delays: without serialization these would finish 3, 2, 1.
  const delays = [30, 20, 1];
  delays.forEach((delay, index) => {
    queue.push(async () => {
      await Bun.sleep(delay);
      finished.push(index + 1);
    });
  });

  await queue.drain();
  expect(finished).toEqual([1, 2, 3]);
});

test("two interleaved streams keep each stream's own order", async () => {
  // The real shape: two sessions emitting at once. Per-stream order is what a
  // client's timeline depends on.
  const queue = createSerialQueue();
  const applied: string[] = [];
  const submissions = ["a1", "b1", "a2", "b2", "a3"];
  for (const id of submissions) {
    queue.push(async () => {
      await Bun.sleep(id.startsWith("a") ? 5 : 1);
      applied.push(id);
    });
  }

  await queue.drain();
  expect(applied).toEqual(submissions);
  expect(applied.filter((id) => id.startsWith("a"))).toEqual(["a1", "a2", "a3"]);
  expect(applied.filter((id) => id.startsWith("b"))).toEqual(["b1", "b2"]);
});

test("one failing task does not stop the ones behind it", async () => {
  // A single malformed event must not silently halt ingest for every session.
  const errors: unknown[] = [];
  const queue = createSerialQueue({ onError: (error) => errors.push(error) });
  const applied: string[] = [];

  queue.push(async () => {
    await Bun.sleep(1);
    applied.push("before");
  });
  queue.push(async () => {
    await Bun.sleep(1);
    throw new Error("bad event");
  });
  queue.push(async () => {
    await Bun.sleep(1);
    applied.push("after");
  });

  await queue.drain();
  expect(applied).toEqual(["before", "after"]);
  expect((errors[0] as Error).message).toBe("bad event");
});

test("a synchronous throw is contained too", () => {
  const errors: unknown[] = [];
  const queue = createSerialQueue({ onError: (error) => errors.push(error) });
  let reached = false;

  expect(() =>
    queue.push(() => {
      throw new Error("sync boom");
    }),
  ).not.toThrow();
  queue.push(() => {
    reached = true;
  });

  expect(reached).toBe(true);
  expect((errors[0] as Error).message).toBe("sync boom");
});

test("work submitted while the queue is busy still runs in order", async () => {
  const queue = createSerialQueue();
  const applied: number[] = [];

  queue.push(async () => {
    await Bun.sleep(10);
    applied.push(1);
    // Submitted from inside a running task — the queue must not deadlock or
    // drop it, since ingest legitimately cascades.
    queue.push(() => {
      applied.push(3);
    });
  });
  queue.push(async () => {
    await Bun.sleep(1);
    applied.push(2);
  });

  await queue.drain();
  expect(applied).toEqual([1, 2, 3]);
});

test("drain resolves when nothing was ever submitted", async () => {
  const queue = createSerialQueue();
  await queue.drain();
  expect(queue.depth).toBe(0);
});

test("a new terminal event cannot overtake queued chunks after the first task settles", async () => {
  const queue = createSerialQueue();
  let releaseFirst!: () => void;
  let releaseChunk!: () => void;
  let enteredChunk!: () => void;
  const chunkEntered = new Promise<void>((resolve) => {
    enteredChunk = resolve;
  });
  const first = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const held = new Promise<void>((resolve) => {
    releaseChunk = resolve;
  });
  const applied: string[] = [];
  queue.push(async () => {
    await first;
    applied.push("first");
  });
  queue.push(async () => {
    enteredChunk();
    await held;
    applied.push("chunk");
  });
  releaseFirst();
  await chunkEntered;
  queue.push(() => {
    applied.push("terminal");
  });
  let drained = false;
  const drain = queue.drain().then(() => {
    drained = true;
  });
  await Promise.resolve();
  expect(applied).toEqual(["first"]);
  expect(drained).toBe(false);
  releaseChunk();
  await drain;
  expect(applied).toEqual(["first", "chunk", "terminal"]);
  expect(queue.depth).toBe(0);
});

test("synchronous reentrancy reserves the queue before a task yields", async () => {
  const queue = createSerialQueue();
  const applied: string[] = [];
  let release!: () => void;
  queue.push(() => {
    applied.push("enter");
    queue.push(() => {
      applied.push("nested");
    });
    return new Promise<void>((resolve) => {
      release = () => {
        applied.push("done");
        resolve();
      };
    });
  });
  queue.push(() => {
    applied.push("last");
  });
  expect(applied).toEqual(["enter"]);
  release();
  await queue.drain();
  expect(applied).toEqual(["enter", "done", "nested", "last"]);
});

test.each([false, true])(
  "drain follows tail rollover and new work after the first owner settles (reject=%s)",
  async (reject) => {
    const errors: unknown[] = [];
    const queue = createSerialQueue({ onError: (error) => errors.push(error) });
    for (let round = 0; round < 3; round++) {
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const applied: string[] = [];
      queue.push(() => first.promise);
      queue.push(async () => {
        entered.resolve();
        await second.promise;
        applied.push("second");
      });
      let finished = false;
      const drain = queue.drain().then(() => {
        finished = true;
      });
      if (reject) first.reject(new Error(`first-${round}`));
      else first.resolve();
      await entered.promise;
      queue.push(() => {
        applied.push("third");
        queue.push(() => {
          applied.push("nested");
        });
      });
      await Promise.resolve();
      expect(finished).toBe(false);
      expect(applied).toEqual([]);
      second.resolve();
      await drain;
      expect(applied).toEqual(["second", "third", "nested"]);
      expect(queue.depth).toBe(0);
    }
    expect(errors).toHaveLength(reject ? 3 : 0);
  },
);
