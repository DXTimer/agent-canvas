import { describe, expect, test } from "bun:test";
import { createInitialFleetState } from "./initial-state";
import { handleFleetKeyboardShortcut } from "./keyboard-shortcuts";

function shortcutEvent(key: string, modifiers: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return {
    key,
    code: key === " " ? "Space" : `Key${key.toUpperCase()}`,
    target: null,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    preventDefault: () => undefined,
    ...modifiers,
  } as KeyboardEvent;
}

function actions() {
  let newSessionCount = 0;
  let focusFilterCount = 0;
  let openSelectedCount = 0;
  const selectedViews: string[] = [];
  const selectionMoves: number[] = [];
  return {
    value: {
      togglePalette: () => undefined,
      closeOverlays: () => undefined,
      movePalette: () => undefined,
      runPaletteItem: () => undefined,
      startSession: () => undefined,
      setView: (view: string) => selectedViews.push(view),
      moveSelection: (delta: number) => selectionMoves.push(delta),
      newSession: () => {
        newSessionCount++;
      },
      openSelectedSession: () => {
        openSelectedCount++;
      },
      focusSessionFilter: () => {
        focusFilterCount++;
      },
    },
    newSessionCount: () => newSessionCount,
    focusFilterCount: () => focusFilterCount,
    openSelectedCount: () => openSelectedCount,
    selectedViews,
    selectionMoves,
  };
}

describe("fleet keyboard shortcuts", () => {
  test("plain c opens the new-session composer", () => {
    const state = createInitialFleetState("sessions");
    const actionSet = actions();
    handleFleetKeyboardShortcut(shortcutEvent("c"), state, actionSet.value);
    expect(actionSet.newSessionCount()).toBe(1);
  });

  test("Cmd+C and Ctrl+C remain copy shortcuts in session content", () => {
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      const state = createInitialFleetState("sessions");
      const actionSet = actions();
      handleFleetKeyboardShortcut(shortcutEvent("c", modifier), state, actionSet.value);
      expect(actionSet.newSessionCount()).toBe(0);
    }
  });

  test("typing in the contenteditable session composer does not trigger shortcuts", () => {
    const state = createInitialFleetState("sessions");
    const actionSet = actions();
    const composer = {
      tagName: "DIV",
      isContentEditable: true,
    } as unknown as EventTarget;

    handleFleetKeyboardShortcut(shortcutEvent("c", { target: composer }), state, actionSet.value);
    handleFleetKeyboardShortcut(shortcutEvent("1", { target: composer }), state, actionSet.value);
    handleFleetKeyboardShortcut(
      shortcutEvent("ArrowDown", { target: composer }),
      state,
      actionSet.value,
    );

    expect(actionSet.newSessionCount()).toBe(0);
    expect(actionSet.selectedViews).toEqual([]);
    expect(actionSet.selectionMoves).toEqual([]);
  });

  test("editable descendants and ARIA textboxes do not trigger shortcuts", () => {
    const state = createInitialFleetState("sessions");
    const actionSet = actions();
    const editableParent = {
      tagName: "DIV",
      getAttribute: (name: string) => (name === "contenteditable" ? "true" : null),
      parentElement: null,
    };
    const token = {
      tagName: "SPAN",
      parentElement: editableParent,
    } as unknown as EventTarget;
    const textbox = {
      tagName: "DIV",
      getAttribute: (name: string) => (name === "role" ? "textbox" : null),
      parentElement: null,
    } as unknown as EventTarget;

    handleFleetKeyboardShortcut(shortcutEvent("c", { target: token }), state, actionSet.value);
    handleFleetKeyboardShortcut(shortcutEvent("c", { target: textbox }), state, actionSet.value);

    expect(actionSet.newSessionCount()).toBe(0);
  });

  test("arrows do not move the selection while the session body owns the keyboard", () => {
    const state = createInitialFleetState("sessions");
    state.sessionKeyboardRegion = "terminal";
    const actionSet = actions();
    for (const key of ["ArrowDown", "ArrowUp", "j", "k", "Home", "End", "PageDown", "PageUp"]) {
      handleFleetKeyboardShortcut(shortcutEvent(key), state, actionSet.value);
    }
    expect(actionSet.selectionMoves).toEqual([]);
  });

  test("Enter still re-enters the session body when the region is already terminal", () => {
    // The regression this guards: focus was a transition, so a second Enter
    // from the body was a dead key and the session looked frozen.
    const state = createInitialFleetState("sessions");
    state.sessionKeyboardRegion = "terminal";
    const actionSet = actions();
    handleFleetKeyboardShortcut(shortcutEvent("Enter"), state, actionSet.value);
    expect(actionSet.openSelectedCount()).toBe(1);
  });

  test("tldraw owns Delete even when compatibility projection selection is stale", () => {
    const state = createInitialFleetState("canvas");
    state.canvasSel = { type: "node", id: "stale-node" };
    const actionSet = actions();
    handleFleetKeyboardShortcut(shortcutEvent("Delete"), state, actionSet.value);
  });

  test("slash focuses filtering and Home/End/Page keys navigate the visible grouped list", () => {
    const state = createInitialFleetState("sessions");
    const actionSet = actions();
    handleFleetKeyboardShortcut(shortcutEvent("/"), state, actionSet.value);
    handleFleetKeyboardShortcut(shortcutEvent("Home"), state, actionSet.value);
    handleFleetKeyboardShortcut(shortcutEvent("End"), state, actionSet.value);
    handleFleetKeyboardShortcut(shortcutEvent("PageDown"), state, actionSet.value);
    handleFleetKeyboardShortcut(shortcutEvent("PageUp"), state, actionSet.value);
    expect(actionSet.focusFilterCount()).toBe(1);
    expect(actionSet.selectionMoves).toEqual([
      Number.NEGATIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      5,
      -5,
    ]);
  });
});
