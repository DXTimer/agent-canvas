/**
 * Typed control client for spoken renditions.
 *
 * Every call goes through `routeRequest`, the control app's single daemon path.
 * Failures propagate as the shared `JsonRequestError` — and here, more than
 * anywhere else in the app, a failure is expected to be survivable: the caller
 * falls back to the local `speakableText()` and speaks anyway, so speech never
 * depends on the daemon being reachable.
 */
import type { RateSpeechRenditionRequest, SpeechRenditionRating } from "@agent-canvas/shared";
import { SPEECH_ROUTES } from "@agent-canvas/shared";
import { routeRequest } from "./client-request";

/**
 * Longer than the daemon's own 90-second abort, deliberately. The daemon is the
 * component that knows when to give up; a client timeout that fired first would
 * abandon a rendition the daemon then finished and stored, spending the turn
 * and throwing away the answer.
 */
export const RENDITION_REQUEST_TIMEOUT_MS = 110_000;

export const speechApi = {
  createRendition: (sessionId: string, text: string, signal?: AbortSignal) =>
    routeRequest(SPEECH_ROUTES.createRendition, {
      body: { sessionId, text },
      ...(signal ? { init: { signal } } : {}),
    }),
  rateRendition: (renditionId: string, rating: SpeechRenditionRating | null) =>
    routeRequest(SPEECH_ROUTES.rateRendition, {
      params: { renditionId },
      body: { rating } satisfies RateSpeechRenditionRequest,
    }),
  listRenditions: (rating?: SpeechRenditionRating | "unrated", limit?: number) =>
    routeRequest(SPEECH_ROUTES.listRenditions, {
      query: { ...(rating ? { rating } : {}), ...(limit ? { limit } : {}) },
    }),
};

/**
 * Request a rendition with a bounded wait, resolving to `null` on ANY failure.
 *
 * A thrown error here would have to be caught at every call site and turned
 * into the same fallback, so the fallback is the contract instead: null means
 * "speak the local version", which is always a correct thing to do.
 */
export type UsedRendition = {
  renditionId: string;
  spokenText: string;
  /** Carried through so replaying a rendition shows the thumb already on it. */
  rating: SpeechRenditionRating | null;
};

export async function requestRendition(
  sessionId: string,
  text: string,
): Promise<UsedRendition | null> {
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), RENDITION_REQUEST_TIMEOUT_MS);
  try {
    const { rendition } = await speechApi.createRendition(sessionId, text, abort.signal);
    return rendition.spokenText
      ? { renditionId: rendition.id, spokenText: rendition.spokenText, rating: rendition.rating }
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
