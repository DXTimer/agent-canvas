/**
 * The daemon-owned rows behind spoken renditions.
 *
 * Uses a structural database type, module-level row mappers,
 * and `createSpeechStore` returning closures against an interface
 * declared in `./types.ts`.
 *
 * One difference, and it is the important one. The row mappers and the two
 * statement helpers are exported because the WRITES do not run here — they run
 * on the database worker, which imports these functions and calls them on its
 * own connection (see `db/worker/db-ops.ts`). The store's write methods are
 * therefore async and dispatch through the client. Reads stay synchronous on
 * the caller's connection, which is what every other read in the daemon does.
 */
import { randomUUID } from "node:crypto";
import type {
  SpeechRenditionLookup,
  SpeechRenditionRating,
  SpeechRenditionRecord,
  SpeechRenditionVariant,
} from "@agent-canvas/shared";
import type { DbClient } from "../db/worker/db-client";
import type { ListSpeechRenditionsInput, SpeechStore } from "./types";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type SpeechDatabase = {
  prepare(sql: string): Statement;
};

/** Named so `db-ops.ts` and the store cannot drift apart silently. */
export type InsertSpeechRenditionPayload = {
  id: string;
  sourceHash: string;
  sessionId: string | null;
  sourceText: string;
  spokenText: string;
  promptVersion: string;
  model: string | null;
  variant: string;
  lookupsJson: string | null;
  createdAt: string;
};

/** Never let one bad rendition's tool log grow the row without bound. */
export const SPEECH_RENDITION_LOOKUP_LIMIT = 40;

const DEFAULT_LIST_LIMIT = 100;

function text(value: unknown): string {
  return typeof value === "string" ? value : String(value);
}

function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : text(value);
}

/**
 * `lookups_json` is written by us and read back by us, but it is derived from
 * model tool calls, so a malformed or absent value must degrade to "we do not
 * know what it read" rather than fail the read that surfaces the rendition.
 */
function lookupsFromJson(value: unknown): SpeechRenditionLookup[] {
  if (value === null || value === undefined) return [];
  try {
    const parsed = JSON.parse(text(value)) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is { tool: unknown; input: unknown } =>
          Boolean(item) && typeof item === "object",
      )
      .map((item) => ({ tool: text(item.tool), input: item.input }));
  } catch {
    return [];
  }
}

export function speechRenditionFromRow(row: Record<string, unknown>): SpeechRenditionRecord {
  const rating = nullableText(row.rating);
  return {
    id: text(row.id),
    sourceHash: text(row.source_hash),
    sessionId: nullableText(row.session_id),
    sourceText: text(row.source_text),
    spokenText: text(row.spoken_text),
    promptVersion: text(row.prompt_version),
    model: nullableText(row.model),
    variant: text(row.variant) as SpeechRenditionVariant,
    lookups: lookupsFromJson(row.lookups_json),
    createdAt: text(row.created_at),
    rating: rating === "good" || rating === "bad" ? rating : null,
    ratedAt: nullableText(row.rated_at),
  };
}

export function selectSpeechRenditionByHash(
  db: SpeechDatabase,
  sourceHash: string,
): SpeechRenditionRecord | undefined {
  const row = db
    .prepare("SELECT * FROM speech_renditions WHERE source_hash = ? LIMIT 1")
    .get(sourceHash) as Record<string, unknown> | undefined;
  return row ? speechRenditionFromRow(row) : undefined;
}

export function selectSpeechRendition(
  db: SpeechDatabase,
  renditionId: string,
): SpeechRenditionRecord | undefined {
  const row = db
    .prepare("SELECT * FROM speech_renditions WHERE id = ? LIMIT 1")
    .get(renditionId) as Record<string, unknown> | undefined;
  return row ? speechRenditionFromRow(row) : undefined;
}

export function selectSpeechRenditions(
  db: SpeechDatabase,
  input: ListSpeechRenditionsInput,
): SpeechRenditionRecord[] {
  const limit = Math.min(Math.max(input.limit ?? DEFAULT_LIST_LIMIT, 1), 500);
  // Three statements rather than one with a nullable predicate: SQLite cannot
  // use `speech_renditions_rating` for `rating IS ?`, and the whole point of
  // the index is that the "show me the bad ones" read stays a seek.
  const rows =
    input.rating === undefined
      ? db.prepare("SELECT * FROM speech_renditions ORDER BY created_at DESC LIMIT ?").all(limit)
      : input.rating === "unrated"
        ? db
            .prepare(
              "SELECT * FROM speech_renditions WHERE rating IS NULL ORDER BY created_at DESC LIMIT ?",
            )
            .all(limit)
        : db
            .prepare(
              "SELECT * FROM speech_renditions WHERE rating = ? ORDER BY created_at DESC LIMIT ?",
            )
            .all(input.rating, limit);
  return rows.map((row) => speechRenditionFromRow(row as Record<string, unknown>));
}

/**
 * Insert-or-reuse on the cache key, in one statement pair on one connection.
 *
 * `ON CONFLICT DO NOTHING` followed by a read is what makes a concurrent second
 * request for the same reply cheap and correct: the loser of the race gets the
 * winner's row rather than a constraint error or a duplicate. Runs on the
 * worker — it writes, so it must.
 */
export function insertSpeechRenditionRow(
  db: SpeechDatabase,
  row: {
    id: string;
    sourceHash: string;
    sessionId: string | null;
    sourceText: string;
    spokenText: string;
    promptVersion: string;
    model: string | null;
    variant: string;
    lookupsJson: string | null;
    createdAt: string;
  },
): SpeechRenditionRecord {
  db.prepare(
    `INSERT INTO speech_renditions (
       id, source_hash, session_id, source_text, spoken_text,
       prompt_version, model, variant, lookups_json, created_at, rating, rated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
     ON CONFLICT(source_hash) DO NOTHING`,
  ).run(
    row.id,
    row.sourceHash,
    row.sessionId,
    row.sourceText,
    row.spokenText,
    row.promptVersion,
    row.model,
    row.variant,
    row.lookupsJson,
    row.createdAt,
  );
  const stored = selectSpeechRenditionByHash(db, row.sourceHash);
  if (!stored)
    throw new Error(`Speech rendition ${row.sourceHash} vanished immediately after insert.`);
  return stored;
}

/** Runs on the worker. Returns undefined for an id that is not there. */
export function updateSpeechRenditionRatingRow(
  db: SpeechDatabase,
  input: { renditionId: string; rating: SpeechRenditionRating | null; ratedAt: string },
): SpeechRenditionRecord | undefined {
  db.prepare("UPDATE speech_renditions SET rating = ?, rated_at = ? WHERE id = ?").run(
    input.rating,
    // Clearing a rating clears when it was given; a timestamp with no rating
    // reads as "judged" in the improvement loop's list, which it is not.
    input.rating === null ? null : input.ratedAt,
    input.renditionId,
  );
  return selectSpeechRendition(db, input.renditionId);
}

export function createSpeechStore({
  db,
  client,
  now = () => new Date().toISOString(),
  newId = randomUUID,
}: {
  db: SpeechDatabase;
  client: DbClient;
  now?: () => string;
  newId?: () => string;
}): SpeechStore {
  return {
    getRenditionByHash: (sourceHash) => selectSpeechRenditionByHash(db, sourceHash),
    getRendition: (renditionId) => selectSpeechRendition(db, renditionId),
    listRenditions: (input) => selectSpeechRenditions(db, input),

    insertRendition: (input) =>
      client.call("insert_speech_rendition", {
        id: newId(),
        sourceHash: input.sourceHash,
        sessionId: input.sessionId,
        sourceText: input.sourceText,
        spokenText: input.spokenText,
        promptVersion: input.promptVersion,
        model: input.model,
        variant: input.variant,
        lookupsJson:
          input.lookups.length > 0
            ? JSON.stringify(input.lookups.slice(0, SPEECH_RENDITION_LOOKUP_LIMIT))
            : null,
        createdAt: now(),
      } satisfies InsertSpeechRenditionPayload),

    rateRendition: (renditionId, rating) =>
      client.call("rate_speech_rendition", { renditionId, rating, ratedAt: now() }),
  };
}
