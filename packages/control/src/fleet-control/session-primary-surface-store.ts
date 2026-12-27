import React from "react";

export type SessionPrimarySurface = "activity" | "terminal";

const STORAGE_KEY = "agent-canvas:session-primary-surface:v1";

type StorageLike = Pick<Storage, "getItem" | "setItem">;
type PersistedShape = Record<string, SessionPrimarySurface>;

export function defaultPrimarySurface(hasTerminal: boolean): SessionPrimarySurface {
  return hasTerminal ? "terminal" : "activity";
}

function isPrimarySurface(value: unknown): value is SessionPrimarySurface {
  return value === "activity" || value === "terminal";
}

function resolveStorage(explicit?: StorageLike | null): StorageLike | null {
  if (explicit !== undefined) return explicit;
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage ?? null;
  } catch {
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

export function readPrimarySurface(
  sessionId: string,
  hasTerminal: boolean,
  storage?: StorageLike | null,
): SessionPrimarySurface {
  if (!sessionId) return defaultPrimarySurface(hasTerminal);
  const persisted = readAll(resolveStorage(storage))[sessionId];
  if (!isPrimarySurface(persisted)) return defaultPrimarySurface(hasTerminal);
  return persisted === "terminal" && !hasTerminal ? "activity" : persisted;
}

export function writePrimarySurface(
  sessionId: string,
  surface: SessionPrimarySurface,
  storage?: StorageLike | null,
): void {
  const resolved = resolveStorage(storage);
  if (!sessionId || !resolved) return;
  try {
    const all = readAll(resolved);
    all[sessionId] = surface;
    resolved.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    // Presentation persistence is best-effort.
  }
}

export function useSessionPrimarySurface(
  sessionId: string,
  hasTerminal: boolean,
): {
  surface: SessionPrimarySurface;
  setSurface: (surface: SessionPrimarySurface) => void;
} {
  const [state, setState] = React.useState(() => readPrimarySurface(sessionId, hasTerminal));
  const [tracked, setTracked] = React.useState({ sessionId, hasTerminal });

  if (sessionId !== tracked.sessionId || hasTerminal !== tracked.hasTerminal) {
    setTracked({ sessionId, hasTerminal });
    setState(readPrimarySurface(sessionId, hasTerminal));
  }

  const setSurface = React.useCallback(
    (surface: SessionPrimarySurface) => {
      const next = surface === "terminal" && !hasTerminal ? "activity" : surface;
      setState(next);
      writePrimarySurface(sessionId, next);
    },
    [hasTerminal, sessionId],
  );

  return { surface: state, setSurface };
}
