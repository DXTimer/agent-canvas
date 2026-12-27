import { expect, test } from "bun:test";
import {
  countBootstrap,
  countDelta,
  measureSpan,
  withEmitCostAccounting,
} from "./emit-cost-log";

// The accounting itself only runs in a dev build on an engine that exposes the
// non-standard `performance.memory` (Chromium). What must hold EVERYWHERE is
// that wrapping the store's listener flush changes nothing about it: this sits
// on the path every state change takes, so a wrapper that swallowed an error or
// ran the flush twice would be far worse than the churn it exists to find.

test("the flush runs exactly once", () => {
  let calls = 0;
  withEmitCostAccounting(() => {
    calls += 1;
  });
  expect(calls).toBe(1);
});

test("a throwing flush still propagates", () => {
  expect(() =>
    withEmitCostAccounting(() => {
      throw new Error("listener blew up");
    }),
  ).toThrow("listener blew up");
});

test("a throwing flush does not leave accounting wedged for the next one", () => {
  try {
    withEmitCostAccounting(() => {
      throw new Error("boom");
    });
  } catch {
    // expected
  }
  let calls = 0;
  withEmitCostAccounting(() => {
    calls += 1;
  });
  expect(calls).toBe(1);
});

test("it tolerates an engine without performance.memory", () => {
  const performanceRef = performance as unknown as { memory?: unknown };
  const original = performanceRef.memory;
  // Safari and Firefox never define this; the wrapper must degrade to a plain call.
  delete performanceRef.memory;
  try {
    let calls = 0;
    expect(() => withEmitCostAccounting(() => void (calls += 1))).not.toThrow();
    expect(calls).toBe(1);
  } finally {
    if (original !== undefined) performanceRef.memory = original;
  }
});

test("measureSpan returns the value and runs the body once", () => {
  let calls = 0;
  const value = measureSpan("test:span", () => {
    calls += 1;
    return 42;
  });
  expect(value).toBe(42);
  expect(calls).toBe(1);
});

test("measureSpan propagates a throw", () => {
  expect(() =>
    measureSpan("test:span", () => {
      throw new Error("inner");
    }),
  ).toThrow("inner");
});

test("the delta and bootstrap counters never throw", () => {
  // Pure bookkeeping on the hot path: they must be incapable of breaking a
  // delta being applied, whatever they are handed.
  expect(() => countDelta("event")).not.toThrow();
  expect(() => countDelta("a-kind-never-seen-before")).not.toThrow();
  expect(() => countBootstrap()).not.toThrow();
});
