import { afterEach, expect, test } from "bun:test";
import { installReactPerformanceCleanup } from "./react-performance-cleanup";

let cleanup = () => {};
afterEach(() => {
  cleanup();
  performance.clearMeasures();
});

const reactMeasure = (name = "\u200bSessionList", track = "Components \u269b") =>
  performance.measure(name, {
    start: 0,
    detail: { devtools: { track, properties: [["Changed Props", "x".repeat(61_000)]] } },
  });
const delivered = () => new Promise((resolve) => setTimeout(resolve, 10));

test("drains existing React records and recurring render bursts using the real timing API", async () => {
  reactMeasure();
  performance.measure("load-session", { start: 0, detail: { sessionCount: 3 } });
  cleanup = installReactPerformanceCleanup();
  expect(performance.getEntriesByName("\u200bSessionList")).toHaveLength(0);

  for (let burst = 0; burst < 10; burst += 1) {
    for (let i = 0; i < 100; i += 1) reactMeasure();
    await delivered();
    expect(performance.getEntriesByType("measure").map((entry) => entry.name)).toEqual([
      "load-session",
    ]);
  }
});

test("preserves observer delivery and application timings while draining React scheduler entries", async () => {
  const received: string[] = [];
  const profiler = new PerformanceObserver((list) => {
    received.push(...list.getEntries().map((entry) => entry.name));
  });
  profiler.observe({ entryTypes: ["measure"] });
  try {
    cleanup = installReactPerformanceCleanup();
    reactMeasure();
    performance.measure("Recovered", {
      start: 0,
      detail: { devtools: { track: "Blocking", trackGroup: "Scheduler \u269b" } },
    });
    performance.measure("app-render", { start: 0, detail: { devtools: { track: "App" } } });
    performance.measure("plain-timing", { start: 0 });
    await delivered();
    expect(received).toContain("\u200bSessionList");
    expect(received).toContain("Recovered");
    expect(
      performance
        .getEntriesByType("measure")
        .map((entry) => entry.name)
        .sort(),
    ).toEqual(["app-render", "plain-timing"]);
  } finally {
    profiler.disconnect();
  }
});

test("disconnects on hot disposal and a new installation drains the intervening backlog", async () => {
  cleanup = installReactPerformanceCleanup();
  cleanup();
  reactMeasure();
  await delivered();
  expect(performance.getEntriesByName("\u200bSessionList")).toHaveLength(1);
  cleanup = installReactPerformanceCleanup();
  expect(performance.getEntriesByName("\u200bSessionList")).toHaveLength(0);
});
