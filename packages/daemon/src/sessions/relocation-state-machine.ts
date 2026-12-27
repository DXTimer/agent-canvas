import type { SessionRelocationPhase } from "@agent-canvas/shared";

const TRANSITIONS: Record<SessionRelocationPhase, readonly SessionRelocationPhase[]> = {
  preflight: ["quiescing", "failed"],
  quiescing: ["snapshotting", "rolling_back"],
  snapshotting: ["transferring", "rolling_back"],
  transferring: ["importing", "rolling_back"],
  importing: ["validating", "rolling_back"],
  validating: ["committing", "rolling_back"],
  committing: ["completed"],
  completed: [],
  rolling_back: ["failed"],
  failed: ["preflight"],
};

export function canTransitionSessionRelocation(
  from: SessionRelocationPhase,
  to: SessionRelocationPhase,
) {
  return TRANSITIONS[from].includes(to);
}

export function assertSessionRelocationTransition(
  from: SessionRelocationPhase,
  to: SessionRelocationPhase,
) {
  if (!canTransitionSessionRelocation(from, to)) {
    throw new Error(`Invalid session relocation transition: ${from} -> ${to}`);
  }
}

export const SESSION_RELOCATION_TERMINAL_PHASES = new Set<SessionRelocationPhase>([
  "completed",
  "failed",
]);
