import type { State } from "./types";

/**
 * Keys that walk the session list. They are claimed at window level, so they
 * must be surrendered while the session body owns the keyboard. Enter is NOT
 * here on purpose: it is the way back INTO the body and has to work from both
 * regions.
 */
const SELECTION_KEYS = new Set([
  "j",
  "k",
  "ArrowDown",
  "ArrowUp",
  "Home",
  "End",
  "PageDown",
  "PageUp",
]);

type ShortcutActions = {
  togglePalette: () => void;
  closeOverlays: () => void;
  movePalette: (delta: number) => void;
  runPaletteItem: () => void;
  startSession: () => void;
  setView: (view: State["view"]) => void;
  moveSelection: (delta: number) => void;
  newSession: () => void;
  openSelectedSession: () => void;
  focusSessionFilter: () => void;
};

export function isTypingTarget(target: EventTarget | null) {
  let element = target as {
    tagName?: string;
    isContentEditable?: boolean;
    parentElement?: unknown;
    getAttribute?: (name: string) => string | null;
  } | null;

  while (element) {
    const tagName = element.tagName?.toUpperCase();
    const role = element.getAttribute?.("role")?.toLowerCase();
    const contentEditable = element.getAttribute?.("contenteditable")?.toLowerCase();

    if (
      tagName === "INPUT" ||
      tagName === "TEXTAREA" ||
      tagName === "SELECT" ||
      element.isContentEditable === true ||
      (contentEditable !== undefined && contentEditable !== null && contentEditable !== "false") ||
      role === "textbox" ||
      role === "searchbox" ||
      role === "combobox"
    ) {
      return true;
    }

    element = (element.parentElement as typeof element) ?? null;
  }

  return false;
}

function viewForNumberKey(key: string): State["view"] | null {
  if (key === "1") return "sessions";
  if (key === "2") return "projects";
  if (key === "3") return "fleet";
  if (key === "4") return "canvas";
  if (key === "5") return "library";
  return null;
}

export function handleFleetKeyboardShortcut(
  event: KeyboardEvent,
  state: State,
  actions: ShortcutActions,
) {
  const meta = event.metaKey || event.ctrlKey;
  if (meta && event.key.toLowerCase() === "k") {
    event.preventDefault();
    actions.togglePalette();
    return;
  }
  if (event.key === "Escape") {
    actions.closeOverlays();
    return;
  }
  if (state.paletteOpen) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      actions.movePalette(event.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      actions.runPaletteItem();
      return;
    }
  }
  if (meta && event.key === "Enter" && state.detailMode === "compose") {
    event.preventDefault();
    actions.startSession();
    return;
  }
  if (isTypingTarget(event.target)) return;
  const view = viewForNumberKey(event.key);
  if (view) {
    actions.setView(view);
    return;
  }
  if (state.view === "sessions") {
    // Selection keys are the LIST's, not the window's. While the session body
    // owns the keyboard, arrows that fell through to window level used to walk
    // the sidebar out from under a user who was reading a session — and there
    // was no way back in. Enter, "/", "c" and the view digits stay global.
    if (state.sessionKeyboardRegion !== "list" && SELECTION_KEYS.has(event.key)) return;
    if (event.key === "j" || event.key === "ArrowDown") {
      event.preventDefault();
      actions.moveSelection(1);
    } else if (event.key === "k" || event.key === "ArrowUp") {
      event.preventDefault();
      actions.moveSelection(-1);
    } else if (event.key === "Home") {
      event.preventDefault();
      actions.moveSelection(Number.NEGATIVE_INFINITY);
    } else if (event.key === "End") {
      event.preventDefault();
      actions.moveSelection(Number.POSITIVE_INFINITY);
    } else if (event.key === "PageDown") {
      event.preventDefault();
      actions.moveSelection(5);
    } else if (event.key === "PageUp") {
      event.preventDefault();
      actions.moveSelection(-5);
    } else if (event.key === "/") {
      event.preventDefault();
      actions.focusSessionFilter();
    } else if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key === "c") {
      // Keep Cmd/Ctrl+C available for copying selectable session content.
      event.preventDefault();
      actions.newSession();
    } else if (event.key === "Enter") {
      actions.openSelectedSession();
    }
  }
}
