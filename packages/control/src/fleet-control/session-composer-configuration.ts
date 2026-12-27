import { SESSION_RUNTIME_MODES, type SessionRuntimeMode } from "@agent-canvas/shared";
import type { State } from "./types";

export const SESSION_COMPOSER_CONFIGURATION_STORAGE_KEY =
  "agent-canvas:session-composer-configuration:v1";
export const SESSION_RUNTIME_MODE_PREFERENCE_STORAGE_KEY =
  "agent-canvas:session-runtime-mode-preference:v1";

export type SessionComposerConfiguration = Pick<
  State,
  "cProject" | "cHost" | "cWorktree" | "cClaudeChrome" | "cTool" | "cProviderInstanceId"
>;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

export type SessionRuntimeModePreference = Readonly<{
  runtimeMode: SessionRuntimeMode;
  completedAt: string;
  operationId: string;
}>;

export const DEFAULT_SESSION_RUNTIME_MODE_PREFERENCE: SessionRuntimeModePreference = {
  runtimeMode: "approval-required",
  completedAt: "",
  operationId: "",
};

export const DEFAULT_SESSION_COMPOSER_CONFIGURATION: SessionComposerConfiguration = {
  cProject: "",
  cHost: "",
  cWorktree: false,
  cClaudeChrome: false,
  cTool: "claude",
  cProviderInstanceId: "",
};

function resolveStorage(explicit?: StorageLike | null): StorageLike | null {
  if (explicit !== undefined) return explicit;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function sanitizeSessionComposerConfiguration(value: unknown): SessionComposerConfiguration {
  if (!value || typeof value !== "object") {
    return { ...DEFAULT_SESSION_COMPOSER_CONFIGURATION };
  }

  const candidate = value as Record<string, unknown>;
  const cHost = typeof candidate.cHost === "string" ? candidate.cHost : "";
  const cTool = candidate.cTool === "codex" ? "codex" : "claude";

  return {
    cProject: cHost && typeof candidate.cProject === "string" ? candidate.cProject : "",
    cHost,
    cWorktree: candidate.cWorktree === true,
    cClaudeChrome: candidate.cClaudeChrome === true,
    cTool,
    cProviderInstanceId:
      typeof candidate.cProviderInstanceId === "string" ? candidate.cProviderInstanceId : "",
  };
}

export function sessionComposerConfigurationFromState(
  state: SessionComposerConfiguration,
): SessionComposerConfiguration {
  return sanitizeSessionComposerConfiguration(state);
}

export function sessionComposerConfigurationChanged(
  previous: SessionComposerConfiguration,
  next: SessionComposerConfiguration,
): boolean {
  return (
    previous.cProject !== next.cProject ||
    previous.cHost !== next.cHost ||
    previous.cWorktree !== next.cWorktree ||
    previous.cClaudeChrome !== next.cClaudeChrome ||
    previous.cTool !== next.cTool ||
    previous.cProviderInstanceId !== next.cProviderInstanceId
  );
}

export function readSessionComposerConfiguration(
  storage?: StorageLike | null,
): SessionComposerConfiguration {
  const resolved = resolveStorage(storage);
  if (!resolved) return { ...DEFAULT_SESSION_COMPOSER_CONFIGURATION };

  try {
    const raw = resolved.getItem(SESSION_COMPOSER_CONFIGURATION_STORAGE_KEY);
    return raw
      ? sanitizeSessionComposerConfiguration(JSON.parse(raw))
      : { ...DEFAULT_SESSION_COMPOSER_CONFIGURATION };
  } catch {
    return { ...DEFAULT_SESSION_COMPOSER_CONFIGURATION };
  }
}

export function writeSessionComposerConfiguration(
  state: SessionComposerConfiguration,
  storage?: StorageLike | null,
): void {
  const resolved = resolveStorage(storage);
  if (!resolved) return;

  try {
    resolved.setItem(
      SESSION_COMPOSER_CONFIGURATION_STORAGE_KEY,
      JSON.stringify(sessionComposerConfigurationFromState(state)),
    );
  } catch {
    // Composer convenience persistence is best-effort.
  }
}

function isSessionRuntimeMode(value: unknown): value is SessionRuntimeMode {
  return SESSION_RUNTIME_MODES.includes(value as SessionRuntimeMode);
}

export function sanitizeSessionRuntimeModePreference(value: unknown): SessionRuntimeModePreference {
  if (!value || typeof value !== "object") {
    return { ...DEFAULT_SESSION_RUNTIME_MODE_PREFERENCE };
  }
  const candidate = value as Record<string, unknown>;
  if (
    !isSessionRuntimeMode(candidate.runtimeMode) ||
    typeof candidate.completedAt !== "string" ||
    typeof candidate.operationId !== "string"
  ) {
    return { ...DEFAULT_SESSION_RUNTIME_MODE_PREFERENCE };
  }
  return {
    runtimeMode: candidate.runtimeMode,
    completedAt: candidate.completedAt,
    operationId: candidate.operationId,
  };
}

export function readSessionRuntimeModePreference(
  storage?: StorageLike | null,
): SessionRuntimeModePreference {
  const resolved = resolveStorage(storage);
  if (!resolved) return { ...DEFAULT_SESSION_RUNTIME_MODE_PREFERENCE };

  try {
    const raw = resolved.getItem(SESSION_RUNTIME_MODE_PREFERENCE_STORAGE_KEY);
    return raw
      ? sanitizeSessionRuntimeModePreference(JSON.parse(raw))
      : { ...DEFAULT_SESSION_RUNTIME_MODE_PREFERENCE };
  } catch {
    return { ...DEFAULT_SESSION_RUNTIME_MODE_PREFERENCE };
  }
}

export function readLastSuccessfulSessionRuntimeMode(
  storage?: StorageLike | null,
): SessionRuntimeMode {
  return readSessionRuntimeModePreference(storage).runtimeMode;
}

function preferenceOrder(preference: SessionRuntimeModePreference) {
  return `${preference.completedAt}\u0000${preference.operationId}`;
}

/**
 * Advance the remembered mode only for a newer completed launch. Store sync can
 * replay old ready operations after reconnects, so completion ordering belongs
 * in the persisted record rather than in a component-local guard.
 */
export function writeSessionRuntimeModePreference(
  preference: SessionRuntimeModePreference,
  storage?: StorageLike | null,
): boolean {
  const resolved = resolveStorage(storage);
  if (!resolved) return false;
  const next = sanitizeSessionRuntimeModePreference(preference);
  if (!next.completedAt || !next.operationId) return false;

  try {
    const current = readSessionRuntimeModePreference(resolved);
    if (preferenceOrder(next) < preferenceOrder(current)) return false;
    if (
      preferenceOrder(next) === preferenceOrder(current) &&
      next.runtimeMode === current.runtimeMode
    ) {
      return false;
    }
    resolved.setItem(SESSION_RUNTIME_MODE_PREFERENCE_STORAGE_KEY, JSON.stringify(next));
    return true;
  } catch {
    // Composer convenience persistence is best-effort.
    return false;
  }
}
