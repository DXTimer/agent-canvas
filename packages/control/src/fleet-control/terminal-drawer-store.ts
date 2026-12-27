import React from "react";

// Per-session UI state for the bottom terminal drawer (slice 3). The rich view is
// always the primary body; the rmux terminal lives in a toggleable bottom drawer.
// This is purely client-side presentation state (not part of the daemon snapshot
// or the big `State` object), so it is kept in a small localStorage-backed helper
// keyed by session id.

export type TerminalDrawerState = {
  open: boolean;
  height: number;
};

export const DEFAULT_DRAWER_HEIGHT = 280;
export const MIN_DRAWER_HEIGHT = 160;
export const MAX_DRAWER_HEIGHT_RATIO = 0.75;

export const DEFAULT_DRAWER_STATE: TerminalDrawerState = Object.freeze({
  open: false,
  height: DEFAULT_DRAWER_HEIGHT,
});

const STORAGE_KEY = "agent-canvas:terminal-drawer:v1";

// Only the two methods we touch, so tests can inject a plain in-memory stub and
// so a browser with a disabled/absent localStorage degrades cleanly.
type StorageLike = Pick<Storage, "getItem" | "setItem">;

type PersistedShape = Record<string, TerminalDrawerState>;

function resolveViewportHeight(explicit?: number): number {
  if (typeof explicit === "number" && explicit > 0) return explicit;
  if (typeof window !== "undefined" && window.innerHeight > 0) return window.innerHeight;
  return 1000;
}

// Largest height the drawer may occupy: a fraction of the viewport, but never
// below the minimum so tiny windows still yield a usable (if oversized) drawer.
export function maxDrawerHeight(viewportHeight?: number): number {
  return Math.max(
    MIN_DRAWER_HEIGHT,
    Math.floor(resolveViewportHeight(viewportHeight) * MAX_DRAWER_HEIGHT_RATIO),
  );
}

// Pure: coerce any candidate height into the allowed range (rounded integer px).
export function clampDrawerHeight(height: number, viewportHeight?: number): number {
  const safe = Number.isFinite(height) ? height : DEFAULT_DRAWER_HEIGHT;
  const max = maxDrawerHeight(viewportHeight);
  return Math.min(Math.max(Math.round(safe), MIN_DRAWER_HEIGHT), max);
}

// Pure: normalize an untrusted persisted blob into a valid drawer state. Missing
// or malformed fields fall back to the closed default; height is clamped so a
// value saved on a larger monitor cannot overflow a smaller one.
export function sanitizeDrawerState(raw: unknown, viewportHeight?: number): TerminalDrawerState {
  if (!raw || typeof raw !== "object") {
    return {
      open: DEFAULT_DRAWER_STATE.open,
      height: clampDrawerHeight(DEFAULT_DRAWER_HEIGHT, viewportHeight),
    };
  }
  const candidate = raw as Partial<TerminalDrawerState>;
  const open = typeof candidate.open === "boolean" ? candidate.open : DEFAULT_DRAWER_STATE.open;
  const height = clampDrawerHeight(
    typeof candidate.height === "number" ? candidate.height : DEFAULT_DRAWER_HEIGHT,
    viewportHeight,
  );
  return { open, height };
}

function resolveStorage(explicit?: StorageLike | null): StorageLike | null {
  if (explicit !== undefined) return explicit;
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage ?? null;
  } catch {
    // Access can throw in private-mode / disabled-storage browsers.
    return null;
  }
}

function readAll(storage: StorageLike | null): PersistedShape {
  if (!storage) return {};
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    return parsed as PersistedShape;
  } catch {
    return {};
  }
}

function writeAll(storage: StorageLike | null, map: PersistedShape): void {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore quota / disabled-storage failures — persistence is best-effort.
  }
}

// Read the persisted drawer state for a session, or a sanitized default (closed)
// when nothing is stored. `storage` defaults to the browser localStorage.
export function readDrawerState(
  sessionId: string,
  storage?: StorageLike | null,
  viewportHeight?: number,
): TerminalDrawerState {
  const resolved = resolveStorage(storage);
  if (!sessionId) return sanitizeDrawerState(undefined, viewportHeight);
  const all = readAll(resolved);
  return sanitizeDrawerState(all[sessionId], viewportHeight);
}

// Persist the drawer state for a single session, leaving other sessions intact.
export function writeDrawerState(
  sessionId: string,
  state: TerminalDrawerState,
  storage?: StorageLike | null,
): void {
  const resolved = resolveStorage(storage);
  if (!sessionId || !resolved) return;
  const all = readAll(resolved);
  all[sessionId] = { open: state.open, height: state.height };
  writeAll(resolved, all);
}

// A freshly launched PTY session should reveal the surface that can actually
// display and answer its startup prompts. Preserve any height the user already
// chose for this session while making the drawer visible.
export function openTerminalDrawer(sessionId: string, storage?: StorageLike | null): void {
  if (!sessionId) return;
  const current = readDrawerState(sessionId, storage);
  writeDrawerState(sessionId, { ...current, open: true }, storage);
}

// Gating (deliverable B/F): the toggle + drawer exist only for sessions that
// actually own an rmux terminal (claude/codex PTY). Kept as tiny pure predicates
// so the component and the tests share the exact same logic.
export function terminalToggleVisible(hasTerminal: boolean): boolean {
  return hasTerminal === true;
}

export function terminalDrawerVisible(hasTerminal: boolean, open: boolean): boolean {
  return hasTerminal === true && open === true;
}

export type UseTerminalDrawer = {
  open: boolean;
  height: number;
  toggle: () => void;
  setHeight: (height: number) => void;
};

// React binding over the localStorage helper. `SessionDetailBody` is not remounted
// when the selected session changes, so we reload persisted state whenever the
// session id changes using the "adjust state during render" pattern (no post-mount
// flash of the previous session's drawer). Every mutation persists synchronously.
export function useTerminalDrawer(sessionId: string): UseTerminalDrawer {
  const [state, setState] = React.useState<TerminalDrawerState>(() => readDrawerState(sessionId));
  const [trackedId, setTrackedId] = React.useState(sessionId);

  if (sessionId !== trackedId) {
    setTrackedId(sessionId);
    setState(readDrawerState(sessionId));
  }

  const toggle = React.useCallback(() => {
    setState((prev) => {
      const next: TerminalDrawerState = { ...prev, open: !prev.open };
      writeDrawerState(sessionId, next);
      return next;
    });
  }, [sessionId]);

  const setHeight = React.useCallback(
    (height: number) => {
      setState((prev) => {
        const clamped = clampDrawerHeight(height);
        if (clamped === prev.height) return prev;
        const next: TerminalDrawerState = { ...prev, height: clamped };
        writeDrawerState(sessionId, next);
        return next;
      });
    },
    [sessionId],
  );

  return { open: state.open, height: state.height, toggle, setHeight };
}
