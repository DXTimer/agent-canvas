/**
 * The speech subsystem's injected seams.
 *
 * Interfaces live here and implementations in the store and service,
 * so a test can drive the HTTP surface or
 * the rendition service without a database or a model.
 */
import type {
  SpeechRenditionLookup,
  SpeechRenditionRating,
  SpeechRenditionRecord,
  SpeechRenditionVariant,
} from "@agent-canvas/shared";

export type InsertSpeechRenditionInput = {
  sourceHash: string;
  sessionId: string | null;
  sourceText: string;
  spokenText: string;
  promptVersion: string;
  model: string | null;
  variant: SpeechRenditionVariant;
  lookups: SpeechRenditionLookup[];
};

export type ListSpeechRenditionsInput = {
  /** "unrated" selects the rows nobody has judged yet. */
  rating?: SpeechRenditionRating | "unrated";
  limit?: number;
};

/**
 * Reads are synchronous on the caller's connection; writes are async because
 * they go through the database worker. The asymmetry is deliberate and is the
 * house rule — a write on the main connection after the server starts serving
 * is what `AGENT_CANVAS_STRICT_MAIN_WRITES=1` exists to catch.
 */
export type SpeechStore = {
  getRenditionByHash(sourceHash: string): SpeechRenditionRecord | undefined;
  getRendition(renditionId: string): SpeechRenditionRecord | undefined;
  listRenditions(input: ListSpeechRenditionsInput): SpeechRenditionRecord[];
  /** Idempotent on `sourceHash`: a concurrent second writer gets the first row. */
  insertRendition(input: InsertSpeechRenditionInput): Promise<SpeechRenditionRecord>;
  rateRendition(
    renditionId: string,
    rating: SpeechRenditionRating | null,
  ): Promise<SpeechRenditionRecord | undefined>;
};
