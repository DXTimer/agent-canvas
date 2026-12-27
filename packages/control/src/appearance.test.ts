import { strict as assert } from "node:assert";
import test from "node:test";

import {
  DEFAULT_APP_APPEARANCE,
  applyAppAppearanceToDocument,
  normalizeAppAppearance,
  readAppAppearance,
  writeAppAppearance,
} from "./appearance";

function memoryStorage(initial?: string) {
  const map = new Map<string, string>();
  if (initial !== undefined) map.set("agent-canvas:appearance:v1", initial);
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => map.set(key, value),
  };
}

test("application appearance defaults to system and persists supported modes", () => {
  const storage = memoryStorage();

  assert.equal(readAppAppearance(storage), DEFAULT_APP_APPEARANCE);
  assert.equal(writeAppAppearance("light", storage), "light");
  assert.equal(readAppAppearance(storage), "light");
  assert.equal(writeAppAppearance("dark", storage), "dark");
  assert.equal(readAppAppearance(storage), "dark");
  assert.equal(writeAppAppearance("system", storage), "system");
  assert.equal(readAppAppearance(storage), "system");
});

test("application appearance rejects unsupported persisted values", () => {
  assert.equal(normalizeAppAppearance("sepia"), DEFAULT_APP_APPEARANCE);
  assert.equal(readAppAppearance(memoryStorage("sepia")), DEFAULT_APP_APPEARANCE);
});

test("document appearance pins explicit modes and releases system mode", () => {
  const attributes = new Map<string, string>();
  const documentElement = {
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name),
  };

  applyAppAppearanceToDocument("dark", documentElement);
  assert.equal(attributes.get("data-theme"), "dark");
  applyAppAppearanceToDocument("light", documentElement);
  assert.equal(attributes.get("data-theme"), "light");
  applyAppAppearanceToDocument("system", documentElement);
  assert.equal(attributes.has("data-theme"), false);
});
