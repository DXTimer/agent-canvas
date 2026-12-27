import type { State } from "./types";

export function openForkDialogState(sessionId: string) {
  return {
    forkSessionId: sessionId,
    forkPrompt: "",
    forkBusy: false,
    forkError: "",
  };
}

export const closeForkDialogState = {
  forkSessionId: "",
  forkPrompt: "",
  forkError: "",
} satisfies Partial<State>;

export const submitForkDialogState = {
  forkBusy: true,
  forkError: "",
} satisfies Partial<State>;

export function forkSuccessState(sessionId: string) {
  return {
    selectedId: sessionId,
    selectedSessionIds: [sessionId],
    sessionSelectionAnchorId: sessionId,
    detailMode: "session" as const,
    forkSessionId: "",
    forkPrompt: "",
    forkBusy: false,
    forkError: "",
  };
}

export function forkFailureState(message: string) {
  return {
    forkBusy: false,
    forkError: `fork failed: ${message}`,
  };
}
