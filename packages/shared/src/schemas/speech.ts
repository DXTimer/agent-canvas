/**
 * Trust-boundary schemas for spoken renditions.
 *
 * Two boundaries, two strictnesses:
 *
 * - The HTTP mutation bodies are LOOSE. Browser and daemon are not guaranteed
 *   to be the same deploy unit across a rolling upgrade, so an unrecognised
 *   field is a version skew, not an attack.
 * - `spokenRenditionSchema` parses the rewriter model's structured output,
 *   which is genuinely untrusted — it was produced from agent-generated text
 *   that a prompt injection could have reached. It is STRICT: exactly one
 *   field, nothing else accepted, and the caller only ever reads `spokenText`.
 */
import { z } from "zod";
import type {
  CreateSpeechRenditionRequest,
  ListSpeechRenditionsQuery,
  RateSpeechRenditionRequest,
} from "../api-routes-speech";

/**
 * The ceiling on a reply handed to the rewriter.
 *
 * Generous enough for any reply a human would sit and listen to, and small
 * enough that the prompt stays bounded. Longer text is rejected rather than
 * silently truncated: a rendition of half a reply is worse than no rendition,
 * because the fallback reads the whole thing.
 */
export const SPEECH_SOURCE_TEXT_MAX_CHARS = 40_000;

/** What the model is allowed to return. Only `spokenText` is ever used. */
export const spokenRenditionSchema = z.strictObject({
  spokenText: z.string().min(1),
});

export type SpokenRendition = z.infer<typeof spokenRenditionSchema>;

/** The same shape as a JSON Schema, for the SDK's structured-output option. */
export const SPOKEN_RENDITION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    spokenText: { type: "string" },
  },
  required: ["spokenText"],
} as const;

export const createSpeechRenditionRequestSchema: z.ZodType<CreateSpeechRenditionRequest> =
  z.looseObject({
    sessionId: z.string().min(1),
    text: z.string().min(1).max(SPEECH_SOURCE_TEXT_MAX_CHARS),
  });

export const rateSpeechRenditionRequestSchema: z.ZodType<RateSpeechRenditionRequest> =
  z.looseObject({
    rating: z.enum(["good", "bad"]).nullable(),
  });

export const listSpeechRenditionsQuerySchema: z.ZodType<ListSpeechRenditionsQuery> = z.looseObject({
  rating: z.enum(["good", "bad", "unrated"]).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
