import React from "react";
import type { ThemeMode } from "@astryxdesign/core/theme";

const STORAGE_KEY = "agent-canvas:appearance:v1";
const CHANGE_EVENT = "agent-canvas:appearance-change";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

export type AppAppearance = ThemeMode;
export const DEFAULT_APP_APPEARANCE: AppAppearance = "system";

function resolveStorage(explicit?: StorageLike | null): StorageLike | null {
  if (explicit !== undefined) return explicit;
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function normalizeAppAppearance(value: unknown): AppAppearance {
  return value === "light" || value === "dark" || value === "system"
    ? value
    : DEFAULT_APP_APPEARANCE;
}

export function readAppAppearance(storage?: StorageLike | null): AppAppearance {
  const resolved = resolveStorage(storage);
  if (!resolved) return DEFAULT_APP_APPEARANCE;
  try {
    return normalizeAppAppearance(resolved.getItem(STORAGE_KEY));
  } catch {
    return DEFAULT_APP_APPEARANCE;
  }
}

export function writeAppAppearance(
  appearance: AppAppearance,
  storage?: StorageLike | null,
): AppAppearance {
  const next = normalizeAppAppearance(appearance);
  const resolved = resolveStorage(storage);
  try {
    resolved?.setItem(STORAGE_KEY, next);
  } catch {
    // Appearance persistence is best-effort.
  }
  if (storage === undefined && typeof window !== "undefined") {
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }
  return next;
}

export function applyAppAppearanceToDocument(
  appearance: AppAppearance,
  documentElement: Pick<HTMLElement, "setAttribute" | "removeAttribute"> = document.documentElement,
): void {
  if (appearance === "system") documentElement.removeAttribute("data-theme");
  else documentElement.setAttribute("data-theme", appearance);
}

function subscribe(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener(CHANGE_EVENT, onStoreChange);
  window.addEventListener("storage", onStoreChange);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onStoreChange);
    window.removeEventListener("storage", onStoreChange);
  };
}

export function useAppAppearance(): [AppAppearance, (appearance: AppAppearance) => void] {
  const appearance = React.useSyncExternalStore(
    subscribe,
    () => readAppAppearance(),
    () => DEFAULT_APP_APPEARANCE,
  );
  const setAppearance = React.useCallback((next: AppAppearance) => {
    writeAppAppearance(next);
  }, []);
  return [appearance, setAppearance];
}
