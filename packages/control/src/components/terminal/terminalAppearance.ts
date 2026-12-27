import React from "react";

export const DEFAULT_TERMINAL_ZOOM = 100;
export const MIN_TERMINAL_ZOOM = 50;
export const MAX_TERMINAL_ZOOM = 200;
export const TERMINAL_ZOOM_STEP = 10;
export const BASE_TERMINAL_FONT_SIZE = 13;

// Claude Code can print question headings in indexed black (16), also used as
// its logo background. Keep the foreground-only contrast floor so headings stay
// readable without changing backgrounds or Ghostty's native ANSI palette.
export const MINIMUM_TERMINAL_CONTRAST_RATIO = 4.5;

const STORAGE_KEY = "agent-canvas:terminal-appearance:v1";
const CHANGE_EVENT = "agent-canvas:terminal-appearance-change";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

type TerminalAppearanceState = {
  defaultZoom: number;
  sessionZoom: Record<string, number>;
};

type TerminalAppearanceChange = {
  sessionId?: string;
};

export type TerminalColorScheme = "light" | "dark";

function resolveStorage(explicit?: StorageLike | null): StorageLike | null {
  if (explicit !== undefined) return explicit;
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function clampTerminalZoom(value: number): number {
  const safe = Number.isFinite(value) ? value : DEFAULT_TERMINAL_ZOOM;
  return Math.min(MAX_TERMINAL_ZOOM, Math.max(MIN_TERMINAL_ZOOM, Math.round(safe)));
}

export function terminalFontSize(zoom: number): number {
  return (BASE_TERMINAL_FONT_SIZE * clampTerminalZoom(zoom)) / 100;
}

function readState(storage: StorageLike | null): TerminalAppearanceState {
  const fallback = {
    defaultZoom: DEFAULT_TERMINAL_ZOOM,
    sessionZoom: {},
  } satisfies TerminalAppearanceState;
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<TerminalAppearanceState> | null;
    if (!parsed || typeof parsed !== "object") {
      return fallback;
    }
    const defaultZoom =
      typeof parsed.defaultZoom === "number"
        ? clampTerminalZoom(parsed.defaultZoom)
        : DEFAULT_TERMINAL_ZOOM;
    const sessionZoom: Record<string, number> = {};
    if (parsed.sessionZoom && typeof parsed.sessionZoom === "object") {
      for (const [sessionId, zoom] of Object.entries(parsed.sessionZoom)) {
        if (typeof zoom === "number" && Number.isFinite(zoom)) {
          sessionZoom[sessionId] = clampTerminalZoom(zoom);
        }
      }
    }
    return { defaultZoom, sessionZoom };
  } catch {
    return fallback;
  }
}

function writeState(storage: StorageLike | null, state: TerminalAppearanceState): void {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Terminal presentation persistence is best-effort.
  }
}

function announceChange(detail: TerminalAppearanceChange): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<TerminalAppearanceChange>(CHANGE_EVENT, { detail }));
}

export function readDefaultTerminalZoom(storage?: StorageLike | null): number {
  return readState(resolveStorage(storage)).defaultZoom;
}

export function writeDefaultTerminalZoom(zoom: number, storage?: StorageLike | null): number {
  const resolved = resolveStorage(storage);
  const state = readState(resolved);
  state.defaultZoom = clampTerminalZoom(zoom);
  writeState(resolved, state);
  if (storage === undefined) announceChange({});
  return state.defaultZoom;
}

export function readSessionTerminalZoom(sessionId: string, storage?: StorageLike | null): number {
  const state = readState(resolveStorage(storage));
  return sessionId && state.sessionZoom[sessionId] !== undefined
    ? state.sessionZoom[sessionId]
    : state.defaultZoom;
}

export function hasSessionTerminalZoomOverride(
  sessionId: string,
  storage?: StorageLike | null,
): boolean {
  if (!sessionId) return false;
  return readState(resolveStorage(storage)).sessionZoom[sessionId] !== undefined;
}

export function writeSessionTerminalZoom(
  sessionId: string,
  zoom: number,
  storage?: StorageLike | null,
): number {
  const resolved = resolveStorage(storage);
  const state = readState(resolved);
  const next = clampTerminalZoom(zoom);
  if (!sessionId) return next;
  state.sessionZoom[sessionId] = next;
  writeState(resolved, state);
  if (storage === undefined) announceChange({ sessionId });
  return next;
}

export function clearSessionTerminalZoom(sessionId: string, storage?: StorageLike | null): number {
  const resolved = resolveStorage(storage);
  const state = readState(resolved);
  if (sessionId) delete state.sessionZoom[sessionId];
  writeState(resolved, state);
  if (storage === undefined) announceChange({ sessionId });
  return state.defaultZoom;
}

export function useDefaultTerminalZoom(): [number, (zoom: number) => void] {
  const [zoom, setZoomState] = React.useState(readDefaultTerminalZoom);

  React.useEffect(() => {
    const refresh = () => setZoomState(readDefaultTerminalZoom());
    window.addEventListener(CHANGE_EVENT, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(CHANGE_EVENT, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, []);

  const setZoom = React.useCallback((next: number) => {
    setZoomState(writeDefaultTerminalZoom(next));
  }, []);

  return [zoom, setZoom];
}

export function useSessionTerminalZoom(sessionId: string): {
  zoom: number;
  isOverride: boolean;
  setZoom: (zoom: number) => void;
  resetZoom: () => void;
} {
  const read = React.useCallback(
    () => ({
      zoom: readSessionTerminalZoom(sessionId),
      isOverride: hasSessionTerminalZoomOverride(sessionId),
    }),
    [sessionId],
  );
  const [state, setState] = React.useState(read);
  const [trackedId, setTrackedId] = React.useState(sessionId);

  if (trackedId !== sessionId) {
    setTrackedId(sessionId);
    setState(read());
  }

  React.useEffect(() => {
    const refresh = (event?: Event) => {
      const changedSession = (event as CustomEvent<TerminalAppearanceChange> | undefined)?.detail
        ?.sessionId;
      if (!changedSession || changedSession === sessionId) setState(read());
    };
    window.addEventListener(CHANGE_EVENT, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(CHANGE_EVENT, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, [read, sessionId]);

  const setZoom = React.useCallback(
    (next: number) => {
      const zoom = writeSessionTerminalZoom(sessionId, next);
      setState({ zoom, isOverride: true });
    },
    [sessionId],
  );

  const resetZoom = React.useCallback(() => {
    setState({ zoom: clearSessionTerminalZoom(sessionId), isOverride: false });
  }, [sessionId]);

  return { ...state, setZoom, resetZoom };
}

// Applications can override the default ANSI colors with OSC sequences.
export const DARK_TERMINAL_THEME = Object.freeze({
  background: "#0a0a0a",
  foreground: "#f5f5f5",
  cursor: "#b4cbff",
  selectionBackground: "rgba(180, 203, 255, 0.25)",
  scrollbar: "#222222",
  scrollbarHover: "#363636",
});

export const LIGHT_TERMINAL_THEME = Object.freeze({
  background: "#fcfcfc",
  foreground: "#27272a",
  cursor: "#26384e",
  selectionBackground: "rgba(37, 63, 99, 0.2)",
  scrollbar: "#d6d6d6",
  scrollbarHover: "#bdbdbd",
});

export function terminalTheme(colorScheme: TerminalColorScheme) {
  return colorScheme === "dark" ? DARK_TERMINAL_THEME : LIGHT_TERMINAL_THEME;
}
