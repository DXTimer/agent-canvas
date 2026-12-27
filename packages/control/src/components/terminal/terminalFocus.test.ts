import { describe, expect, test } from "bun:test";
import { requestsSessionListFocus, type TerminalFocusKeyEvent } from "./terminalFocus";

function keyEvent(
  key: string,
  modifiers: Partial<Omit<TerminalFocusKeyEvent, "key">> = {},
): TerminalFocusKeyEvent {
  return {
    key,
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    ...modifiers,
  };
}

describe("terminal focus escape", () => {
  test("Shift+Escape requests the session list without reserving plain Escape", () => {
    expect(requestsSessionListFocus(keyEvent("Escape", { shiftKey: true }))).toBe(true);
    expect(requestsSessionListFocus(keyEvent("Escape"))).toBe(false);
  });

  test("F6 is an accessible pane-navigation alias", () => {
    expect(requestsSessionListFocus(keyEvent("F6"))).toBe(true);
    expect(requestsSessionListFocus(keyEvent("F6", { shiftKey: true }))).toBe(true);
  });

  test("modified Escape combinations remain available to the terminal", () => {
    expect(requestsSessionListFocus(keyEvent("Escape", { shiftKey: true, ctrlKey: true }))).toBe(
      false,
    );
    expect(requestsSessionListFocus(keyEvent("Escape", { shiftKey: true, altKey: true }))).toBe(
      false,
    );
    expect(requestsSessionListFocus(keyEvent("Escape", { shiftKey: true, metaKey: true }))).toBe(
      false,
    );
  });
});
