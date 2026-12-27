// Pinning is a per-user list ordering preference, not fleet state, so it lives
// in localStorage rather than on the daemon. Projects are keyed by the display
// name the session list groups on (`Session.project`), because that is the only
// project identity the sessions sidebar ever sees.

const STORAGE_KEY = "agent-canvas:pinned-projects:v1";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

// `undefined` means "use the browser default"; an explicit `null` means "no
// storage", so a browser with localStorage disabled degrades cleanly.
function resolveStorage(explicit?: StorageLike | null): StorageLike | null {
  if (explicit !== undefined) return explicit;
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function normalize(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || !value) continue;
    seen.add(value);
  }
  return [...seen];
}

export function readPinnedProjects(storage?: StorageLike | null): string[] {
  const resolved = resolveStorage(storage);
  if (!resolved) return [];
  try {
    const raw = resolved.getItem(STORAGE_KEY);
    return raw ? normalize(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

export function writePinnedProjects(projects: string[], storage?: StorageLike | null): void {
  const resolved = resolveStorage(storage);
  if (!resolved) return;
  try {
    resolved.setItem(STORAGE_KEY, JSON.stringify(normalize(projects)));
  } catch {
    // Preference persistence is best-effort.
  }
}

/** Pure toggle so the caller can persist and set state from one result. */
export function togglePinnedProject(projects: readonly string[], project: string): string[] {
  if (!project) return [...projects];
  return projects.includes(project)
    ? projects.filter((entry) => entry !== project)
    : [...projects, project];
}
