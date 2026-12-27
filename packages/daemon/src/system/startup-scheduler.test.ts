import { describe, expect, test } from "bun:test";
import { createStartupScheduler } from "./startup-scheduler";

type FakeHandle = { id: number; unref: () => void; unrefCalled: boolean };

function createFakeTimers() {
  let nextId = 1;
  const intervals = new Map<number, { fn: () => void; ms: number }>();
  const timeouts = new Map<number, { fn: () => void; ms: number }>();
  const cleared: number[] = [];

  const makeHandle = (id: number): FakeHandle => {
    const handle: FakeHandle = {
      id,
      unrefCalled: false,
      unref: () => {
        handle.unrefCalled = true;
      },
    };
    return handle;
  };

  const handlesById = new Map<number, FakeHandle>();

  const timers = {
    setInterval: ((fn: () => void, ms?: number) => {
      const id = nextId++;
      intervals.set(id, { fn, ms: ms ?? 0 });
      const handle = makeHandle(id);
      handlesById.set(id, handle);
      return handle as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval,
    setTimeout: ((fn: () => void, ms?: number) => {
      const id = nextId++;
      timeouts.set(id, { fn, ms: ms ?? 0 });
      const handle = makeHandle(id);
      handlesById.set(id, handle);
      return handle as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearInterval: ((handle?: unknown) => {
      const id = (handle as FakeHandle | undefined)?.id;
      if (id !== undefined) {
        intervals.delete(id);
        cleared.push(id);
      }
    }) as typeof clearInterval,
    clearTimeout: ((handle?: unknown) => {
      const id = (handle as FakeHandle | undefined)?.id;
      if (id !== undefined) {
        timeouts.delete(id);
        cleared.push(id);
      }
    }) as typeof clearTimeout,
  };

  return {
    timers,
    intervals,
    timeouts,
    cleared,
    handlesById,
    fireAllIntervals() {
      for (const { fn } of intervals.values()) fn();
    },
    fireAllTimeouts() {
      for (const { fn } of timeouts.values()) fn();
    },
  };
}

function createDeps(fake: ReturnType<typeof createFakeTimers>) {
  const calls = {
    heartbeat: 0,
    cleanup: 0,
    oauthRefresh: 0,
    retention: 0,
    deferred: 0,
  };

  const deps = {
    heartbeat: () => {
      calls.heartbeat += 1;
    },
    cleanupExpiredContextMaterializations: async () => {
      calls.cleanup += 1;
    },
    refreshDueOAuthBindings: async () => {
      calls.oauthRefresh += 1;
    },
    runExternalDataRetention: async () => {
      calls.retention += 1;
    },
    deferredStartupReconciliation: async () => {
      calls.deferred += 1;
    },
    log: () => {},
    timers: fake.timers,
  };

  return { deps, calls };
}

describe("createStartupScheduler", () => {
  test("eagerly kicks off OAuth refresh and retention on start, in addition to scheduling them", () => {
    const fake = createFakeTimers();
    const { deps, calls } = createDeps(fake);
    const scheduler = createStartupScheduler(deps);

    scheduler.start();

    expect(calls.oauthRefresh).toBe(1);
    expect(calls.retention).toBe(1);
    // Not fired eagerly.
    expect(calls.heartbeat).toBe(0);
    expect(calls.cleanup).toBe(0);
    expect(calls.deferred).toBe(0);
  });

  test("registers an interval for each recurring task and a timeout for the deferred reconciliation", () => {
    const fake = createFakeTimers();
    const { deps } = createDeps(fake);
    const scheduler = createStartupScheduler(deps);

    scheduler.start();

    // heartbeat, contextCleanup, oauthRefresh, retention
    expect(fake.intervals.size).toBe(4);
    expect(fake.timeouts.size).toBe(1);
  });

  test("firing the intervals invokes each task again", () => {
    const fake = createFakeTimers();
    const { deps, calls } = createDeps(fake);
    const scheduler = createStartupScheduler(deps);

    scheduler.start();
    fake.fireAllIntervals();

    expect(calls.heartbeat).toBe(1);
    expect(calls.cleanup).toBe(1);
    expect(calls.oauthRefresh).toBe(2);
    expect(calls.retention).toBe(2);
  });

  test("firing the deferred timeout runs the deferred startup reconciliation exactly once", () => {
    const fake = createFakeTimers();
    const { deps, calls } = createDeps(fake);
    const scheduler = createStartupScheduler(deps);

    scheduler.start();
    fake.fireAllTimeouts();

    expect(calls.deferred).toBe(1);
  });

  test("unrefs every registered timer handle", () => {
    const fake = createFakeTimers();
    const { deps } = createDeps(fake);
    const scheduler = createStartupScheduler(deps);

    scheduler.start();

    for (const handle of fake.handlesById.values()) {
      expect(handle.unrefCalled).toBe(true);
    }
  });

  test("stop clears every registered timer", () => {
    const fake = createFakeTimers();
    const { deps } = createDeps(fake);
    const scheduler = createStartupScheduler(deps);

    scheduler.start();
    scheduler.stop();

    expect(fake.intervals.size).toBe(0);
    expect(fake.timeouts.size).toBe(0);
  });

  test("uses custom interval durations when provided", () => {
    const fake = createFakeTimers();
    const { deps } = createDeps(fake);
    const scheduler = createStartupScheduler({
      ...deps,
      intervals: {
        heartbeatMs: 1,
        contextCleanupMs: 2,
        oauthRefreshMs: 3,
        retentionMs: 4,
        deferredStartupMs: 5,
      },
    });

    scheduler.start();

    const durations = [...fake.intervals.values()].map((entry) => entry.ms).sort((a, b) => a - b);
    expect(durations).toEqual([1, 2, 3, 4]);
    const timeoutDuration = [...fake.timeouts.values()][0]?.ms;
    expect(timeoutDuration).toBe(5);
  });

  test("a rejected task promise is caught and logged, not thrown", async () => {
    const fake = createFakeTimers();
    const errors: unknown[] = [];
    const scheduler = createStartupScheduler({
      heartbeat: async () => {
        throw new Error("boom");
      },
      cleanupExpiredContextMaterializations: async () => {},
      refreshDueOAuthBindings: async () => {
        throw new Error("oauth boom");
      },
      runExternalDataRetention: async () => {},
      deferredStartupReconciliation: async () => {},
      log: (message, error) => {
        errors.push({ message, error });
      },
      timers: fake.timers,
    });

    scheduler.start();
    await Promise.resolve();
    await Promise.resolve();

    expect(errors.length).toBeGreaterThan(0);
  });
});
