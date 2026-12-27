import * as api from "../data/client";
import type { State } from "./types";

type StateUpdate = Partial<State> | ((state: State) => Partial<State>);
type SetReviewState = (update: StateUpdate) => void;

export async function loadSessionReviewAction({
  sessionId,
  storeLoaded,
  state,
  nextRequestId,
  currentRequestId,
  setState,
}: {
  sessionId: string;
  storeLoaded: boolean;
  state: State;
  nextRequestId: () => number;
  currentRequestId: () => number;
  setState: SetReviewState;
}) {
  if (!storeLoaded || !sessionId) return;
  if (state.reviewSessionId === sessionId && (state.reviewLoading || state.review)) return;
  const requestId = nextRequestId();
  setState({
    reviewSessionId: sessionId,
    reviewLoading: true,
    reviewError: null,
    review: null,
  });
  try {
    const review = await api.sessionReview(sessionId);
    if (currentRequestId() !== requestId) return;
    setState({ reviewLoading: false, review });
  } catch (error) {
    if (currentRequestId() !== requestId) return;
    setState({
      reviewLoading: false,
      reviewError: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function markReviewReviewedAction({
  sessionId,
  sessionStatus,
  setState,
  applySession,
  reloadStore,
}: {
  sessionId: string;
  sessionStatus?: import("@agent-canvas/shared").SessionStatus;
  setState: SetReviewState;
  applySession: (session: Awaited<ReturnType<typeof api.setSessionDisposition>>["session"]) => void;
  reloadStore: () => Promise<unknown>;
}) {
  if (!sessionId) return;
  if (sessionStatus && !["finished", "failed", "stopped", "archived"].includes(sessionStatus)) {
    await api.stopSession(sessionId);
  }
  const response = await api.setSessionDisposition(sessionId, { disposition: "done" });
  applySession(response.session);
  setState((state) => ({
    review:
      state.reviewSessionId === sessionId && state.review
        ? { ...state.review, reviewed: true }
        : state.review,
  }));
  void reloadStore().catch(() => undefined);
}
