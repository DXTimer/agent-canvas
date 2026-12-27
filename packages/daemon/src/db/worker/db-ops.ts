import {
  findCodexPtySessionReference,
  findCodexSessionFileById,
  findCodexSessionId,
} from "../../terminal/codex-session-discovery";
import { readRuntimeJsonlPage, readRuntimeJsonlLast } from "../../terminal/runtime-jsonl-reader";
import { limitRuntimeEvent } from "../../system/payload-limits";
import { conversationToolOutputPage } from "../../sessions/conversation-tool-output";
import { commitRuntimeEvent, type RuntimeEventCommit } from "../../sessions/runtime-event-commit";
import {
  conversationRelocationPage,
  importConversationRelocation,
} from "../../sessions/conversation-relocation-store";
import {
  recordProviderLifecycleFailure,
  type ProviderLifecycleFailure,
} from "../../sessions/provider-runtime/retained-diagnostics";
import {
  hideRewoundConversationTurns,
  saveConversationOperation,
  type ConversationOperation,
} from "../../sessions/conversation-operations";
import { linkSourceControlPullRequest } from "../../pull-requests/source-control-associations";
import {
  saveConversationAnswer,
  type ConversationAnswerIntent,
} from "../../sessions/conversation-answers";
/**
 * The operation registry: the entire vocabulary of things that may touch the
 * database.
 *
 * The vocabulary is NOT invented here. It is the existing store-module export
 * surface — `listBootstrapSessions`, `insertRuntimeEvent`, `updateSessionStatus`
 * and their peers — bound to names. Those functions move to this thread
 * verbatim: still synchronous, still `(db, args) => result`, still covered by
 * the tests they already have. That is what keeps this a relocation rather than
 * a rewrite, and what stops it drifting into a hand-rolled ORM: there is no
 * abstraction to design, only a lookup table.
 *
 * It also preserves the property that made the synchronous daemon correct.
 * Read-decide-write sequences (`getSession`, inspect, then write) are atomic
 * today purely because no other JavaScript can interleave between the
 * statements. Each such sequence becomes ONE operation, so it still executes as
 * one uninterrupted synchronous block — on this thread instead of the main one.
 * Making the 861 individual call sites async would have inserted an
 * interleaving point between every pair of formerly adjacent statements, in
 * flows no review could enumerate.
 *
 * Operations are added a cluster at a time as each module is relocated. This
 * file starting nearly empty is the plan working, not a stub.
 *
 * THREE RULES, each of which cost us something to learn:
 *
 *  1. EVERY connection sets `busy_timeout`. Only the worker did once, and the
 *     daemon died on the first contended write. See `openDaemonConnection`,
 *     which is now the only way any connection is opened.
 *
 *  2. An operation that WRITES ANYWHERE AFTER ITS FIRST READ must use
 *     `.immediate()`. A deferred transaction takes a read lock and then has to
 *     upgrade it, and SQLite refuses to wait on that upgrade even with
 *     `busy_timeout` set — because a waiting upgrade can deadlock — so it fails
 *     instantly with SQLITE_BUSY. A pure-read operation may stay deferred.
 *
 *  3. NO UNBOUNDED OPERATION. Work must not grow with the database. The worker
 *     runs one operation at a time on one thread, so a scan that gets slower as
 *     history accumulates does not merely take longer — it head-of-line blocks
 *     every write behind it, which delays the SSE deltas those writes gate. A
 *     job that must cover everything is a sequence of bounded operations with
 *     yields between them, not one large one. Note this is a property of the
 *     THREAD, not the connection: giving a long read its own connection changes
 *     which lock it holds, not which thread it occupies.
 *
 *  4. AN OPERATION THAT BATCHES MUST HOIST ITS DERIVED-STATE MAINTENANCE to
 *     once per transaction, not once per row — otherwise rule 3's bound is
 *     fiction. `record_usage_batch` rebuilds rollup buckets once at the end;
 *     doing it per row, as the single-record path does, made a batch quadratic
 *     in its own size and slower than not batching at all.
 */

import type { Database } from "bun:sqlite";
import { MAESTRO_DB_OPS } from "../../maestro/store";
import { contextFromRow } from "../../contexts/records";
import {
  deleteConversation,
  conversationHistory,
  saveConversationSubmission,
  saveConversationAttachment,
} from "../../sessions/conversation-store";
import type { ConversationSubmission, ConversationAttachment } from "@agent-canvas/shared";
import {
  beginApprovalAction,
  finishApprovalAction,
  deleteApprovals,
  listApprovals,
  type ApprovalActionInput,
} from "../../sessions/approval-lifecycle-store";
import type {
  AttentionItemRecord,
  NormalizedEventRecord,
  RuntimeEvent,
  SessionRecord,
  SessionStatus,
  SessionUsageRecord,
  SpeechRenditionRating,
  SpeechRenditionRecord,
} from "@agent-canvas/shared";
import { persistAttention, resolveSessionAttentionItems } from "../../attention/store";
import { insertExternalDataAuditRow, type ExternalDataAuditRow } from "../../external-data/audit";
import {
  recordBootstrapFailure,
  recordBootstrapSuccessRow,
  type BootstrapSuccessRow,
} from "../../bootstrap/cache-store";
import { sourceDerivedResourceFromRow } from "../../external-data/records";
import type { SourceDerivedResourceRecord } from "@agent-canvas/shared";
import {
  assertContentBlobKnown,
  deleteContentHoldRow,
  insertContentHoldRow,
  type ContentHoldRow,
} from "../../external-data/lifecycle/holds-store";
import { eventDedupeHash } from "../../sessions/event-dedupe";
import {
  insertSpeechRenditionRow,
  updateSpeechRenditionRatingRow,
  type InsertSpeechRenditionPayload,
} from "../../speech/store";
import { rebuildUsageRollupBuckets, type UsageRollupBucket } from "../../usage/rollup-store";
import {
  deleteRuntimeEvents,
  listRuntimeEvents,
  listSequencedRuntimeEvents,
  listSessionUsageEventsAfter,
  getSession,
  insertEvent,
  insertUsageRow,
  updateSessionStatus,
} from "../../sessions/store";

export type DbOpHandler<Payload, Result> = (db: Database, payload: Payload) => Result;

/**
 * `health` exists so the transport can be proven end to end before a single
 * real operation depends on it, and so a started worker can be shown to be
 * answering rather than merely spawned.
 */
/**
 * Rolls back a completion whose outputs disagree with what is already stored.
 * A sentinel rather than a message: it must be distinguishable from a real
 * database failure, which has to keep propagating.
 */
class NondeterministicOutput extends Error {}

export const DB_OPS = {
  ...MAESTRO_DB_OPS,
  read_usage_events: ((db, payload) =>
    db.transaction(() =>
      listSessionUsageEventsAfter(db, payload.sessionId, payload.afterSequence),
    )()) as DbOpHandler<
    { sessionId: string; afterSequence: number },
    ReturnType<typeof listSessionUsageEventsAfter>
  >,
  read_retained_runtime_events: ((db, payload) =>
    db.transaction(() =>
      listRuntimeEvents(db, payload.sessionId, payload.limit ?? 2000),
    )()) as DbOpHandler<
    { sessionId: string; limit?: number },
    import("@agent-canvas/shared").RuntimeEvent[]
  >,
  find_codex_rollout_path: ((_db, payload) =>
    findCodexSessionFileById(payload.nativeId, payload.codexHome)) as DbOpHandler<
    { nativeId: string; codexHome?: string },
    string
  >,
  discover_codex_session_id: ((db, payload) => {
    const reference = findCodexPtySessionReference(payload.codexHome);
    if (reference) return reference;
    const row = db
      .prepare("SELECT * FROM filesystem_contexts WHERE id = ?")
      .get(payload.session.contextId) as Record<string, unknown> | undefined;
    return row ? findCodexSessionId(payload.session, [contextFromRow(row)]) : "";
  }) as DbOpHandler<
    {
      session: SessionRecord;
      codexHome?: string;
    },
    string
  >,
  read_runtime_jsonl_page: ((_db, payload) => readRuntimeJsonlPage(payload)) as DbOpHandler<
    Parameters<typeof readRuntimeJsonlPage>[0],
    ReturnType<typeof readRuntimeJsonlPage>
  >,
  read_runtime_jsonl_last: ((_db, payload) => readRuntimeJsonlLast(payload.path)) as DbOpHandler<
    { path: string },
    ReturnType<typeof readRuntimeJsonlLast>
  >,
  read_conversation_history: ((db, payload) =>
    db.transaction(() =>
      conversationHistory(db, payload.sessionId, payload.beforeSequence, payload.limit),
    )()) as DbOpHandler<
    { sessionId: string; beforeSequence?: number; limit?: number },
    ReturnType<typeof conversationHistory>
  >,
  read_tool_output: ((db, payload) =>
    db.transaction(() => conversationToolOutputPage(db, payload))()) as DbOpHandler<
    Parameters<typeof conversationToolOutputPage>[1],
    ReturnType<typeof conversationToolOutputPage>
  >,
  read_runtime_snapshot: ((db, payload) =>
    db.transaction(() => {
      const page =
        payload.includeEvents === false
          ? undefined
          : conversationHistory(
              db,
              payload.sessionId,
              undefined,
              Math.min(payload.limit ?? 100, 100),
            );
      const state = db
        .prepare("SELECT last_sequence FROM conversation_state WHERE session_id = ?")
        .get(payload.sessionId) as { last_sequence: number } | undefined;
      // An empty visible page can mean all turns were hidden. Never resurrect
      // those turns from a legacy replay row; that fallback is only for bundles
      // with no canonical conversation records at all.
      const hasHistory = !!db
        .prepare("SELECT 1 FROM conversation_items WHERE session_id = ? LIMIT 1")
        .get(payload.sessionId);
      const events =
        payload.includeEvents === false
          ? []
          : hasHistory
            ? page!.events
            : listSequencedRuntimeEvents(
                db,
                payload.sessionId,
                undefined,
                Math.min(payload.limit ?? 100, 100),
              );
      return {
        events,
        lastSequence:
          state?.last_sequence ?? events.reduce((n, item) => Math.max(n, item.sequence), 0),
        reset: true,
        approvals: listApprovals(db, payload.sessionId),
      };
    })()) as DbOpHandler<
    { sessionId: string; limit?: number; includeEvents?: boolean },
    import("@agent-canvas/shared").RuntimeEventsResponse
  >,
  record_provider_lifecycle_failure: ((db, payload) =>
    db.transaction(() => recordProviderLifecycleFailure(db, payload)).immediate()) as DbOpHandler<
    ProviderLifecycleFailure,
    void
  >,
  conversation_relocation_page: ((db, payload) =>
    conversationRelocationPage(db, payload)) as DbOpHandler<
    Parameters<typeof conversationRelocationPage>[1],
    ReturnType<typeof conversationRelocationPage>
  >,
  import_conversation_relocation: ((db, payload) =>
    importConversationRelocation(db, payload)) as DbOpHandler<
    Parameters<typeof importConversationRelocation>[1],
    ReturnType<typeof importConversationRelocation>
  >,
  save_conversation_answer: ((db, payload) =>
    db.transaction(() => saveConversationAnswer(db, payload)).immediate()) as DbOpHandler<
    ConversationAnswerIntent,
    import("@agent-canvas/shared").RuntimeUserInputResponse
  >,
  expire_conversation_draft_attachments: ((db, payload) => {
    return db
      .prepare(
        "DELETE FROM conversation_attachments WHERE session_id LIKE 'draft:%' AND created_at < ? RETURNING record_json",
      )
      .all(payload.before) as { record_json: string }[];
  }) as DbOpHandler<{ before: string }, { record_json: string }[]>,
  link_source_control_pull_request: ((db, payload) =>
    linkSourceControlPullRequest(db, payload.sessionId, payload.pullRequest)) as DbOpHandler<
    { sessionId: string; pullRequest: import("@agent-canvas/shared").SourceControlPullRequest },
    void
  >,
  save_conversation_operation: ((db, payload) =>
    saveConversationOperation(db, payload)) as DbOpHandler<ConversationOperation, void>,
  confirm_conversation_rewind: ((db, operation) =>
    db
      .transaction(() => {
        hideRewoundConversationTurns(db, operation);
        saveConversationOperation(db, {
          ...operation,
          state: "confirmed",
          error: undefined,
          updatedAt: new Date().toISOString(),
        });
      })
      .immediate()) as DbOpHandler<ConversationOperation, void>,
  hide_rewound_conversation_turns: ((db, payload) =>
    db.transaction(() => hideRewoundConversationTurns(db, payload)).immediate()) as DbOpHandler<
    { sessionId: string; threadId: string; retainedTurnIds: string[] },
    void
  >,
  claim_conversation_attachments: ((db, payload) =>
    db
      .transaction(() => {
        for (const id of payload.ids) {
          const row = db
            .prepare("SELECT session_id FROM conversation_attachments WHERE attachment_id = ?")
            .get(id) as { session_id: string } | undefined;
          if (
            !row ||
            (row.session_id !== payload.draftScope && row.session_id !== payload.sessionId)
          )
            throw new Error("Draft attachment is unavailable or belongs to another session.");
        }
        for (const id of payload.ids) {
          db.prepare(
            "UPDATE conversation_attachments SET session_id = ?, record_json = json_set(record_json, '$.url', ?) WHERE attachment_id = ?",
          ).run(
            payload.sessionId,
            `/api/sessions/${encodeURIComponent(payload.sessionId)}/conversation/attachments/${id}`,
            id,
          );
        }
      })
      .immediate()) as DbOpHandler<{ draftScope: string; sessionId: string; ids: string[] }, void>,
  save_conversation_submission: ((db, payload) =>
    saveConversationSubmission(db, payload)) as DbOpHandler<ConversationSubmission, void>,
  save_conversation_attachment: ((db, payload) =>
    saveConversationAttachment(db, payload.sessionId, payload.attachment)) as DbOpHandler<
    { sessionId: string; attachment: ConversationAttachment },
    void
  >,
  health: ((db) => {
    const row = db.prepare("SELECT 1 AS ok").get() as { ok: number } | undefined;
    return { ok: row?.ok === 1 };
  }) as DbOpHandler<void, { ok: boolean }>,

  /**
   * Persist one runtime event and trim the session's history to the cap.
   *
   * Two statements in one operation because they are one intent: an append that
   * left the trim to a separate round trip could be interrupted between them,
   * and the caller has no use for the intermediate state. The sequence comes
   * back because the SSE delta carries it — the delta is emitted only after
   * this resolves, so a client can never see a sequence that is not durable.
   */
  append_runtime_event: ((db, payload) =>
    db
      .transaction(() => {
        const before = payload.measureWrites
          ? (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n
          : 0;
        const bounded = limitRuntimeEvent(
          payload.event.type === "tool_call"
            ? { ...payload.event, output: undefined }
            : payload.event,
        );
        // Bulk output is spooled transactionally before the compact preview is
        // published. Other fields retain their existing admission limits.
        const event =
          bounded.type === "tool_call" && payload.event.type === "tool_call"
            ? { ...bounded, output: payload.event.output }
            : bounded;
        const result = commitRuntimeEvent(db, event, payload.cap);
        if (payload.measureWrites)
          result.writeCount =
            (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n - before;
        return result;
      })
      .immediate()) as DbOpHandler<
    { event: RuntimeEvent; cap?: number; measureWrites?: boolean },
    RuntimeEventCommit
  >,
  begin_approval_action: ((db, payload) => beginApprovalAction(db, payload)) as DbOpHandler<
    ApprovalActionInput,
    ReturnType<typeof beginApprovalAction>
  >,
  finish_approval_action: ((db, payload) => finishApprovalAction(db, payload)) as DbOpHandler<
    Parameters<typeof finishApprovalAction>[1],
    ReturnType<typeof finishApprovalAction>
  >,

  /**
   * Append one projected event to a session's timeline.
   *
   * Thin on purpose. An operation's size follows its atomicity envelope, and a
   * bare insert's envelope is itself — there is no read to fuse it to, so
   * wrapping it in anything larger would invent a transaction the synchronous
   * daemon never had. It earns its place here on frequency rather than
   * atomicity: this runs once per projected runtime event, on the hot path, and
   * it carries the dedupe-hash computation over the (already truncated) body
   * with it.
   *
   * The record arrives fully built. Id, timestamp and truncation are main-thread
   * concerns, and nothing here needs to travel back.
   */
  insert_session_event: ((db, payload) => {
    if (!payload.skipIfRecorded) {
      insertEvent(db, payload.event);
      return { inserted: true };
    }

    // Read then write, so IMMEDIATE (rule 2). This is the authoritative dedupe
    // boundary: the ingestor's pre-filter reads the main connection and cannot
    // see a row still in flight to this thread, so a cross-source duplicate can
    // reach here even though the pre-filter passed. Checking inside the write
    // transaction is what makes two rows impossible rather than unlikely.
    let inserted = false;
    db.transaction(() => {
      const existing = db
        .prepare("SELECT id FROM events WHERE session_id = ? AND dedupe_hash = ? LIMIT 1")
        .get(
          payload.event.sessionId,
          eventDedupeHash(payload.event.type, payload.event.summary, payload.event.body),
        );
      if (existing) return;
      insertEvent(db, payload.event);
      inserted = true;
    }).immediate();
    return { inserted };
  }) as DbOpHandler<
    { event: NormalizedEventRecord; skipIfRecorded?: boolean },
    { inserted: boolean }
  >,

  /**
   * Apply a runtime event's session-state side effects: the status transition,
   * the resolution of open attention items, or both.
   *
   * Both halves in one operation because the pair IS the behaviour. A session
   * that finishes right after an approval must not keep a stale "NEEDS INPUT"
   * badge, and that only holds if the terminal status and the resolution of the
   * items it invalidates cannot come apart. Single-threaded, nothing could
   * interleave between them; split into two round trips, anything could.
   *
   * It is also strictly better than what it replaces. The old pair was two
   * statements with no transaction — interleave-safe by virtue of the thread,
   * but never crash-atomic. A crash between them left exactly the stale badge
   * the pairing exists to prevent. One transaction fixes that for free.
   *
   * Parameterized rather than named for the terminal case, because the same
   * shape serves every branch: `turn_started` is also status-plus-resolve,
   * `turn_finished` is resolve alone, `needs_attention` is status alone.
   *
   * The decide travels with the write. Whether a status transition is a no-op
   * depends on the session's current status AND on whether it reopens a
   * non-open disposition, which is a read; leaving that on the caller would
   * reintroduce the gap between deciding and acting.
   *
   * Returns what the caller needs to emit from: the session as re-read INSIDE
   * the transaction, and the items this call actually resolved. Emitting from
   * these rather than from a fresh read afterwards means every delta describes
   * the state this write produced, not whatever a later interleaving left.
   */
  update_session_state: ((db, payload) => {
    let updated = false;
    const resolvedAttention: AttentionItemRecord[] = [];

    // IMMEDIATE, not the default deferred. A deferred transaction that reads
    // first (the decide below) takes a read lock and must later UPGRADE it to
    // write — and SQLite refuses to wait on that upgrade even with
    // busy_timeout set, because a waiting upgrade can deadlock against another
    // upgrader. It fails instantly with SQLITE_BUSY instead. Taking the write
    // lock up front is what makes busy_timeout apply, and the contention test
    // for this operation fails without it.
    db.transaction(() => {
      if (payload.status !== undefined) {
        const current = getSession(db, payload.sessionId);
        if (current) {
          // Verbatim from the recorder: a status that reopens a closed
          // disposition is a real transition even when the status matches.
          const reopensDisposition =
            current.disposition !== undefined &&
            current.disposition !== "open" &&
            (payload.status === "queued" ||
              payload.status === "starting" ||
              payload.status === "running" ||
              payload.status === "needs_attention");
          if (current.status !== payload.status || reopensDisposition) {
            updateSessionStatus(
              db,
              payload.sessionId,
              payload.status,
              payload.updatedAt,
              payload.stoppedAt ?? null,
            );
            updated = true;
          }
        }
      }

      if (payload.resolveAttention) {
        resolvedAttention.push(
          ...resolveSessionAttentionItems(
            db,
            payload.sessionId,
            payload.resolvedAt ?? payload.updatedAt,
          ),
        );
      }
    }).immediate();

    return { updated, session: getSession(db, payload.sessionId), resolvedAttention };
  }) as DbOpHandler<
    {
      sessionId: string;
      status?: SessionStatus;
      resolveAttention?: boolean;
      updatedAt: string;
      stoppedAt?: string | null;
      resolvedAt?: string;
    },
    { updated: boolean; session?: SessionRecord; resolvedAttention: AttentionItemRecord[] }
  >,

  /**
   * Upsert one attention item.
   *
   * Thin, like the event insert, and for the same reason: the statement is an
   * upsert keyed on an id derived from the session and type, so there is no
   * read to fuse it to. The item is built and bounded on the main thread; the
   * store bounds it again on the way in, which is idempotent.
   */
  persist_attention: ((db, payload) => {
    persistAttention(db, payload.item);
  }) as DbOpHandler<{ item: AttentionItemRecord }, void>,

  /**
   * Record usage rows, skipping ids already present, and rebuild the rollup
   * buckets they touch ONCE.
   *
   * The id pre-check travels with the write because check-then-insert is the
   * read-decide-write a single thread used to make atomic for nothing: split
   * across round trips, two reports of the same usage id — which ingestors
   * routinely produce, the id being seeded from the provider's own event id —
   * could both find the row absent. `.immediate()` because it reads before it
   * writes; a deferred transaction cannot wait to upgrade its lock (rule 2).
   *
   * Rebuilding once is what makes a batch worth having. `insertUsage` rebuilds
   * per row, so N records landing in one session-day rebuilt that same bucket N
   * times over a set that grew each pass — measured quadratic on a real
   * database, 368ms for 200 records. Collecting the invalidated buckets and
   * rebuilding them together is linear: the same 200 records take 10.3ms, and
   * the per-record cost stops depending on the batch size at all.
   *
   * This is the only usage-write op. The live path is a batch of one — that is
   * the whole difference between live and replay, and keeping a separate
   * single-record op would be the same envelope implemented twice, free to
   * drift.
   */
  record_usage_batch: ((db, payload) => {
    const results: { inserted: boolean }[] = [];

    db.transaction(() => {
      const buckets: UsageRollupBucket[] = [];
      for (const entry of payload.entries) {
        const existing = db
          .prepare("SELECT id FROM session_usage WHERE id = ? LIMIT 1")
          .get(entry.record.id);
        if (existing && !entry.replaceExisting) {
          results.push({ inserted: false });
          continue;
        }
        buckets.push(...insertUsageRow(db, entry.record));
        results.push({ inserted: true });
      }
      // `rebuildUsageRollupBuckets` dedupes what it is handed, so a batch
      // concentrated in one day costs one rebuild rather than one per row.
      if (buckets.length) rebuildUsageRollupBuckets(db, buckets);
    }).immediate();

    return results;
  }) as DbOpHandler<
    // `replaceExisting` is per entry, not per batch: Claude writes one assistant
    // message as several transcript snapshots sharing a message id, which must
    // replace each other, while the other records in the same batch must not.
    { entries: { record: SessionUsageRecord; replaceExisting?: boolean }[] },
    { inserted: boolean }[]
  >,

  /**
   * Replace a source item's full-text index entry.
   *
   * The delete and the insert are one intent — reindexing an item — and were
   * already wrapped in a hand-rolled BEGIN IMMEDIATE with its own COMMIT and
   * ROLLBACK at the call site. That is an operation envelope written out
   * longhand on the main connection; here it is the same envelope where the
   * writes belong, and `.immediate()` says so once instead of three times.
   *
   * IMMEDIATE because the delete precedes the insert: a deferred transaction
   * that has already read cannot wait to upgrade its lock (rule 2), and leaving
   * an item with its old entry removed and no new one is a searchable document
   * silently vanishing.
   */
  replace_source_search_entry: ((db, payload) => {
    db.transaction(() => {
      db.prepare("DELETE FROM source_search WHERE source_item_id = ?").run(payload.itemId);
      db.prepare(
        "INSERT INTO source_search (source_item_id, source_revision_id, title, body, metadata) VALUES (?, ?, ?, ?, ?)",
      ).run(payload.itemId, payload.revisionId, payload.title, payload.body, payload.metadata);
    }).immediate();
  }) as DbOpHandler<
    {
      itemId: string;
      revisionId: string;
      title: string;
      body: string;
      metadata: string;
    },
    void
  >,

  /**
   * Slide a session's orchestration credential expiry, and revoke it.
   *
   * `touch` runs on EVERY runtime event — it is what keeps a working session's
   * credential from idling out — so it is a per-event write, and it was the
   * last one still issued on the main connection after the event and usage
   * clusters moved. Bare updates with no read to fuse, so the operations are
   * thin and the transactions are the statements' own.
   *
   * The predicate stays exactly as it was, host-scoped and conditioned on the
   * session still being live: a credential must not be slid for a session this
   * host no longer owns or that has stopped, and moving the write must not
   * quietly widen what it touches.
   */
  touch_orchestration_capability: ((db, payload) => {
    db.prepare(
      `UPDATE agent_session_orchestration_capabilities
       SET last_used_at = ?,
           expires_at = strftime(
             '%Y-%m-%dT%H:%M:%fZ',
             ?,
             '+' || idle_ttl_seconds || ' seconds'
           )
       WHERE session_id = ?
         AND host_id = ?
         AND state = 'active'
         AND julianday(?) IS NOT NULL
         AND julianday(expires_at) IS NOT NULL
         AND julianday(expires_at) > julianday(?)
         AND (julianday(expires_at) - julianday(?)) * 86400 <= 28800.001
         AND typeof(idle_ttl_seconds) = 'integer'
         AND idle_ttl_seconds BETWEEN 60 AND 28800
         AND EXISTS (
           SELECT 1 FROM sessions
           WHERE sessions.id = agent_session_orchestration_capabilities.session_id
             AND sessions.host_id = ?
             AND sessions.status IN ('created', 'queued', 'starting', 'running', 'needs_attention')
         )`,
    ).run(
      payload.timestamp,
      payload.timestamp,
      payload.sessionId,
      payload.hostId,
      payload.timestamp,
      payload.timestamp,
      payload.timestamp,
      payload.hostId,
    );
  }) as DbOpHandler<{ sessionId: string; hostId: string; timestamp: string }, void>,

  revoke_orchestration_capability: ((db, payload) => {
    db.prepare(
      `UPDATE agent_session_orchestration_capabilities
       SET state = 'revoked', revoked_at = ?
       WHERE session_id = ? AND state = 'active'`,
    ).run(payload.timestamp, payload.sessionId);
  }) as DbOpHandler<{ sessionId: string; timestamp: string }, void>,

  /**
   * Take a content hold, and record taking it, together.
   *
   * A real read-decide-write: the blob must exist before anything is held.
   * `.immediate()` because it reads first (rule 2), and the audit row is
   * inserted inside the same transaction rather than after it — a gain beyond
   * relocation. On the main connection the hold and its audit were sequential
   * but not atomic, so a crash between them left a hold that nothing recorded
   * taking. They can no longer separate.
   *
   * The audit row arrives already validated and sanitised; only the statement
   * belongs here, which is what lets one audit writer serve both connections.
   */
  acquire_content_hold: ((db, payload) => {
    db.transaction(() => {
      assertContentBlobKnown(db, payload.blobSha256);
      insertContentHoldRow(db, payload);
      if (payload.audit) insertExternalDataAuditRow(db, payload.audit);
    }).immediate();
  }) as DbOpHandler<ContentHoldRow & { audit?: ExternalDataAuditRow }, void>,

  /** Release a hold and record releasing it, in one transaction, for the same reason. */
  release_content_hold: ((db, payload) => {
    db.transaction(() => {
      deleteContentHoldRow(db, payload.id);
      if (payload.audit) insertExternalDataAuditRow(db, payload.audit);
    }).immediate();
  }) as DbOpHandler<{ id: string; audit?: ExternalDataAuditRow }, void>,

  /**
   * Queue a derivation.
   *
   * Thin — a bare insert with nothing to fuse. Spelled out rather than taking
   * SQL from the caller: an operation that accepts arbitrary statements is not
   * an operation, it is a tunnel through the boundary this whole design exists
   * to draw, and it would defeat the standing rules about transaction mode and
   * boundedness by making them uninspectable.
   */
  insert_source_derivation: ((db, payload) => {
    db.prepare(
      `
      INSERT OR IGNORE INTO source_derivations (
        id, source_revision_id, processor, processor_version, configuration_hash,
        input_manifest_hash, state, durability, started_at, finished_at,
        error_code, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, NULL, NULL, NULL, ?, ?)
    `,
    ).run(
      payload.id,
      payload.sourceRevisionId,
      payload.processor,
      payload.processorVersion,
      payload.configurationHash,
      payload.inputManifestHash,
      payload.durability,
      payload.createdAt,
      payload.updatedAt,
    );
  }) as DbOpHandler<
    {
      id: string;
      sourceRevisionId: string;
      processor: string;
      processorVersion: string;
      configurationHash: string;
      inputManifestHash: string;
      durability: string;
      createdAt: string;
      updatedAt: string;
    },
    void
  >,

  /**
   * Move a derivation to a terminal state, with the audit that records it.
   *
   * The audit travels inside because the failure path writes one immediately
   * after the state change; split across two connections they would have no
   * ordering at all, which is worse than the sequential-on-one-connection they
   * have today.
   */
  finish_source_derivation: ((db, payload) => {
    db.transaction(() => {
      // `fromState` is the optimistic guard for a transition that races — a
      // run finishing against a cancel. Quarantine has no guard because it is
      // the verdict on a derivation whose state can no longer be trusted, so
      // it omits the field rather than passing a state it would be guessing.
      db.prepare(
        `
        UPDATE source_derivations
        SET state = ?, finished_at = ?, error_code = ?, updated_at = ?
        WHERE id = ?${payload.fromState ? " AND state = ?" : ""}
      `,
      ).run(
        payload.state,
        payload.finishedAt,
        payload.errorCode,
        payload.updatedAt,
        payload.id,
        ...(payload.fromState ? [payload.fromState] : []),
      );
      if (payload.audit) insertExternalDataAuditRow(db, payload.audit);
    }).immediate();
  }) as DbOpHandler<
    {
      id: string;
      state: string;
      fromState?: string;
      finishedAt: string;
      errorCode: string | null;
      updatedAt: string;
      audit?: ExternalDataAuditRow;
    },
    void
  >,

  /**
   * Put a completed derivation back in the queue because its outputs are gone.
   *
   * Guarded on `state = 'completed'` so a concurrent run that already reclaimed
   * it is not knocked back to queued underneath itself.
   */
  requeue_source_derivation: ((db, payload) => {
    db.prepare(
      `
      UPDATE source_derivations
      SET state = 'queued', started_at = NULL, finished_at = NULL,
          error_code = NULL, updated_at = ?
      WHERE id = ? AND state = 'completed'
    `,
    ).run(payload.updatedAt, payload.id);
  }) as DbOpHandler<{ id: string; updatedAt: string }, void>,

  /**
   * Claim a queued or failed derivation for this run.
   *
   * Read-decide-write collapsed to one statement plus its own `changes()`,
   * inside one transaction. The caller needs to know whether it won the claim,
   * and `changes()` reports on the connection that ran the statement — so the
   * only place that question can be answered honestly is here.
   */
  start_source_derivation: ((db, payload) => {
    let claimed = false;
    db.transaction(() => {
      db.prepare(
        `
        UPDATE source_derivations
        SET state = 'running', started_at = ?, finished_at = NULL,
            error_code = NULL, updated_at = ?
        WHERE id = ? AND state IN ('queued', 'failed')
      `,
      ).run(payload.startedAt, payload.startedAt, payload.id);
      const changed = db.prepare("SELECT changes() AS count").get() as
        | { count?: unknown }
        | undefined;
      claimed = Number(changed?.count ?? 0) === 1;
    }).immediate();
    return { claimed };
  }) as DbOpHandler<{ id: string; startedAt: string }, { claimed: boolean }>,

  /**
   * Publish a derivation's outputs and mark it completed, together.
   *
   * The one op in this cluster that could not be a relocation. On the main
   * connection this was an explicit BEGIN IMMEDIATE around the same work, and
   * it has to stay one transaction: outputs that exist under a derivation
   * still marked `running` are indistinguishable from a crash mid-run, and a
   * derivation marked `completed` with nothing under it is a cache entry that
   * answers hits with nothing. Splitting it across two connections would
   * reintroduce exactly the window the explicit transaction was there to shut.
   *
   * Bounded by one derivation's outputs, which the processor limits cap
   * (rule 3), so the write lane cannot be held open by this.
   *
   * Determinism is enforced here rather than by the caller because the check
   * and the insert must not be separable: a re-run producing different bytes
   * for the same id is a quarantine verdict, and it is reported back as a
   * value because a custom error class does not survive the worker boundary.
   */
  complete_source_derivation: ((db, payload) => {
    let conflictingResourceId: string | undefined;
    const publish = db.transaction(() => {
      for (const resource of payload.resources) {
        const existing = db
          .prepare("SELECT * FROM source_derived_resources WHERE id = ?")
          .get(resource.id) as Record<string, unknown> | undefined;
        if (existing) {
          const current = sourceDerivedResourceFromRow(existing);
          if (
            current.blobSha256 !== resource.blobSha256 ||
            current.role !== resource.role ||
            current.mediaType !== resource.mediaType ||
            current.fileName !== resource.fileName ||
            current.sizeBytes !== resource.sizeBytes ||
            current.ordinal !== resource.ordinal
          ) {
            conflictingResourceId = resource.id;
            // Thrown to roll the transaction back, caught below: nothing this
            // op has written may survive a nondeterministic output.
            throw new NondeterministicOutput();
          }
          continue;
        }
        db.prepare(
          `
          INSERT INTO source_derived_resources (
            id, source_derivation_id, blob_sha256, role, media_type,
            file_name, size_bytes, ordinal, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        ).run(
          resource.id,
          resource.sourceDerivationId,
          resource.blobSha256,
          resource.role,
          resource.mediaType,
          resource.fileName,
          resource.sizeBytes,
          resource.ordinal,
          resource.createdAt,
        );
      }
      db.prepare(
        `
        UPDATE source_derivations
        SET state = 'completed', finished_at = ?, error_code = NULL, updated_at = ?
        WHERE id = ? AND state = 'running'
      `,
      ).run(payload.finishedAt, payload.finishedAt, payload.id);
    });
    try {
      publish.immediate();
    } catch (error) {
      if (!(error instanceof NondeterministicOutput)) throw error;
    }
    return { conflictingResourceId };
  }) as DbOpHandler<
    {
      id: string;
      finishedAt: string;
      resources: SourceDerivedResourceRecord[];
    },
    { conflictingResourceId?: string }
  >,

  /**
   * Record whether a replica verified. Bare update, nothing to fuse.
   *
   * `last_verified_at` advances only on success. A replica that just failed
   * verification must keep the timestamp of the last time it actually passed,
   * or the sweep that reverifies the stalest replicas would treat every
   * failure as a fresh clean bill of health and stop looking at it.
   */
  update_content_replica_state: ((db, payload) => {
    db.prepare(
      `
      UPDATE content_replicas
      SET state = ?,
          error = ?,
          last_verified_at = CASE WHEN ? = 'ready' THEN ? ELSE last_verified_at END
      WHERE blob_sha256 = ? AND location_id = ?
    `,
    ).run(
      payload.state,
      payload.error,
      payload.state,
      payload.lastVerifiedAt,
      payload.blobSha256,
      payload.locationId,
    );
  }) as DbOpHandler<
    {
      state: string;
      lastVerifiedAt: string;
      error: string | null;
      blobSha256: string;
      locationId: string;
    },
    void
  >,

  /**
   * Record the outcome of a fleet bootstrap fetch.
   *
   * Two operations rather than one with a flag, because the two conflict
   * clauses differ in a way that matters: a success replaces the cached
   * bootstrap, a failure must leave the last good one alone and only stamp the
   * attempt. Collapsing them would put that distinction in a branch instead of
   * in the statement.
   *
   * The payload arrives serialized — see `recordBootstrapSuccessRow`.
   */
  record_bootstrap_success: ((db, payload) => {
    recordBootstrapSuccessRow(db, payload);
  }) as DbOpHandler<BootstrapSuccessRow, void>,

  record_bootstrap_failure: ((db, payload) => {
    recordBootstrapFailure(db, payload.hostId, payload.attemptedAt, payload.error);
  }) as DbOpHandler<{ hostId: string; attemptedAt: string; error: string }, void>,

  /**
   * Persist how far a file reader has got.
   *
   * Thin: a bare upsert on a derived key, with no read to fuse it to. It earns
   * an operation on frequency — a write census of a serving daemon found these
   * to be 62% of all writes still issued on the main connection, because every
   * hook and transcript pass records its new offset.
   *
   * Ordering is the caller's, and it matters: this must reach the database
   * AFTER the writes derived from the bytes it covers. An offset that outruns
   * its writes is unrecoverable — those lines are never re-read — while the
   * reverse merely replays them. The ingestors await their chunks before
   * calling this, and operations reach the worker in call order.
   */
  persist_jsonl_cursor: ((db, payload) => {
    db.prepare(
      `INSERT INTO runtime_file_cursors (source, state_key, session_id, cursor_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(source, state_key) DO UPDATE SET
         session_id = excluded.session_id,
         cursor_json = excluded.cursor_json,
         updated_at = excluded.updated_at`,
    ).run(
      payload.source,
      payload.stateKey,
      payload.sessionId,
      payload.cursorJson,
      payload.updatedAt,
    );
  }) as DbOpHandler<
    {
      source: string;
      stateKey: string;
      sessionId: string;
      cursorJson: string;
      updatedAt: string;
    },
    void
  >,

  /**
   * Forget every reader position belonging to a session.
   *
   * Matched on the stored `session_id` rather than by scanning keys for a
   * prefix, which is what the in-memory map required and what kept the deletion
   * path reaching into the store's internals.
   */
  delete_session_jsonl_cursors: ((db, payload) => {
    db.prepare("DELETE FROM runtime_file_cursors WHERE source = ? AND session_id = ?").run(
      payload.source,
      payload.sessionId,
    );
  }) as DbOpHandler<{ source: string; sessionId: string }, void>,

  /** Forget every position recorded by one reader, for a full re-scan. */
  clear_jsonl_cursor_source: ((db, payload) => {
    db.prepare("DELETE FROM runtime_file_cursors WHERE source = ?").run(payload.source);
  }) as DbOpHandler<{ source: string }, void>,

  /** Forget one reader's position, so the next pass starts from the beginning. */
  delete_jsonl_cursor: ((db, payload) => {
    db.prepare("DELETE FROM runtime_file_cursors WHERE source = ? AND state_key = ?").run(
      payload.source,
      payload.stateKey,
    );
  }) as DbOpHandler<{ source: string; stateKey: string }, void>,

  /**
   * Drop a session's persisted runtime events.
   *
   * Here rather than left on the main connection specifically so it shares the
   * worker's queue with `append_runtime_event`. A session deleted mid-stream
   * otherwise races: a delete issued on one connection can be overtaken by an
   * append already in flight on the other, resurrecting rows for a session that
   * no longer exists. One queue makes the order the order they were issued in.
   */
  clear_runtime_events: ((db, payload) => {
    db.transaction(() => {
      deleteApprovals(db, payload.sessionId);
      deleteRuntimeEvents(db, payload.sessionId);
      db.prepare("DELETE FROM runtime_event_receipts WHERE session_id = ?").run(payload.sessionId);
      deleteConversation(db, payload.sessionId);
    }).immediate();
  }) as DbOpHandler<{ sessionId: string }, void>,

  /**
   * Store a spoken rendition, or hand back the one already stored under the
   * same cache key.
   *
   * Insert-then-read in ONE operation because they are one intent, and because
   * the read is what makes the conflict path correct: two listeners pressing
   * play on the same reply at the same moment both get a row, and it is the
   * same row. Split across two round trips, the loser would read between the
   * winner's insert and its own and could see nothing at all.
   */
  insert_speech_rendition: ((db, payload) => insertSpeechRenditionRow(db, payload)) as DbOpHandler<
    InsertSpeechRenditionPayload,
    SpeechRenditionRecord
  >,

  /** Record (or clear) a listener's judgement, returning the row as stored. */
  rate_speech_rendition: ((db, payload) =>
    updateSpeechRenditionRatingRow(db, payload)) as DbOpHandler<
    { renditionId: string; rating: SpeechRenditionRating | null; ratedAt: string },
    SpeechRenditionRecord | undefined
  >,
} as const;

export type DbOps = typeof DB_OPS;
export type DbOpName = keyof DbOps;
export type DbOpPayload<Name extends DbOpName> = Parameters<DbOps[Name]>[1];
export type DbOpResult<Name extends DbOpName> = ReturnType<DbOps[Name]>;

export function runDbOp(db: Database, op: string, payload: unknown): unknown {
  const handler = (DB_OPS as Record<string, DbOpHandler<unknown, unknown>>)[op];
  if (!handler) throw new Error(`Unknown database operation: ${op}`);
  return handler(db, payload);
}
