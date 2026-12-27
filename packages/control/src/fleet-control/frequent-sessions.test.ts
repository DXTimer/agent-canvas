import { expect, test } from "bun:test";
import {
  FrequentSessionTracker,
  FREQUENT_STORAGE_KEY,
  FREQUENT_WINDOW_MS,
  frequentSessionScore,
  normalizeFrequentHistory,
  readFrequentSessions,
  reconcileFrequentSessions,
  writeFrequentSessions,
  type FrequentSessionHistory,
} from "./frequent-sessions";

const now = Date.parse("2026-10-03T12:00:00Z");
const day = 24 * 60 * 60 * 1_000;
const candidate = (id: string) => ({ id, status: "stopped" });
const history = (
  visits: Record<string, number[]>,
  orderedIds: string[] = [],
): FrequentSessionHistory => ({ version: 1, visits, orderedIds });

test("three visits qualify, two do not, and recent visits have a three-day half-life", () => {
  expect(
    reconcileFrequentSessions(
      history({ a: [now, now, now], b: [now, now] }),
      [candidate("a"), candidate("b")],
      new Set(),
      now,
    ).orderedIds,
  ).toEqual(["a"]);
  expect(frequentSessionScore([now - 3 * day], now)).toBe(0.5);
  expect(
    normalizeFrequentHistory(history({ a: [now - FREQUENT_WINDOW_MS, now, NaN, now + 1] }), now)
      .visits.a,
  ).toEqual([now]);
});

test("six stable slots require a 25 percent replacement margin and append newcomers", () => {
  const ids = ["z", "b", "c", "d", "e", "f"];
  const visits = Object.fromEntries(ids.map((id) => [id, [now, now, now, now]]));
  const candidates = [...ids, "new"].map(candidate);
  expect(
    reconcileFrequentSessions(
      history({ ...visits, new: [now, now, now] }, ids),
      candidates,
      new Set(),
      now,
    ).orderedIds,
  ).toEqual(ids);
  expect(
    reconcileFrequentSessions(
      history({ ...visits, new: Array(5).fill(now) }, ids),
      candidates,
      new Set(),
      now,
    ).orderedIds,
  ).toEqual(["z", "b", "c", "d", "e", "new"]);
});

test("terminal disposition removes membership; provider finish, idle and offline remain eligible", () => {
  const ids = ["done", "discarded", "archived", "finished", "idle", "offline"];
  const original = history(Object.fromEntries(ids.map((id) => [id, [now, now, now]])), ids);
  const next = reconcileFrequentSessions(
    original,
    [
      { id: "done", status: "stopped", disposition: "done" },
      { id: "discarded", status: "stopped", disposition: "discarded" },
      { id: "archived", status: "archived" },
      { id: "finished", status: "finished" },
      { id: "idle", status: "idle" },
      { id: "offline", status: "down" },
    ],
    new Set(),
    now,
  );
  expect(next.orderedIds).toEqual(["finished", "idle", "offline"]);
  expect(original.orderedIds).toEqual(ids);
});

test("partial pages preserve unknown members; explicit deletion and expired visits remove them", () => {
  const original = history({ missing: [now, now, now] }, ["missing"]);
  expect(reconcileFrequentSessions(original, [], new Set(), now).orderedIds).toEqual(["missing"]);
  expect(reconcileFrequentSessions(original, [], new Set(["missing"]), now).orderedIds).toEqual([]);
  expect(
    reconcileFrequentSessions(original, [], new Set(), now + FREQUENT_WINDOW_MS).orderedIds,
  ).toEqual([]);
});

test("local storage validates versions and corruption, and handles read/write failure", () => {
  let raw = "{broken";
  const storage = {
    getItem: () => raw,
    setItem: (_key: string, value: string) => {
      raw = value;
    },
  };
  expect(readFrequentSessions(storage, now).orderedIds).toEqual([]);
  writeFrequentSessions(history({ a: [now, now, now] }, ["a"]), storage);
  expect(readFrequentSessions(storage, now).orderedIds).toEqual(["a"]);
  raw = JSON.stringify({ version: 2, visits: {}, orderedIds: [] });
  expect(readFrequentSessions(storage, now).orderedIds).toEqual([]);
  expect(
    readFrequentSessions(
      {
        getItem() {
          throw Error("disabled");
        },
        setItem() {},
      },
      now,
    ).orderedIds,
  ).toEqual([]);
  expect(() =>
    writeFrequentSessions(history({}), {
      getItem: () => null,
      setItem() {
        throw Error("quota");
      },
    }),
  ).not.toThrow();
  expect(FREQUENT_STORAGE_KEY).toContain(":v1");
});

function clockHarness(initial = history({})) {
  let time = now;
  let sequence = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const published: string[][] = [];
  const context = {
    selectedId: "a",
    selectedIds: ["a"],
    viewingSession: true,
    query: "",
    foreground: true,
    sessions: [candidate("a"), candidate("b")],
    deletedIds: new Set<string>(),
  };
  const tracker = new FrequentSessionTracker({
    context: () => context,
    publish: (ids) => published.push(ids),
    history: initial,
    storage: null,
    now: () => time,
    schedule: (callback, delay) => {
      const id = ++sequence;
      timers.set(id, { at: time + delay, callback });
      return id;
    },
    cancel: (id) => {
      timers.delete(id);
    },
  });
  const advance = (ms: number) => {
    const end = time + ms;
    while (true) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      time = next[1].at;
      timers.delete(next[0]);
      next[1].callback();
    }
    time = end;
  };
  return { tracker, context, published, advance, timers };
}

test("one-second dwell cancels rapid traversal, automatic switches, bulk selection and backgrounding", () => {
  const h = clockHarness();
  h.tracker.open("a");
  h.advance(500);
  h.context.selectedId = "b";
  h.context.selectedIds = ["b"];
  h.tracker.open("b");
  h.advance(1_000);
  expect(h.tracker.history.visits.a).toBeUndefined();
  expect(h.tracker.history.visits.b).toHaveLength(1);
  h.tracker.open("a");
  h.context.selectedId = "a";
  h.context.selectedIds = ["a", "b"];
  h.tracker.sync();
  h.advance(1_000);
  h.context.selectedIds = ["a"];
  h.tracker.open("a");
  h.context.foreground = false;
  h.tracker.sync();
  h.advance(1_000);
  h.context.foreground = true;
  h.tracker.open("a");
  h.context.selectedId = "b";
  h.tracker.sync();
  h.advance(1_000);
  h.tracker.refresh();
  h.advance(10_000);
  expect(h.tracker.history.visits.a).toBeUndefined();
  expect(h.tracker.history.visits.b).toHaveLength(1);
});

test("publication waits for idle and resumes after searching or bulk selection", () => {
  const h = clockHarness(history({ a: [now, now] }));
  h.tracker.open("a");
  h.advance(1_000);
  expect(h.published).toEqual([]);
  h.advance(8_000);
  h.tracker.interact();
  h.advance(9_000);
  expect(h.published).toEqual([]);
  h.context.query = "search";
  h.advance(1_000);
  expect(h.published).toEqual([]);
  h.context.query = "";
  h.context.selectedIds = ["a", "b"];
  h.tracker.refresh();
  h.advance(1);
  expect(h.published).toEqual([]);
  h.context.selectedIds = ["a"];
  h.tracker.refresh();
  h.advance(1);
  expect(h.published).toEqual([["a"]]);
});

test("deletion is immediate during search; disposal cancels both timers", () => {
  const h = clockHarness(history({ a: [now, now, now] }, ["a"]));
  h.tracker.open("b");
  h.context.query = "search";
  h.context.deletedIds.add("a");
  h.tracker.sync();
  expect(h.published).toEqual([[]]);
  h.tracker.dispose();
  expect(h.timers.size).toBe(0);
});
