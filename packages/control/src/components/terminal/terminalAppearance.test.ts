import { strict as assert } from "node:assert";
import test from "node:test";

import {
  BASE_TERMINAL_FONT_SIZE,
  DEFAULT_TERMINAL_ZOOM,
  DARK_TERMINAL_THEME,
  LIGHT_TERMINAL_THEME,
  clampTerminalZoom,
  clearSessionTerminalZoom,
  hasSessionTerminalZoomOverride,
  readDefaultTerminalZoom,
  readSessionTerminalZoom,
  terminalFontSize,
  terminalTheme,
  writeDefaultTerminalZoom,
  writeSessionTerminalZoom,
} from "./terminalAppearance";

function memoryStorage(initial?: string) {
  const map = new Map<string, string>();
  if (initial !== undefined) map.set("agent-canvas:terminal-appearance:v1", initial);
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

test("terminal zoom uses a configurable default and independent session overrides", () => {
  const storage = memoryStorage();

  assert.equal(readDefaultTerminalZoom(storage), DEFAULT_TERMINAL_ZOOM);
  assert.equal(readSessionTerminalZoom("session-a", storage), DEFAULT_TERMINAL_ZOOM);

  writeDefaultTerminalZoom(125, storage);
  assert.equal(readSessionTerminalZoom("session-a", storage), 125);

  writeSessionTerminalZoom("session-a", 150, storage);
  assert.equal(readSessionTerminalZoom("session-a", storage), 150);
  assert.equal(readSessionTerminalZoom("session-b", storage), 125);
  assert.equal(hasSessionTerminalZoomOverride("session-a", storage), true);

  writeDefaultTerminalZoom(140, storage);
  assert.equal(readSessionTerminalZoom("session-a", storage), 150);
  assert.equal(readSessionTerminalZoom("session-b", storage), 140);

  assert.equal(clearSessionTerminalZoom("session-a", storage), 140);
  assert.equal(readSessionTerminalZoom("session-a", storage), 140);
  assert.equal(hasSessionTerminalZoomOverride("session-a", storage), false);
});

test("terminal zoom sanitizes persisted and computed values", () => {
  const storage = memoryStorage(
    JSON.stringify({
      defaultZoom: 900,
      sessionZoom: { low: -20, valid: 115, invalid: "large" },
    }),
  );

  assert.equal(readDefaultTerminalZoom(storage), 200);
  assert.equal(readSessionTerminalZoom("low", storage), 50);
  assert.equal(readSessionTerminalZoom("valid", storage), 115);
  assert.equal(readSessionTerminalZoom("invalid", storage), 200);
  assert.equal(clampTerminalZoom(Number.NaN), DEFAULT_TERMINAL_ZOOM);
  assert.equal(terminalFontSize(150), BASE_TERMINAL_FONT_SIZE * 1.5);
});

test("terminal theme exposes palettes for both application color modes", () => {
  assert.equal(terminalTheme("light"), LIGHT_TERMINAL_THEME);
  assert.equal(terminalTheme("dark"), DARK_TERMINAL_THEME);
});
