import { afterEach, expect, test } from "bun:test";
import { platform } from "./platform";

const globals = globalThis as typeof globalThis & { __TAURI__?: unknown };
const previousBridge = globals.__TAURI__;
afterEach(() => {
  if (previousBridge === undefined) delete globals.__TAURI__;
  else globals.__TAURI__ = previousBridge;
});

test("native confirmation waits for the dialog and accepts only OK", async () => {
  let finish!: (answer: string) => void;
  const calls: unknown[] = [];
  globals.__TAURI__ = {
    core: {
      invoke(command: string, args: unknown) {
        calls.push({ command, args });
        return new Promise<string>((resolve) => {
          finish = resolve;
        });
      },
    },
  };
  let completed = false;
  const pending = platform.confirm("Restart this test host?").then((answer) => {
    completed = true;
    return answer;
  });
  await Promise.resolve();
  expect(completed).toBe(false);
  finish("Cancel");
  expect(await pending).toBe(false);
  expect(calls).toEqual([
    {
      command: "plugin:dialog|message",
      args: {
        title: "Agent Canvas",
        message: "Restart this test host?",
        kind: "warning",
        buttons: "OkCancel",
      },
    },
  ]);
  const accepted = platform.confirm("Restart this test host?");
  finish("Ok");
  expect(await accepted).toBe(true);
});

test("a missing native permission cannot turn into approval", async () => {
  globals.__TAURI__ = {
    core: {
      invoke: async () => {
        throw new Error("command denied");
      },
    },
  };
  await expect(platform.confirm("Remove a workspace?")).rejects.toThrow("command denied");
});

test("native informational messages wait for dismissal", async () => {
  let finish!: () => void;
  globals.__TAURI__ = {
    core: {
      invoke: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    },
  };
  let completed = false;
  const pending = platform.alert("There are no eligible managed copies.").then(() => {
    completed = true;
  });
  await Promise.resolve();
  expect(completed).toBe(false);
  finish();
  await pending;
  expect(completed).toBe(true);
});
