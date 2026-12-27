import { afterEach, expect, test } from "bun:test";
import {
  desktopActivityVisible,
  holdDesktopActivity,
  installDesktopActivity,
} from "./desktop-activity";

const globals = globalThis as typeof globalThis & { __TAURI__?: unknown };
const previous = globals.__TAURI__;
const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
let cleanup = () => {};
afterEach(() => {
  cleanup();
  if (previous === undefined) delete globals.__TAURI__;
  else globals.__TAURI__ = previous;
  for (const [name, descriptor] of [
    ["window", previousWindow],
    ["document", previousDocument],
  ] as const) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

test("focus restores a suspended workspace without a native visible event", async () => {
  const testWindow = new EventTarget();
  const testDocument = Object.assign(new EventTarget(), {
    visibilityState: "visible",
    focused: false,
    hasFocus() {
      return this.focused;
    },
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: testWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: testDocument });
  let event!: (event: { payload: { visible: boolean; focused: boolean } }) => void;
  let queries = 0;
  globals.__TAURI__ = {
    core: {
      invoke: async (command: string) => {
        if (command === "desktop_activity") {
          queries += 1;
          return { visible: false, focused: false };
        }
      },
    },
    event: {
      listen: async (_name: string, callback: typeof event) => {
        event = callback;
        return () => {};
      },
    },
  };
  cleanup = installDesktopActivity();
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 2050));
  expect(desktopActivityVisible()).toBe(false);
  testDocument.focused = true;
  testWindow.dispatchEvent(new Event("focus"));
  expect(desktopActivityVisible()).toBe(true);
  await tick();
  // Both a stale query and a delayed native occlusion event must lose to focus.
  event({ payload: { visible: false, focused: false } });
  await new Promise((resolve) => setTimeout(resolve, 2050));
  expect(desktopActivityVisible()).toBe(true);
  cleanup();
  cleanup = () => {};
  const before = queries;
  testWindow.dispatchEvent(new Event("focus"));
  testWindow.dispatchEvent(new Event("pageshow"));
  await tick();
  expect(queries).toBe(before);
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("failed native ownership keeps the frontend awake", async () => {
  let listens = 0;
  globals.__TAURI__ = {
    core: {
      invoke: async () => {
        throw new Error("older shell");
      },
    },
    event: {
      listen: async () => {
        listens += 1;
        return () => {};
      },
    },
  };
  cleanup = installDesktopActivity();
  await tick();
  expect(listens).toBe(0);
  expect(desktopActivityVisible()).toBe(true);
});

test("live visibility wins over a stale initial query and audio leases prevent suspension", async () => {
  type State = { visible: boolean; focused: boolean };
  let event!: (event: { payload: State }) => void;
  let initial!: (value: State) => void;
  let unsubscribed = 0;
  globals.__TAURI__ = {
    core: {
      invoke: async (command: string) => {
        if (command === "desktop_activity")
          return new Promise<State>((resolve) => {
            initial = resolve;
          });
      },
    },
    event: {
      listen: async (_name: string, callback: typeof event) => {
        event = callback;
        return () => {
          unsubscribed += 1;
        };
      },
    },
  };
  cleanup = installDesktopActivity();
  await tick();
  event({ payload: { visible: false, focused: false } });
  initial({ visible: true, focused: true });
  const release = holdDesktopActivity();
  await new Promise((resolve) => setTimeout(resolve, 2050));
  expect(desktopActivityVisible()).toBe(true);
  release();
  release();
  expect(desktopActivityVisible()).toBe(false);
  event({ payload: { visible: true, focused: false } });
  expect(desktopActivityVisible()).toBe(true);
  cleanup();
  cleanup = () => {};
  expect(unsubscribed).toBe(1);
});
