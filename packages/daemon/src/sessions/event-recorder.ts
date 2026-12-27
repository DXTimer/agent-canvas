import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type {
  EventLevel,
  NormalizedEventRecord,
  NormalizedEventType,
  SessionRecord,
  SessionStatus,
  SessionUsageRecord,
  SseDelta,
} from "@agent-canvas/shared";
import type { DbClient } from "../db/worker/db-client";
import { limitEventRecord, limitUtf8Text, TRANSPORT_TEXT_LIMITS } from "../system/payload-limits";
import { eventDedupeHash } from "./event-dedupe";
import {
  insertUsage as insertUsageIntoStore,
  updateSessionAdapterParentSessionId as updateSessionAdapterParentSessionIdInStore,
  updateSessionAdapterSessionId as updateSessionAdapterSessionIdInStore,
  updateSessionStatus as updateSessionStatusInStore,
} from "./store";

type EventRecorderStatement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type EventRecorderDatabase = {
  prepare(sql: string): EventRecorderStatement;
};

export function createSessionEventRecorder({
  db,
  client,
  rawEventDir,
  getSession,
  emitDelta,
  createAttentionFromEventAsync,
  now,
}: {
  db: EventRecorderDatabase;
  client: DbClient;
  rawEventDir: string;
  getSession: (sessionId: string) => SessionRecord | undefined;
  emitDelta: (delta: SseDelta) => void;
  /** The ingest path's variant: persists through the worker, so it is awaited. */
  createAttentionFromEventAsync: (event: NormalizedEventRecord) => Promise<void>;
  now: () => string;
}) {
  const updateSessionStatus = (sessionId: string, status: SessionStatus) => {
    const current = getSession(sessionId);
    if (!current) return false;
    const reopensDisposition =
      current.disposition !== undefined &&
      current.disposition !== "open" &&
      (status === "queued" ||
        status === "starting" ||
        status === "running" ||
        status === "needs_attention");
    if (current.status === status && !reopensDisposition) return false;
    const updatedAt = now();
    const stoppedAt = ["failed", "finished", "stopped"].includes(status) ? updatedAt : null;
    updateSessionStatusInStore(db, sessionId, status, updatedAt, stoppedAt);
    const session = getSession(sessionId);
    if (session) emitDelta({ kind: "session_status", session });
    return true;
  };

  const updateSessionAdapterSessionId = (sessionId: string, adapterSessionId: string) => {
    const normalized = adapterSessionId.trim();
    if (!normalized) return;
    const current = getSession(sessionId);
    if (!current || current.adapterSessionId) return;
    updateSessionAdapterSessionIdInStore(db, sessionId, normalized, now());
    const session = getSession(sessionId);
    if (session) emitDelta({ kind: "session_status", session });
  };

  const updateSessionAdapterParentSessionId = (
    sessionId: string,
    adapterParentSessionId: string,
  ) => {
    const normalized = adapterParentSessionId.trim();
    if (!normalized) return;
    updateSessionAdapterParentSessionIdInStore(db, sessionId, normalized, now());
    const session = getSession(sessionId);
    if (session) emitDelta({ kind: "session_status", session });
  };

  type RecordEventOptions = {
    level?: EventLevel;
    body?: string;
    raw?: unknown;
    /** Ask the database to skip this row if an identical one is already there. */
    skipIfRecorded?: boolean;
  };

  /**
   * Builds the row and appends its raw line. Main-thread work by nature: it
   * generates an id, stamps the clock and truncates to the transport limits.
   *
   * The raw line is written BEFORE the row, which is the opposite of what
   * `recordUsageAsync` does — deliberately. That rule was never "database
   * before file"; it was "do not log raw lines for records that never land",
   * and it applied because usage has a rejection path. Recording an event has
   * none: every call inserts. So both orderings write the same lines, and the
   * only difference is what a crash between them leaves behind — an orphan raw
   * line, which is a harmless diagnostic, rather than a row pointing at a file
   * missing its own line, which is a misleading one.
   */
  const buildEventRecord = (
    sessionId: string,
    type: NormalizedEventType,
    summary: string,
    options: RecordEventOptions,
  ) => {
    const rawRef = options.raw ? join(rawEventDir, `${sessionId}.jsonl`) : undefined;
    if (options.raw) {
      appendFileSync(rawRef!, `${JSON.stringify({ timestamp: now(), value: options.raw })}\n`);
    }
    return limitEventRecord({
      id: randomUUID(),
      sessionId,
      type,
      level: options.level ?? "info",
      summary,
      body: options.body,
      timestamp: now(),
      rawRef,
    });
  };

  /** Everything that must follow the row reaching the database, in order. */
  const afterEventRecorded = async (event: NormalizedEventRecord) => {
    emitDelta({ kind: "event", event });
    await createAttentionFromEventAsync(event);
  };

  /**
   * Record one human/domain audit event. Provider facts use canonical ingestion.
   *
   * The insert is on the worker, and this is now the only way to record an
   * event — the synchronous sibling is gone. While both existed, every call
   * site was a chance to pick the one that wrote on the thread serving
   * terminals, and nothing but discipline stopped it.
   *
   * The tail stays on this thread. `createAttentionFromEvent` is not a plain
   * write: it reads existing items, applies its own limits and emits its own
   * delta, and that read-decide-write has an envelope of its own to be cut
   * deliberately when attention moves. Splitting it under this step's pressure
   * is how such an invariant gets dropped. It is also not the contention that
   * killed a boot: by the time the await returns, the worker's insert has
   * COMMITTED and released the write lock, so the only overlap left is with the
   * worker's next queued operation — both short WAL writes, which is what
   * `busy_timeout` is configured to absorb.
   *
   * Cross-source duplicates are refused by the database, not by the caller.
   * `eventAlreadyRecorded` reads the main connection and cannot see a row in
   * flight to the worker, so events whose substance another source may already
   * have reported are marked `dedupeOnRecord` by their mapper and pass
   * `skipIfRecorded` here; the operation re-checks the dedupe hash inside its
   * write transaction. A refused row returns undefined and nothing follows it.
   *
   * The flag is deliberately not universal: applied to every event it would
   * swallow legitimate repeats — the same tool run twice with identical
   * arguments — that every other source relies on landing.
   */
  const recordEvent = async (
    sessionId: string,
    type: NormalizedEventType,
    summary: string,
    options: RecordEventOptions = {},
  ) => {
    const event = buildEventRecord(sessionId, type, summary, options);
    const { inserted } = await client.call("insert_session_event", {
      event,
      skipIfRecorded: options.skipIfRecorded,
    });
    // Nothing follows a row that was not written: no delta for a client to fold
    // in, no attention item, no canvas finalization.
    if (!inserted) return undefined;
    await afterEventRecorded(event);
    return event;
  };

  type RecordUsageOptions = {
    raw?: unknown;
    idSeed?: string;
    timestamp?: string;
    replaceExisting?: boolean;
  };

  /**
   * Assembles the row from the caller's partial usage plus whatever the session
   * knows. Deliberately shared by both variants below, and deliberately left on
   * this thread: it reads in-memory session state and generates an id, so
   * sending it to the worker would buy nothing and cost a round trip.
   */
  const buildUsageRecord = (
    sessionId: string,
    usage: Omit<SessionUsageRecord, "id" | "sessionId" | "timestamp" | "rawRef">,
    options: RecordUsageOptions,
  ): SessionUsageRecord => {
    const session = getSession(sessionId);
    return {
      id: options.idSeed ?? randomUUID(),
      sessionId,
      ...usage,
      hostId: usage.hostId ?? session?.hostId,
      runtimeAdapter: usage.runtimeAdapter ?? session?.runtimeAdapter,
      sessionTitle: usage.sessionTitle ?? session?.title,
      sessionStatus: usage.sessionStatus ?? session?.status,
      timestamp: options.timestamp ?? now(),
      rawRef: options.raw ? join(rawEventDir, `${sessionId}.usage.jsonl`) : undefined,
    };
  };

  const appendRawUsage = (record: SessionUsageRecord, raw: unknown) => {
    appendFileSync(
      record.rawRef!,
      `${JSON.stringify({ timestamp: record.timestamp, value: raw })}\n`,
    );
  };

  const recordUsage = (
    sessionId: string,
    usage: Omit<SessionUsageRecord, "id" | "sessionId" | "timestamp" | "rawRef">,
    options: RecordUsageOptions = {},
  ) => {
    const usageRecord = buildUsageRecord(sessionId, usage, options);

    const existing = db
      .prepare("SELECT id FROM session_usage WHERE id = ? LIMIT 1")
      .get(usageRecord.id);
    if (existing && !options.replaceExisting) return undefined;

    if (options.raw) appendRawUsage(usageRecord, options.raw);

    insertUsageIntoStore(db, usageRecord);
    emitDelta({ kind: "usage", usage: usageRecord });
    return usageRecord;
  };

  /**
   * The same recording, with the check-and-write done in one worker operation.
   *
   * Only the runtime-event ingest path uses this. Its check-then-insert is a
   * read-decide-write that a single thread used to make atomic for nothing;
   * issued as two round trips it would let two reports of the same usage id
   * both find the row absent. `record_usage` fuses them, so the decision and
   * the write cannot be pulled apart.
   *
   * The remaining callers stay on the synchronous variant above, which writes
   * on this thread's own connection. That leaves a window where two connections
   * write `session_usage`, and it is benign by construction: the ids collide
   * only when both sides describe the SAME provider event, the statement is an
   * upsert of equivalent content, and the rollups are recomputed from the table
   * rather than incremented, so last-writer-wins converges either way. The
   * window closes when the ingestors move in Step 5.
   *
   * Ordering differs from the synchronous variant in one visible way: the raw
   * line is appended AFTER the row commits rather than before. Appending first
   * would mean writing a raw line for every duplicate the pre-check rejects,
   * which on these retry-heavy paths would fill the diagnostic log with entries
   * that correspond to no row. A crash between the two now leaves a row whose
   * `rawRef` file lacks its line — a missing diagnostic rather than a
   * misleading one, which is the better of the two failures.
   */
  const recordUsageAsync = async (
    sessionId: string,
    usage: Omit<SessionUsageRecord, "id" | "sessionId" | "timestamp" | "rawRef">,
    options: RecordUsageOptions = {},
  ) => {
    const usageRecord = buildUsageRecord(sessionId, usage, options);

    // A batch of one. The live path and a replay differ only in batch size,
    // so they share the operation rather than each having their own.
    const [result] = await client.call("record_usage_batch", {
      entries: [{ record: usageRecord, replaceExisting: options.replaceExisting }],
    });
    if (!result?.inserted) return undefined;

    if (options.raw) appendRawUsage(usageRecord, options.raw);

    // Emitted only now: a client must never fold in a usage delta for a row
    // that is not yet durable.
    emitDelta({ kind: "usage", usage: usageRecord });
    return usageRecord;
  };

  /**
   * Record many usage rows in one operation.
   *
   * The chunking unit for replay. A reattach re-reads a whole transcript, and
   * two thirds of its lines carry usage, so writing them one round trip at a
   * time would hold the single write lane for the length of the file and delay
   * every live session's delta behind it. One transaction per chunk bounds that
   * to the chunk's own duration.
   *
   * Records are built here, on this thread, for the same reason single ones
   * are: it reads in-memory session state and generates ids, so sending it
   * across would buy nothing.
   *
   * Raw lines are held until the operation resolves and then written only for
   * rows that landed — the rule usage has followed since it acquired a
   * rejection path. They are concatenated per file so a chunk costs one write
   * per transcript rather than one per record, and the buffer is bounded by the
   * chunk size.
   */
  const recordUsageBatchAsync = async (
    entries: {
      sessionId: string;
      usage: Omit<SessionUsageRecord, "id" | "sessionId" | "timestamp" | "rawRef">;
      options?: RecordUsageOptions;
    }[],
  ): Promise<(SessionUsageRecord | undefined)[]> => {
    if (!entries.length) return [];

    const built = entries.map((entry) => {
      const options = entry.options ?? {};
      return {
        record: buildUsageRecord(entry.sessionId, entry.usage, options),
        options,
      };
    });

    const results = await client.call("record_usage_batch", {
      entries: built.map(({ record, options }) => ({
        record,
        replaceExisting: options.replaceExisting,
      })),
    });

    // One append per file for the whole chunk, in batch order.
    const rawByFile = new Map<string, string[]>();
    for (const [index, { record, options }] of built.entries()) {
      if (!results[index]?.inserted || !options.raw || !record.rawRef) continue;
      const lines = rawByFile.get(record.rawRef) ?? [];
      lines.push(`${JSON.stringify({ timestamp: record.timestamp, value: options.raw })}\n`);
      rawByFile.set(record.rawRef, lines);
    }
    for (const [rawRef, lines] of rawByFile) appendFileSync(rawRef, lines.join(""));

    // Emitted after the write, in batch order, only for rows that landed.
    return built.map(({ record }, index) => {
      if (!results[index]?.inserted) return undefined;
      emitDelta({ kind: "usage", usage: record });
      return record;
    });
  };

  /**
   * Matched on the stored dedupe hash rather than on the three columns it
   * stands for. Spelled out longhand this is a scan of every event the session
   * has recorded, with each full body materialised to compare — linear in the
   * session's history, run once per ingested transcript line, on the thread
   * that also serves every terminal WebSocket. See `event-dedupe.ts`.
   *
   * The limits applied here must stay identical to the ones `recordEvent`
   * applies via `limitEventRecord`, since the row was hashed after truncation.
   */
  const eventAlreadyRecorded = (
    sessionId: string,
    type: NormalizedEventType,
    summary: string,
    body?: string,
  ) =>
    Boolean(
      db
        .prepare(
          `
      SELECT id FROM events
      WHERE session_id = ? AND dedupe_hash = ?
      LIMIT 1
    `,
        )
        .get(
          sessionId,
          eventDedupeHash(
            type,
            limitUtf8Text(summary, TRANSPORT_TEXT_LIMITS.eventSummaryBytes),
            limitUtf8Text(body, TRANSPORT_TEXT_LIMITS.eventBodyBytes),
          ),
        ),
    );

  return {
    updateSessionStatus,
    updateSessionAdapterSessionId,
    updateSessionAdapterParentSessionId,
    recordEvent,
    recordUsage,
    recordUsageAsync,
    recordUsageBatchAsync,
    eventAlreadyRecorded,
  };
}
