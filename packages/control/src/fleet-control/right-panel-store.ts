import React from "react";

// Per-session UI state for the VS-Code-style right panel (rich-view follow-on).
// SessionRichView is always the primary main column; the right panel is an
// opt-in, drag-resizable column to its RIGHT that hosts tabbed surfaces
// (plan / files / diff / pull requests / env / terminal). Like the bottom terminal drawer this is purely
// client-side presentation state (not part of the daemon snapshot or the big
// `State` object), so it lives in a tiny localStorage-backed helper keyed by
// session id.

// Surfaces we have data for. DIFF is backed by the daemon git-diff endpoint
// (GET /api/sessions/:id/diff). ENV is the session's preview environment
// (GET /api/contexts/:id/preview) — deliberately NOT named "preview", which
// stays reserved for the deferred desktop-only browser-preview surface in
// docs/plans/session-rich-view-plan.md.
export type RightPanelTab = "plan" | "files" | "diff" | "pull-requests" | "env" | "terminal";

export const RIGHT_PANEL_TABS: readonly RightPanelTab[] = [
  "plan",
  "files",
  "diff",
  "pull-requests",
  "env",
  "terminal",
];

export type RightPanelState = {
  open: boolean;
  activeTab: RightPanelTab;
  width: number;
};

// Sized so the full tab strip fits without scrolling. Narrower panels (a
// persisted width, or a drag toward MIN) scroll the strip instead of clipping it.
export const DEFAULT_RIGHT_PANEL_WIDTH = 400;
export const MIN_RIGHT_PANEL_WIDTH = 280;
export const MAX_RIGHT_PANEL_WIDTH_RATIO = 0.6;

export const DEFAULT_RIGHT_PANEL_STATE: RightPanelState = Object.freeze({
  open: false,
  activeTab: "plan",
  width: DEFAULT_RIGHT_PANEL_WIDTH,
});

const STORAGE_KEY = "agent-canvas:right-panel:v1";

// Only the two methods we touch, so tests can inject a plain in-memory stub and
// so a browser with a disabled/absent localStorage degrades cleanly.
type StorageLike = Pick<Storage, "getItem" | "setItem">;

type PersistedShape = Record<string, RightPanelState>;

function isRightPanelTab(value: unknown): value is RightPanelTab {
  return (
    value === "plan" ||
    value === "files" ||
    value === "diff" ||
    value === "pull-requests" ||
    value === "env" ||
    value === "terminal"
  );
}

// The tabs that actually apply to a session: plan, files, diff, pull requests
// and env are always present (each renders an empty state when there is no
// data — env says so for a session with no preview environment, which is most
// of them), while terminal exists only for terminal-owning sessions.
export function availableRightPanelTabs(hasTerminal: boolean): RightPanelTab[] {
  return RIGHT_PANEL_TABS.filter((tab) => tab !== "terminal" || hasTerminal);
}

// Coerce a persisted/active tab into one that currently applies. A session
// without a terminal that had "terminal" persisted falls back to the first
// available tab (plan), so the panel never shows a hidden/empty terminal.
export function resolveActiveTab(activeTab: RightPanelTab, hasTerminal: boolean): RightPanelTab {
  const available = availableRightPanelTabs(hasTerminal);
  return available.includes(activeTab) ? activeTab : available[0];
}

function resolveViewportWidth(explicit?: number): number {
  if (typeof explicit === "number" && explicit > 0) return explicit;
  if (typeof window !== "undefined" && window.innerWidth > 0) return window.innerWidth;
  return 1400;
}

// Widest the panel may occupy: a fraction of the viewport, but never below the
// minimum so narrow windows still yield a usable (if oversized) panel.
export function maxRightPanelWidth(viewportWidth?: number): number {
  return Math.max(
    MIN_RIGHT_PANEL_WIDTH,
    Math.floor(resolveViewportWidth(viewportWidth) * MAX_RIGHT_PANEL_WIDTH_RATIO),
  );
}

// Pure: coerce any candidate width into the allowed range (rounded integer px).
export function clampRightPanelWidth(width: number, viewportWidth?: number): number {
  const safe = Number.isFinite(width) ? width : DEFAULT_RIGHT_PANEL_WIDTH;
  const max = maxRightPanelWidth(viewportWidth);
  return Math.min(Math.max(Math.round(safe), MIN_RIGHT_PANEL_WIDTH), max);
}

// Pure: normalize an untrusted persisted blob into a valid panel state. Missing
// or malformed fields fall back to the closed default; width is clamped so a
// value saved on a wider monitor cannot overflow a narrower one. Tab
// availability (the terminal tab) is resolved separately via resolveActiveTab,
// which needs the session's hasTerminal.
export function sanitizeRightPanelState(raw: unknown, viewportWidth?: number): RightPanelState {
  if (!raw || typeof raw !== "object") {
    return {
      open: DEFAULT_RIGHT_PANEL_STATE.open,
      activeTab: DEFAULT_RIGHT_PANEL_STATE.activeTab,
      width: clampRightPanelWidth(DEFAULT_RIGHT_PANEL_WIDTH, viewportWidth),
    };
  }
  const candidate = raw as Partial<RightPanelState>;
  const open =
    typeof candidate.open === "boolean" ? candidate.open : DEFAULT_RIGHT_PANEL_STATE.open;
  const activeTab = isRightPanelTab(candidate.activeTab)
    ? candidate.activeTab
    : DEFAULT_RIGHT_PANEL_STATE.activeTab;
  const width = clampRightPanelWidth(
    typeof candidate.width === "number" ? candidate.width : DEFAULT_RIGHT_PANEL_WIDTH,
    viewportWidth,
  );
  return { open, activeTab, width };
}

export function stateWithOpenRightPanelTab(
  state: RightPanelState,
  activeTab: RightPanelTab,
): RightPanelState {
  if (state.open && state.activeTab === activeTab) return state;
  return { ...state, open: true, activeTab };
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

// Read the persisted panel state for a session, or a sanitized default (closed)
// when nothing is stored. `storage` defaults to the browser localStorage.
export function readRightPanelState(
  sessionId: string,
  storage?: StorageLike | null,
  viewportWidth?: number,
): RightPanelState {
  const resolved = resolveStorage(storage);
  if (!sessionId) return sanitizeRightPanelState(undefined, viewportWidth);
  const all = readAll(resolved);
  return sanitizeRightPanelState(all[sessionId], viewportWidth);
}

// Persist the panel state for a single session, leaving other sessions intact.
export function writeRightPanelState(
  sessionId: string,
  state: RightPanelState,
  storage?: StorageLike | null,
): void {
  const resolved = resolveStorage(storage);
  if (!sessionId || !resolved) return;
  const all = readAll(resolved);
  all[sessionId] = { open: state.open, activeTab: state.activeTab, width: state.width };
  writeAll(resolved, all);
}

export type UseRightPanel = {
  open: boolean;
  activeTab: RightPanelTab;
  width: number;
  availableTabs: RightPanelTab[];
  toggle: () => void;
  openTab: (tab: RightPanelTab) => void;
  setActiveTab: (tab: RightPanelTab) => void;
  setWidth: (width: number) => void;
};

// React binding over the localStorage helper. `SessionDetailBody` is not
// remounted when the selected session changes, so we reload persisted state
// whenever the session id changes using the "adjust state during render"
// pattern (no post-mount flash of the previous session's panel). Every mutation
// persists synchronously. The active tab is resolved against `hasTerminal` at
// render time so a persisted "terminal" tab on a non-terminal session shows the
// first available tab instead.
export function useRightPanel(sessionId: string, hasTerminal: boolean): UseRightPanel {
  const [state, setState] = React.useState<RightPanelState>(() => readRightPanelState(sessionId));
  const [trackedId, setTrackedId] = React.useState(sessionId);

  if (sessionId !== trackedId) {
    setTrackedId(sessionId);
    setState(readRightPanelState(sessionId));
  }

  const toggle = React.useCallback(() => {
    setState((prev) => {
      const next: RightPanelState = { ...prev, open: !prev.open };
      writeRightPanelState(sessionId, next);
      return next;
    });
  }, [sessionId]);

  const setActiveTab = React.useCallback(
    (tab: RightPanelTab) => {
      setState((prev) => {
        if (prev.activeTab === tab) return prev;
        const next: RightPanelState = { ...prev, activeTab: tab };
        writeRightPanelState(sessionId, next);
        return next;
      });
    },
    [sessionId],
  );

  const openTab = React.useCallback(
    (tab: RightPanelTab) => {
      setState((prev) => {
        const next = stateWithOpenRightPanelTab(prev, tab);
        if (next === prev) return prev;
        writeRightPanelState(sessionId, next);
        return next;
      });
    },
    [sessionId],
  );

  const setWidth = React.useCallback(
    (width: number) => {
      setState((prev) => {
        const clamped = clampRightPanelWidth(width);
        if (clamped === prev.width) return prev;
        const next: RightPanelState = { ...prev, width: clamped };
        writeRightPanelState(sessionId, next);
        return next;
      });
    },
    [sessionId],
  );

  return {
    open: state.open,
    activeTab: resolveActiveTab(state.activeTab, hasTerminal),
    width: state.width,
    availableTabs: availableRightPanelTabs(hasTerminal),
    toggle,
    openTab,
    setActiveTab,
    setWidth,
  };
}
