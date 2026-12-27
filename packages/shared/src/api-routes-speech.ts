/**
 * Route table and domain types for spoken renditions.
 *
 * A *rendition* is one assistant reply rewritten to be heard rather than read.
 * `speakableText()` in the control app already strips Markdown, but stripping
 * markup is a surface transform: it cannot decide that a file path is
 * irrelevant to a listener, or that "the fix" needs a clause saying what was
 * fixed. That judgement needs a model, so it happens in the daemon and the
 * result is stored.
 *
 * Stored, and therefore cacheable and rateable. `sourceHash` folds the prompt
 * version in, so improving the prompt invalidates the cache while leaving the
 * old rows in place to compare against — which is the only reason the thumbs
 * are worth collecting.
 */

import { defineRoute } from "./api-routes";

/** Bumped whenever `spokenRenditionPrompt` changes in a way that alters output. */
export const SPOKEN_RENDITION_PROMPT_VERSION = "v1";

/**
 * How much context the rewriter was given.
 *
 * `timeline` is the reply plus the surrounding conversation. `timeline+tools`
 * additionally let it read the session's worktree to resolve a path or a hash
 * into something worth saying out loud.
 */
export type SpeechRenditionVariant = "timeline" | "timeline+tools";

export type SpeechRenditionRating = "good" | "bad";

/** One file the rewriter opened while producing a rendition. */
export type SpeechRenditionLookup = {
  tool: string;
  /** The tool's own argument object, bounded and stored verbatim for inspection. */
  input: unknown;
};

export type SpeechRenditionRecord = {
  id: string;
  /** sha256(sourceText + promptVersion + variant) — the cache key. */
  sourceHash: string;
  sessionId: string | null;
  sourceText: string;
  spokenText: string;
  promptVersion: string;
  model: string | null;
  variant: SpeechRenditionVariant;
  /** What the rewriter read to produce this. Empty when it read nothing. */
  lookups: SpeechRenditionLookup[];
  createdAt: string;
  rating: SpeechRenditionRating | null;
  ratedAt: string | null;
};

export type CreateSpeechRenditionRequest = {
  sessionId: string;
  /** The assistant reply, verbatim, exactly as the timeline holds it. */
  text: string;
};

export type CreateSpeechRenditionResponse = {
  rendition: SpeechRenditionRecord;
  /** True when the row was already stored — no model turn was spent. */
  cached: boolean;
};

/** `null` clears a rating, which is what a second press of the same thumb does. */
export type RateSpeechRenditionRequest = { rating: SpeechRenditionRating | null };

export type RateSpeechRenditionResponse = { rendition: SpeechRenditionRecord };

export type ListSpeechRenditionsQuery = {
  rating?: SpeechRenditionRating | "unrated";
  limit?: number;
};

export type ListSpeechRenditionsResponse = { renditions: SpeechRenditionRecord[] };

export const SPEECH_ROUTES = {
  /**
   * Produce (or return the cached) spoken rendition of one reply. A POST
   * because a miss spends a model turn; the caching is an optimisation, not a
   * promise that this is a read.
   */
  createRendition: defineRoute<
    void,
    void,
    CreateSpeechRenditionRequest,
    CreateSpeechRenditionResponse
  >("POST", "/api/speech/renditions"),
  rateRendition: defineRoute<
    { renditionId: string },
    void,
    RateSpeechRenditionRequest,
    RateSpeechRenditionResponse
  >("POST", "/api/speech/renditions/:renditionId/rating"),
  /**
   * The improvement loop, available from day one: `?rating=bad` is the list of
   * renditions a listener rejected, readable without a review screen.
   */
  listRenditions: defineRoute<void, ListSpeechRenditionsQuery, void, ListSpeechRenditionsResponse>(
    "GET",
    "/api/speech/renditions",
  ),
} as const;
