/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, expect, test } from "bun:test";
import { FleetControl } from "./fleet-control";

const originalWindow = globalThis.window;

afterEach(() => {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: originalWindow,
    writable: true,
  });
});

test("mounting a deep-linked session seeds its persisted runtime history", async () => {
  const seeded: string[] = [];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      addEventListener() {},
      history: { replaceState() {}, state: null },
      location: { href: "http://localhost:4127/?view=sessions&sessionId=session-from-url" },
    },
    writable: true,
  });

  const control = new FleetControl({
    startView: "sessions",
    startSessionId: "session-from-url",
  });
  control.store = {
    subscribe: () => () => undefined,
    loadInitial: async () => undefined,
    connect() {},
    seedRuntimeEvents: async (sessionId: string) => {
      seeded.push(sessionId);
    },
  } as any;
  control.ensureLibraryLoaded = async () => undefined;

  control.componentDidMount();
  await Promise.resolve();

  expect(seeded).toEqual(["session-from-url"]);
});

test("mounting the composer does not request runtime history", async () => {
  const seeded: string[] = [];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      addEventListener() {},
      history: { replaceState() {}, state: null },
      location: { href: "http://localhost:4127/?view=sessions" },
    },
    writable: true,
  });

  const control = new FleetControl({ startView: "sessions" });
  control.store = {
    subscribe: () => () => undefined,
    loadInitial: async () => undefined,
    connect() {},
    seedRuntimeEvents: async (sessionId: string) => {
      seeded.push(sessionId);
    },
  } as any;
  control.ensureLibraryLoaded = async () => undefined;

  control.componentDidMount();
  await Promise.resolve();

  expect(seeded).toEqual([]);
});

test("entering Sessions hydrates an already-selected linked session", async () => {
  const seeded: string[] = [];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      history: { pushState() {}, replaceState() {}, state: null },
      location: {
        href: "http://localhost:4127/?view=workflows&sessionId=session-from-workflow",
      },
    },
    writable: true,
  });

  const control = new FleetControl({
    startView: "workflows",
    startSessionId: "session-from-workflow",
  });
  control.store = {
    seedRuntimeEvents: async (sessionId: string) => {
      seeded.push(sessionId);
    },
    snapshot: { sessions: [] },
    loaded: false,
  } as any;
  const previousState = control.state;
  control.state = { ...control.state, view: "sessions" };

  control.componentDidUpdate({} as any, previousState);
  await Promise.resolve();

  expect(seeded).toEqual(["session-from-workflow"]);
});

test("explicit session links record intent, while reselect and automatic route fallback do not", () => {
  const location = { href: "http://localhost:4127/?view=sessions&sessionId=linked" };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { history: { replaceState() {}, state: null }, location },
    writable: true,
  });
  const control = new FleetControl({ startView: "sessions", startSessionId: "linked" });
  const visits: string[] = [];
  control.onIntentionalSessionOpen = (id) => {
    visits.push(id);
  };
  control.currentSessions = () => [{ id: "linked" }] as any;
  control.setState = ((update: object, callback?: () => void) => {
    control.state = { ...control.state, ...update };
    callback?.();
  }) as any;
  control.state = { ...control.state, detailMode: "compose" };
  control.onPopState();
  expect(visits).toEqual(["linked"]);
  control.onPopState();
  expect(visits).toEqual(["linked"]);
  location.href = "http://localhost:4127/?view=sessions&sessionId=missing";
  control.onPopState();
  expect(control.state.selectedId).toBe("linked");
  expect(visits).toEqual(["linked"]);
  control.frequentTracker.dispose();
});
