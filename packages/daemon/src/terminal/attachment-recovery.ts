import type { SessionRecord } from "@agent-canvas/shared";
import type { LiveTerminalBackend } from "./terminal-backend-types";

export const TERMINAL_RECOVERY_BASE_DELAY_MS = 1_000;
export const TERMINAL_RECOVERY_MAX_DELAY_MS = 30_000;
export const TERMINAL_RECOVERY_STABLE_MS = 30_000;
const MAX_ATTEMPT = 5;

/** Reattach a surviving worker. Viewer churn must never bypass its cooldown. */
export function createTerminalAttachmentRecovery({
  getSession,
  liveTerminalSessions,
  canRecover,
  reattach,
  schedule = (fn, delay) => {
    const timer = setTimeout(fn, delay);
    timer.unref();
    return timer;
  },
  cancel = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  random = Math.random,
}: {
  getSession: (sessionId: string) => SessionRecord | undefined;
  liveTerminalSessions: ReadonlyMap<string, LiveTerminalBackend>;
  canRecover: (session: SessionRecord) => boolean;
  reattach: (session: SessionRecord) => void;
  schedule?: (fn: () => void, delayMs: number) => unknown;
  cancel?: (timer: unknown) => void;
  random?: () => number;
}) {
  const pending = new Map<string, { attempt: number; retry?: unknown; stable?: unknown }>();
  let disposed = false;

  const forget = (sessionId: string) => {
    const state = pending.get(sessionId);
    if (state?.retry !== undefined) cancel(state.retry);
    if (state?.stable !== undefined) cancel(state.stable);
    pending.delete(sessionId);
  };

  const eligible = (sessionId: string) => {
    const session = getSession(sessionId);
    return session && canRecover(session) ? session : undefined;
  };

  const request = (sessionId: string) => {
    if (disposed) return;
    if (!eligible(sessionId)) {
      forget(sessionId);
      return;
    }
    if (liveTerminalSessions.has(sessionId)) return;
    const state = pending.get(sessionId) ?? { attempt: 0 };
    pending.set(sessionId, state);
    if (state.retry !== undefined) return;
    if (state.stable !== undefined) cancel(state.stable);
    state.stable = undefined;
    const nominal = Math.min(
      TERMINAL_RECOVERY_BASE_DELAY_MS * 2 ** state.attempt,
      TERMINAL_RECOVERY_MAX_DELAY_MS,
    );
    const delay = Math.min(
      TERMINAL_RECOVERY_MAX_DELAY_MS,
      Math.round(nominal * (0.75 + random() * 0.5)),
    );
    state.retry = schedule(() => {
      state.retry = undefined;
      if (disposed || pending.get(sessionId) !== state) return;
      const session = eligible(sessionId);
      if (!session) {
        forget(sessionId);
        return;
      }
      if (!liveTerminalSessions.has(sessionId)) {
        state.attempt = Math.min(state.attempt + 1, MAX_ATTEMPT);
        try {
          reattach(session);
        } catch (error) {
          console.error(`Reattaching terminal ${sessionId} failed.`, error);
        }
      }
      const backend = liveTerminalSessions.get(sessionId);
      if (!backend) {
        request(sessionId);
        return;
      }
      // A successful spawn is not stability. Retain the failure history until
      // this exact attachment survives; a rapid loss keeps increasing backoff.
      state.stable = schedule(() => {
        state.stable = undefined;
        if (disposed || pending.get(sessionId) !== state) return;
        if (liveTerminalSessions.get(sessionId) === backend || !eligible(sessionId))
          forget(sessionId);
        else request(sessionId);
      }, TERMINAL_RECOVERY_STABLE_MS);
    }, delay);
  };

  return {
    request,
    dispose() {
      disposed = true;
      for (const sessionId of pending.keys()) forget(sessionId);
    },
  };
}
