import React from "react";

/**
 * Composer preferences that apply to every composer in this browser. They used
 * to live in each draft's "Composer settings" dialog, which made a global choice
 * look per-draft; Settings → Composer now owns them and composers only read.
 */
export type ComposerFollowUp = "queue" | "steer";

const FOLLOW_UP_KEY = "agent-canvas:composer:follow-up";
const SLASH_SKILLS_KEY = "agent-canvas:composer:slash-skills";
const CHANGE_EVENT = "agent-canvas:composer-preferences";

function read(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Storage is optional; the in-memory choice still applies this render. */
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(notify: () => void) {
  window.addEventListener(CHANGE_EVENT, notify);
  window.addEventListener("storage", notify);
  return () => {
    window.removeEventListener(CHANGE_EVENT, notify);
    window.removeEventListener("storage", notify);
  };
}

export function useComposerFollowUp(): ComposerFollowUp {
  return React.useSyncExternalStore(
    subscribe,
    () => (read(FOLLOW_UP_KEY) === "steer" ? "steer" : "queue"),
    () => "queue",
  );
}

export function setComposerFollowUp(value: ComposerFollowUp) {
  write(FOLLOW_UP_KEY, value);
}

export function useComposerSlashSkills(): boolean {
  return React.useSyncExternalStore(
    subscribe,
    () => read(SLASH_SKILLS_KEY) !== "false",
    () => true,
  );
}

export function setComposerSlashSkills(value: boolean) {
  write(SLASH_SKILLS_KEY, String(value));
}
