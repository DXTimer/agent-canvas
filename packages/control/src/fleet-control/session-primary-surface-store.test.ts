import { strict as assert } from "node:assert";
import test from "node:test";

import {
  defaultPrimarySurface,
  readPrimarySurface,
  writePrimarySurface,
} from "./session-primary-surface-store";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

test("PTY sessions default to terminal while structured sessions default to activity", () => {
  assert.equal(defaultPrimarySurface(true), "terminal");
  assert.equal(defaultPrimarySurface(false), "activity");
});

test("the selected primary surface persists independently per session", () => {
  const storage = memoryStorage();

  writePrimarySurface("pty-a", "activity", storage);
  writePrimarySurface("pty-b", "terminal", storage);

  assert.equal(readPrimarySurface("pty-a", true, storage), "activity");
  assert.equal(readPrimarySurface("pty-b", true, storage), "terminal");
  assert.equal(readPrimarySurface("pty-c", true, storage), "terminal");
});

test("a terminal preference falls back to activity when the session has no terminal", () => {
  const storage = memoryStorage();
  writePrimarySurface("structured", "terminal", storage);

  assert.equal(readPrimarySurface("structured", false, storage), "activity");
});

test("malformed storage falls back to the transport-appropriate default", () => {
  const storage = {
    getItem: () => "{not-json",
    setItem: () => undefined,
  };

  assert.equal(readPrimarySurface("pty", true, storage), "terminal");
  assert.equal(readPrimarySurface("structured", false, storage), "activity");
});
