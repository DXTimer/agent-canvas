import { runtimeEventsCompatibility } from "@agent-canvas/shared";
import { isBrowserPilot } from "../deployment/browser-access";
import {
  HOST_HEARTBEAT_MS,
  FLEET_STATUS_RUNTIME_EVENT_TYPES,
  parseRuntimeEventFilter,
  reconcileSessionPlacements,
  runtimeEventFilterCoversSession,
  runtimeEventFilterForSessions,
  serializeRuntimeEventFilter,
} from "@agent-canvas/shared";
import type {
  BootstrapResponse,
  CreateProviderInstanceRequest,
  FleetFailure,
  ProviderInstanceRecord,
  RuntimeEvent,
  RuntimeEventFilter,
  SessionRecord,
  SessionUsagePage,
  SessionUsagePageQuery,
  SessionUsageQuery,
  SessionPageQuery,
  SnapshotResponse,
  SseDelta,
  UpdateProviderInstanceRequest,
  UsageSummaryResponse,
} from "@agent-canvas/shared";
import type { CanvasGraphResponse } from "./client";
import * as client from "./client";
import {
  appendRuntimeEventSnapshot,
  emptyFleetSnapshot,
  markRequestResolvedSnapshot,
  mergeSessionLaunchOperations,
  mergeBootstrapSnapshot,
  limitSessionCache,
  normalizeFleetSnapshot,
  removeSessionsSnapshot,
  replaceCanvasGraphSnapshot,
  seedRuntimeEventsSnapshot,
  upsertSessionRelocation,
  type FleetSnapshot,
} from "./fleet-snapshot-state";
import { countBootstrap, countDelta, withEmitCostAccounting } from "./emit-cost-log";
import { openEventStream } from "./stream";
import { publishPreviewEnvironment } from "./preview-stream";

export type { FleetSnapshot } from "./fleet-snapshot-state";

/**
 * Why a whole-snapshot reload happened.
 *
 * A reload replaces every slice identity at once, so it invalidates every
 * derivation regardless of what actually changed — and it costs a full fleet
 * fan-out on the daemon plus a whole-snapshot parse here. Cheap enough per
 * occurrence after the derivation work, but a REGULAR cadence on an idle fleet
 * would mean something is retrying, and that is worth being able to name.
 *
 * `user-action` is the default because most callers reload after a mutation the
 * user asked for; those should never fire while nothing is happening.
 */
export type RefetchCause =
  | "initial"
  | "user-action"
  | "stream-error"
  | "stream-stalled"
  | "stream-reconnected"
  | "remote-resync"
  | "workspace-cleanup"
  | "canvas-graph"
  | "launch-reload";

/**
 * `transport` and `runtimeAttachment` are DERIVED by the owning daemon's read
 * model, not stored on the session row, and a `session_status` delta replaces
 * this client's copy of a session wholesale. A daemon that emits the raw row —
 * older builds, and any future emit site that forgets — therefore deletes both
 * fields from a record that had them, and nothing puts them back until the next
 * full refetch.
 *
 * That is not cosmetic: `live` is gated on `runtimeAttachment.state ===
 * "attached"`, so losing it re-renders the session's terminal as a read-only
 * replay pane. xterm is constructed with `disableStdin`, so every keystroke is
 * swallowed silently — the terminal looks alive, takes focus and shows a cursor,
 * and does nothing until the tab is reloaded. The trigger users hit is an agent
 * asking a question: that is the transition (running -> needs_attention) that
 * emits the first such delta of a session's life.
 *
 * Carrying the previous values forward when the payload omits them keeps a
 * partial delta from being read as "these became unknown". A payload that DOES
 * carry them always wins, so a real transport rebind or detach still applies.
 */
function carryDerivedSessionFields(existing: SessionRecord[], next: SessionRecord): SessionRecord {
  if (next.transport !== undefined && next.runtimeAttachment !== undefined) return next;
  const previous = existing.find((session) => session.id === next.id);
  if (!previous) return next;
  if (previous.transport === undefined && previous.runtimeAttachment === undefined) return next;
  return {
    ...next,
    transport: next.transport ?? previous.transport,
    runtimeAttachment: next.runtimeAttachment ?? previous.runtimeAttachment,
  };
}

function upsertById<T extends { id: string }>(items: T[], next: T) {
  const index = items.findIndex((item) => item.id === next.id);
  if (index === -1) return [next, ...items];
  const copy = items.slice();
  copy[index] = next;
  return copy;
}

// Notification coalescing window. Every state change still lands on the snapshot
// synchronously and in order; only the LISTENER WAKE-UPS are collapsed, at most
// one per window, because each wake-up drives a full FleetControl re-render.
// 33ms ~= one frame at 30fps: fast enough to look live, slow enough that a
// streaming provider (one `message_chunk` per token, each producing two deltas)
// cannot saturate the main thread.
const EMIT_COALESCE_MS = 33;

// Browsing the fleet must not permanently subscribe this window to every
// transcript it has ever opened. Keep a small warm set; reopening an evicted
// session uses the durable replay, just like opening it for the first time.
export const RUNTIME_EVENT_SESSION_CACHE_LIMIT = 3;

function statusOnlyRuntimeEvent(event: RuntimeEvent): RuntimeEvent {
  if (event.type !== "tool_call") return event;
  // Tool transitions are broadcast fleet-wide for session buckets. Their
  // potentially large inputs/outputs are only needed by an open transcript.
  const { input: _input, output: _output, outputMode: _outputMode, ...status } = event;
  return status;
}

// Live `event` deltas project one NormalizedEventRecord per streamed chunk, so
// the snapshot's event log would otherwise grow without bound for as long as a
// session streams — and `upsertById` scans it linearly on every single delta.
// Cap it to the newest records; consumers only ever read the latest few per
// session (see toSessionVM), so older rows are dead weight.
export const EVENT_HISTORY_CAP = 2_000;
// Compact only once per SLACK arrivals so the trim cost is amortised instead of
// being paid on every delta.
const EVENT_HISTORY_SLACK = 256;
// Records every session retains regardless of how loud its neighbours are. Covers
// what toSessionVM / deriveSessionBucket actually read per session.
const EVENT_HISTORY_PER_SESSION_FLOOR = 50;

// How long a filter change waits before it costs a reconnect.
//
// The interest set (`runtimeEventBackfillSessionIds`) changes when a timeline
// enters the bounded warm cache. This window folds the burst when the user arrows through several
// new sessions in a row into one swap. It is a bounded window, not a restarting
// debounce: the timer is armed by the first growth and never pushed back by
// later growth, so the subscription can never be starved by a user who keeps
// selecting. Worst-case staleness is one window, and the make-before-break swap
// itself costs nothing in dropped deltas.
/**
 * How long a connected stream may go completely silent before this client stops
 * believing it.
 *
 * The daemon emits its own `host_status` every HOST_HEARTBEAT_MS whether or not
 * anything is happening, so silence is not a quiet fleet — it is a dead link.
 * Three missed heartbeats, matching HOST_OFFLINE_MS, keeps the tolerance in
 * step with what the rest of the app already treats as "out of contact".
 *
 * This exists because `EventSource` only retries a connection it OBSERVED fail.
 * A half-open one — a laptop that slept, a network path that moved — stays in
 * readyState OPEN delivering nothing, forever, and `connect()` will not replace
 * it because `this.stream` is still a live object. Everything downstream then
 * ages out against a clock that keeps running: host records stop advancing and
 * `deriveMachineStatus` invents an outage for a fleet that is perfectly healthy.
 */
const STREAM_STALL_MS = 3 * HOST_HEARTBEAT_MS;

/** `EventSource.CONNECTING`, by value: test doubles need not carry the static. */
const EVENT_SOURCE_CONNECTING = 0;

const RESUBSCRIBE_DEBOUNCE_MS = 1_000;
const RESUBSCRIBE_MAX_BACKOFF_MS = 30_000;
const RESUBSCRIBE_MAX_ATTEMPTS = 5;

/**
 * Does a serialized filter already cover this session's high-volume runtime events?
 * Used to replay only what a swap newly covers. The grammar lives in exactly one
 * place (`parseRuntimeEventFilter`), so this cannot drift as the grammar grows.
 *
 * The EMPTY key is handled here, before parsing, and deliberately differs from the
 * parser: the parser fails OPEN (empty => `all`), which is right for a daemon reading
 * a query param from an older client, but wrong here. An empty `streamFilterKey` is
 * the PRE-CONNECT state — no connection is carrying anything yet — so it must cover
 * NOTHING. Reading it as `all` would make a pre-connect session look already covered
 * and silently skip its full replay.
 */
function runtimeEventFilterCovers(serialized: string, sessionId: string): boolean {
  if (serialized === "") return false;
  return runtimeEventFilterCoversSession(parseRuntimeEventFilter(serialized), sessionId);
}

// Keep the newest records, but reserve a per-session floor FIRST so a single busy
// session cannot evict another session's history. That mattered concretely: a
// `session_failed` record evicted by another session's chunk flood silently flips
// `deriveSessionBucket`'s `hasSessionFailureEvent`, changing the failed session's
// bucket and its displayed lines/time until the next bootstrap refetch.
//
// The array is NOT reliably ordered (bootstrap arrives oldest-first, live deltas are
// prepended newest-first), so position cannot stand in for recency here.
// Exported for its own test. The contract worth pinning — never retain more
// than the cap, whatever the fleet size — is a property of this function, and
// reaching it through the store would mean driving thousands of deltas to
// observe one arithmetic bug.
export function capEventHistory<T extends { timestamp: string; sessionId?: string }>(
  events: T[],
): T[] {
  if (events.length <= EVENT_HISTORY_CAP + EVENT_HISTORY_SLACK) return events;
  const ranked = events
    .map((event) => ({ event, at: Date.parse(event.timestamp) || 0 }))
    .sort((left, right) => right.at - left.at);

  const kept = new Set<T>();
  const perSession = new Map<string, number>();
  // The floor is per session and the cap is global, so a fleet large enough
  // makes the floor outvote the cap: at fifty per session, forty sessions reach
  // it exactly and everything beyond that exceeds it — 3,900 records retained
  // for seventy-eight sessions, 25,000 for five hundred. The cap stops being a
  // cap precisely when it matters most. Sharing the budget keeps the guarantee
  // the floor exists for — every session retains something — while the total
  // stays bounded by the number it is capped at.
  const sessionCount = new Set(ranked.map(({ event }) => event.sessionId ?? "")).size;
  const floor = Math.max(
    1,
    Math.min(EVENT_HISTORY_PER_SESSION_FLOOR, Math.floor(EVENT_HISTORY_CAP / sessionCount)),
  );
  // Pass 1: every session keeps its newest `floor` records.
  for (const { event } of ranked) {
    const sessionId = event.sessionId ?? "";
    const taken = perSession.get(sessionId) ?? 0;
    if (taken >= floor) continue;
    perSession.set(sessionId, taken + 1);
    kept.add(event);
  }
  // Pass 2: fill the remaining global budget with the newest records overall.
  for (const { event } of ranked) {
    if (kept.size >= EVENT_HISTORY_CAP) break;
    kept.add(event);
  }
  return ranked.map((entry) => entry.event).filter((event) => kept.has(event));
}

export type ApprovalRecoveryState = {
  status: "loading" | "ready" | "error";
  error?: string;
  blocked: Record<string, "sending" | "uncertain">;
};

export class FleetStore {
  conversationReplayVersions: Record<string, number> = {};
  approvalRecovery: Record<string, ApprovalRecoveryState> = {};
  private approvalRecoveryEpochs = new Map<string, number>();
  private approvalReplayRequests = new Map<string, number>();

  fenceApproval(sessionId: string, approvalId: string, state: "sending" | "uncertain") {
    this.approvalRecoveryEpochs.set(
      sessionId,
      (this.approvalRecoveryEpochs.get(sessionId) ?? 0) + 1,
    );
    const current = this.approvalRecovery[sessionId];
    this.approvalRecovery = {
      ...this.approvalRecovery,
      [sessionId]: {
        ...current,
        status: current?.status ?? "loading",
        blocked: { ...current?.blocked, [approvalId]: state },
      },
    };
    this.emit();
  }
  snapshot: FleetSnapshot = structuredClone(emptyFleetSnapshot);
  version = 0;
  loaded = false;
  loading = false;
  error: string | null = null;
  private initialSessionId = "";
  usageSummary: UsageSummaryResponse | null = null;
  usageSummaryLoading = false;
  usageSummaryError: string | null = null;
  usagePage: SessionUsagePage = {
    records: [],
    partial: false,
    failures: [],
  };
  usagePageLoading = false;
  usagePageError: string | null = null;
  bootstrapPartial = false;
  bootstrapFailures: FleetFailure[] = [];
  bootstrapFreshness: BootstrapResponse["freshness"] = [];
  secretsLoaded = false;
  secretsLoading = false;
  // Fleet-read outcome of the last /api/secrets fetch (mirrors bootstrapPartial/
  // bootstrapFailures above) — an unreachable host's secret sources must not
  // silently vanish from the merged list.
  secretsPartial = false;
  secretsFailures: FleetFailure[] = [];
  sessionPageLoading = false;
  sessionPageError: string | null = null;
  sessionPageCursor: string | undefined;
  sessionHistoryHasMore = true;
  sessionPagePartial = false;
  sessionPageFailures: FleetFailure[] = [];
  private retainedSessionIds = new Set<string>();
  private frequentHydrations = new Map<string, Promise<void>>();

  setRetainedSessionIds(ids: Iterable<string>) {
    this.retainedSessionIds = new Set(ids);
  }

  isSessionDeleted(id: string) {
    return this.deletedSessionIds.has(id);
  }

  /** A separate bounded read: never advances the history cursor or loads transcripts. */
  hydrateFrequentSessions(ids: readonly string[]): Promise<void> {
    const missing = [...new Set(ids)].slice(0, 6).filter(
      (id) => !this.deletedSessionIds.has(id) && !this.snapshot.sessions.some((session) => session.id === id),
    );
    if (!missing.length) return Promise.resolve();
    const key = [...missing].sort().join("\0");
    const pending = this.frequentHydrations.get(key);
    if (pending) return pending;
    const operation = client.loadSessionPage({ sessionIds: missing, limit: 6 })
      .then((page) => {
        const requested = new Set(missing);
        const records = page.sessions.filter(
          (session) => requested.has(session.id) && !this.deletedSessionIds.has(session.id),
        );
        if (!records.length) return;
        const sessions = limitSessionCache(
          reconcileSessionPlacements(this.snapshot.sessions.concat(records)).sort(
            (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || right.id.localeCompare(left.id),
          ),
          this.retainedSessionIds,
        );
        this.snapshot = { ...this.snapshot, sessions };
        this.emit();
      })
      .finally(() => { this.frequentHydrations.delete(key); });
    this.frequentHydrations.set(key, operation);
    return operation;
  }

  // The FULL provider-instance catalog (enabled + disabled), for the settings
  // management panel. The snapshot's `providerInstances` is the enabled subset
  // (the composer picker); this superset is fetched on demand and kept in sync by
  // the CRUD mutations below, which also refresh the enabled subset so the picker
  // updates live with NO reload.
  allProviderInstances: ProviderInstanceRecord[] = [];

  private listeners = new Set<() => void>();
  private workUpdateListeners = new Set<() => void>();
  workConnectionStatus: "connecting" | "connected" | "reconnecting" = "connecting";

  subscribeWorkUpdates(listener: () => void) {
    this.workUpdateListeners.add(listener);
    return () => {
      this.workUpdateListeners.delete(listener);
    };
  }

  private notifyWorkUpdates() {
    for (const listener of this.workUpdateListeners) listener();
  }
  private markWorkReconnecting() {
    if (this.workConnectionStatus === "reconnecting") return;
    this.workConnectionStatus = "reconnecting";
    this.notifyWorkUpdates();
  }
  private stream: EventSource | null = null;
  // Replacement connection during a make-before-break filter swap. Live (already
  // delivering deltas) but not yet promoted; `this.stream` stays authoritative
  // until it opens.
  private pendingStream: EventSource | null = null;
  // Serialized subscription `this.stream` was opened with, so a resubscribe that
  // would not change the subscription costs nothing.
  private resubscribeFailures = 0;
  /**
   * Sessions whose buffer cannot be trusted as a replay cursor yet.
   *
   * Fleet-status runtime events are exempt from the subscription filter, so an
   * UNSUBSCRIBED session still accumulates a sparse buffer — turn boundaries and
   * tool calls, with every message_chunk dropped. Seeding from `at(-1).sequence`
   * against a sparse buffer asks the daemon for events after the newest sparse
   * entry, and the daemon considers that cursor in range, so the entire earlier
   * transcript is never fetched: the timeline renders tool calls with no text.
   * A session stays in this set until it is seeded while the LIVE stream filter
   * actually covers it; until then it replays in full.
   */
  private sparseRuntimeEventSessionIds = new Set<string>();
  private streamFilterKey = "";
  private streamHasOpened = false;
  private streamRecoveryPending = false;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  /** When this client last heard ANYTHING on the stream. Compared against the
   *  wall clock rather than trusting that the timer fired on time, which is what
   *  makes an overdue timer after a sleep report the real age. */
  private lastDeltaAt = 0;
  private resubscribeTimer: ReturnType<typeof setTimeout> | null = null;
  // The client's runtime-event INTEREST SET: sessions whose rich timelines this
  // client tracks. Grown when a timeline is first opened (seedRuntimeEvents),
  // pruned on deletion — and it is exactly what the stream subscription filter
  // is derived from.
  private runtimeEventBackfillSessionIds = new Set<string>();
  private refetchTimer: ReturnType<typeof setTimeout> | null = null;
  private canvasRefetchTimers = new Map<string, number>();
  private loadRequestId = 0;
  private deletedSessionIds = new Set<string>();
  private usageSummaryRequestId = 0;
  private usagePageRequestId = 0;
  private usageSummaryQuery: SessionUsageQuery | null = null;
  private usagePageQueryKey = "";
  private usageSummaryRefreshTimer: number | null = null;
  private relocationRequests = new Set<string>();
  private emitPending = false;
  private emitting = false;
  private emitFlushTimer: ReturnType<typeof setTimeout> | null = null;

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async load(cause: RefetchCause = "user-action") {
    return this.loadBootstrap("fleet", true, cause);
  }

  async loadInitial(sessionId = "") {
    this.initialSessionId = sessionId;
    if (sessionId && !this.snapshot.sessions.some((session) => session.id === sessionId))
      this.loaded = false;
    await this.loadBootstrap("fleet", false, "initial");
    void this.loadBootstrap("fleet", true, "initial").catch(() => undefined);
  }

  private async loadBootstrap(
    scope: "local" | "fleet",
    refresh = false,
    cause: RefetchCause = "user-action",
  ) {
    const requestId = ++this.loadRequestId;
    this.loading = true;
    this.emit();
    try {
      const incoming = await client.loadBootstrap(scope, refresh);
      // Bootstrap is a recent page. Cached older/Frequent rows can also have
      // changed during the gap; recover only their compact records, in bounded
      // batches, without opening a transcript or moving the history cursor.
      if (cause === "stream-reconnected" || cause === "remote-resync") {
        const present = new Set(incoming.sessions.map((session) => session.id));
        const missing = this.snapshot.sessions
          .filter((session) => !present.has(session.id) && !this.deletedSessionIds.has(session.id))
          .map((session) => session.id);
        for (let offset = 0; offset < missing.length; offset += 100) {
          if (requestId !== this.loadRequestId) return;
          const ids = missing.slice(offset, offset + 100);
          const page = await client.loadSessionPage({ scope, sessionIds: ids, limit: ids.length });
          const requested = new Set(ids);
          incoming.sessions.push(...page.sessions.filter((session) => requested.has(session.id)));
          incoming.partial ||= page.partial;
          incoming.failures.push(...page.failures);
        }
      }
      // Resolve a direct diagnostics link before publishing a bounded session page.
      // Otherwise selection reconciliation can substitute an unrelated recent session.
      let linkedSession = this.initialSessionId
        ? (incoming.sessions.find((session) => session.id === this.initialSessionId) ??
          this.snapshot.sessions.find((session) => session.id === this.initialSessionId))
        : undefined;
      if (
        this.initialSessionId &&
        !linkedSession &&
        !this.deletedSessionIds.has(this.initialSessionId)
      ) {
        linkedSession = (await client.loadSessions()).find(
          (session) => session.id === this.initialSessionId,
        );
        if (!linkedSession) throw new Error(`Session ${this.initialSessionId} is unavailable.`);
      }
      if (requestId !== this.loadRequestId) return;
      // A wholesale replacement: every slice gets a new identity at once, so it
      // invalidates every derivation regardless of what actually changed.
      countBootstrap(cause);
      this.snapshot = removeSessionsSnapshot(
        mergeBootstrapSnapshot(incoming, this.snapshot, this.retainedSessionIds),
        this.deletedSessionIds,
      );
      this.snapshot = { ...this.snapshot, hosts: (this.snapshot.hosts ?? []).map((host) => ({ ...host, runtimeEventsCompatibility: runtimeEventsCompatibility(host) })) };
      if (
        linkedSession &&
        !this.deletedSessionIds.has(linkedSession.id) &&
        !this.snapshot.sessions.some((session) => session.id === linkedSession.id)
      ) {
        this.snapshot = {
          ...this.snapshot,
          sessions: [...this.snapshot.sessions.slice(0, 999), linkedSession],
        };
      }
      this.bootstrapPartial = incoming.partial;
      this.bootstrapFailures = incoming.failures;
      this.bootstrapFreshness = incoming.freshness;
      this.error = null;
      this.loaded = true;
      if (!isBrowserPilot()) void this.loadSessionRelocations().catch(() => undefined);
    } catch (error) {
      if (requestId !== this.loadRequestId) return;
      this.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      if (requestId === this.loadRequestId) {
        this.loading = false;
        this.emit();
      }
    }
  }

  async loadDeferredSecrets() {
    if (this.secretsLoading) return;
    this.secretsLoading = true;
    this.emit();
    try {
      const { partial, failures, ...secrets } = await client.loadSecrets();
      this.snapshot = {
        ...this.snapshot,
        secrets,
      };
      this.secretsPartial = partial;
      this.secretsFailures = failures;
      this.secretsLoaded = true;
    } finally {
      this.secretsLoading = false;
      this.emit();
    }
  }

  async loadSessionRelocations() {
    const { operations } = await client.listSessionRelocations();
    let next = this.snapshot.sessionRelocations;
    for (const operation of operations) next = upsertSessionRelocation(next, operation);
    if (next === this.snapshot.sessionRelocations) return;
    this.snapshot = { ...this.snapshot, sessionRelocations: next };
    this.emit();
  }

  async inspectSessionRelocation(operationId: string) {
    const { operation } = await client.inspectSessionRelocation(operationId);
    this.applyDelta({ kind: "session_relocation", operation });
    return operation;
  }

  async startSessionRelocation(
    request: import("@agent-canvas/shared").StartSessionRelocationRequest,
  ) {
    if (this.relocationRequests.has(request.sessionId)) return undefined;
    this.relocationRequests.add(request.sessionId);
    try {
      const { operation } = await client.startSessionRelocation(request);
      this.applyDelta({ kind: "session_relocation", operation });
      return operation;
    } finally {
      this.relocationRequests.delete(request.sessionId);
    }
  }

  async retrySessionRelocation(operationId: string) {
    const operation = this.snapshot.sessionRelocations.find((item) => item.id === operationId);
    if (operation && this.relocationRequests.has(operation.sessionId)) return undefined;
    if (operation) this.relocationRequests.add(operation.sessionId);
    try {
      const { operation: next } = await client.retrySessionRelocation(operationId);
      this.applyDelta({ kind: "session_relocation", operation: next });
      return next;
    } finally {
      if (operation) this.relocationRequests.delete(operation.sessionId);
    }
  }

  async loadMoreSessions(query: Omit<SessionPageQuery, "cursor"> = {}) {
    if (this.sessionPageLoading || !this.sessionHistoryHasMore) return;
    this.sessionPageLoading = true;
    this.sessionPageError = null;
    this.emit();
    try {
      const page = await client.loadSessionPage({
        ...query,
        cursor: this.sessionPageCursor,
        limit: query.limit ?? 100,
      });
      const sessions = limitSessionCache(
        reconcileSessionPlacements(this.snapshot.sessions.concat(
          page.sessions.filter((session) => !this.deletedSessionIds.has(session.id)),
        )).sort(
          (left, right) =>
            Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
            right.id.localeCompare(left.id),
        ),
        this.retainedSessionIds,
      );
      this.snapshot = {
        ...this.snapshot,
        sessions,
      };
      this.sessionPageCursor = page.nextCursor;
      this.sessionHistoryHasMore = Boolean(page.nextCursor) && sessions.length < 1_000;
      this.sessionPagePartial = page.partial;
      this.sessionPageFailures = page.failures;
    } catch (error) {
      this.sessionPageError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      this.sessionPageLoading = false;
      this.emit();
    }
  }

  async loadUsageSummary(query: SessionUsageQuery = {}) {
    const requestId = ++this.usageSummaryRequestId;
    this.usageSummaryQuery = query;
    this.usageSummaryLoading = true;
    this.usageSummaryError = null;
    this.emit();
    try {
      const summary = await client.loadUsageSummary(query);
      if (requestId !== this.usageSummaryRequestId) return;
      this.usageSummary = summary;
    } catch (error) {
      if (requestId !== this.usageSummaryRequestId) return;
      this.usageSummaryError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      if (requestId === this.usageSummaryRequestId) {
        this.usageSummaryLoading = false;
        this.emit();
      }
    }
  }

  async loadUsagePage(query: SessionUsagePageQuery, append = false) {
    const queryKey = JSON.stringify({ ...query, cursor: undefined });
    const requestId = ++this.usagePageRequestId;
    this.usagePageLoading = true;
    this.usagePageError = null;
    if (!append || queryKey !== this.usagePageQueryKey) {
      this.usagePage = { records: [], partial: false, failures: [] };
    }
    this.usagePageQueryKey = queryKey;
    this.emit();
    try {
      const page = await client.loadUsagePage(query);
      if (requestId !== this.usagePageRequestId) return;
      const records =
        append && queryKey === this.usagePageQueryKey
          ? this.usagePage.records.concat(page.records).slice(0, 1_000)
          : page.records;
      this.usagePage = {
        ...page,
        records,
        nextCursor: records.length >= 1_000 ? undefined : page.nextCursor,
      };
    } catch (error) {
      if (requestId !== this.usagePageRequestId) return;
      this.usagePageError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      if (requestId === this.usagePageRequestId) {
        this.usagePageLoading = false;
        this.emit();
      }
    }
  }

  resetUsagePage() {
    this.usagePageRequestId += 1;
    this.usagePageQueryKey = "";
    this.usagePage = { records: [], partial: false, failures: [] };
    this.usagePageLoading = false;
    this.usagePageError = null;
    this.emit();
  }

  connect() {
    if (this.stream) return;
    const filter = this.runtimeEventFilter();
    this.streamFilterKey = serializeRuntimeEventFilter(filter);
    this.stream = this.openStream(filter);
    this.armStreamWatchdog();
  }

  /**
   * The subscription this client currently wants, derived from the interest set
   * — no separate bookkeeping. Ids are sorted so the derived filter (and its
   * key) depend on the SET, not on the order sessions were selected in; an
   * empty set is `none`.
   *
   * `none` does NOT mean zero traffic. Every other delta kind still flows, the
   * fleet-status runtime events stay exempt (see FLEET_STATUS_RUNTIME_EVENT_TYPES),
   * and — the big one — each `message_chunk` also reaches this client as its
   * projected `event` NormalizedEventRecord, which carries the same text and is
   * not filterable. So this cuts the duplicated runtime-event copy of the token
   * stream, not the token stream itself. Making `event` filterable would finish
   * the job, and would have to repeat the fleet-status exemption exercise:
   * deriveSessionBucket falls back to `latestEventTime` from that very stream.
   */
  private runtimeEventFilter(): RuntimeEventFilter {
    return runtimeEventFilterForSessions([...this.runtimeEventBackfillSessionIds].sort());
  }

  private openStream(filter: RuntimeEventFilter): EventSource | null {
    const key = serializeRuntimeEventFilter(filter);
    let source: EventSource | null = null;
    source = openEventStream(
      filter,
      (delta) => {
        // Before applyDelta, and deliberately not filtered by kind: `hello` is
        // proof of life too, and the watchdog asks "is this link carrying
        // anything", not "is anything happening".
        this.noteStreamActivity();
        this.applyDelta(delta);
      },
      () => {
        // A candidate that fails BEFORE it ever opened must not disturb the live
        // stream: drop it (closed, so it cannot linger as a second connection)
        // and try the swap again later.
        if (source && this.pendingStream === source) {
          this.pendingStream = null;
          source.close();
          this.scheduleResubscribe(true);
          return;
        }
        this.markWorkReconnecting();
        this.streamRecoveryPending = true;
      },
      () => {
        this.noteStreamActivity();
        if (source && this.pendingStream === source) this.promoteStream(source, key);
        else this.handleEventStreamOpen();
      },
    );
    return source;
  }

  /**
   * Make-before-break: the replacement is already open and delivering when the
   * old connection is closed, so no delta falls into a reconnect gap. The two
   * connections overlap for one round trip and BOTH deliver into `applyDelta`;
   * that is safe because every delta kind is idempotent under replay:
   *
   * - `runtime_event`  — appendRuntimeEventSnapshot drops a sequence already in
   *                      the per-session buffer.
   * - `session_status` — reconcileSessionPlacements groups by session id and
   *                      keeps one winner per group, so a duplicate record
   *                      collapses.
   * - `session_launch` — mergeSessionLaunchOperations merges by operation id.
   * - `session_relocation` — upsertSessionRelocation replaces by id and returns
   *                      the SAME array for a non-newer duplicate.
   * - `event` / `host_status` / `attention` / `workspace_cleanup` /
   *   `pull_request` — upserts keyed by record id (pull requests additionally by
   *                      sessionId+pullRequestId for the association rows).
   * - `session_deleted` — removeSessions is idempotent (id set + no-op snapshot).
   * - `usage` / `canvas` — schedule an already-guarded debounced refetch.
   * - `hello` — ignored.
   */
  private promoteStream(next: EventSource, key: string) {
    const previous = this.stream;
    this.stream = next;
    this.pendingStream = null;
    const previousKey = this.streamFilterKey;
    this.streamFilterKey = key;
    this.resubscribeFailures = 0;
    if (previous !== next) previous?.close();
    // A promotion is ALWAYS a reconnect — this client was already connected — so it
    // replays even when the connection it replaces never managed to open.
    this.streamHasOpened = true;
    this.workConnectionStatus = "connected";
    this.notifyWorkUpdates();
    if (this.streamRecoveryPending) {
      this.streamRecoveryPending = false;
      this.scheduleRefetch("stream-reconnected");
    }
    // Replay only the sessions this filter newly covers, not every tracked
    // timeline. A swap is armed by each FIRST-TIME session selection, so
    // replaying the whole interest set made backfill quadratic in sessions
    // visited: the k-th session opened issued k requests, ~800 for a sitting
    // that browsed 40 sessions. The sessions the previous filter already
    // covered cannot have missed anything, because the old connection stayed
    // open until this one was delivering.
    for (const sessionId of [...this.runtimeEventBackfillSessionIds]) {
      if (runtimeEventFilterCovers(previousKey, sessionId)) continue;
      void this.seedRuntimeEvents(sessionId);
    }
  }

  /**
   * Arm the resubscribe window. Called only on interest-set GROWTH; shrink is
   * lazy (see removeSessions) because over-delivering costs nothing while an
   * extra reconnect does.
   */
  private scheduleResubscribe(failed = false) {
    // A candidate that failed backs off; a normal interest-set change does not.
    // Without the backoff, a daemon restart or a proxy rejecting the query param
    // put the client in a permanent one-connection-per-second loop — and because
    // we close() the candidate ourselves, the browser's own exponential SSE retry
    // never gets a chance to apply.
    //
    // The backoff is CLAMPED, never abandoned. This path is reached only on
    // interest-set GROWTH, so the live connection is holding a filter NARROWER
    // than what the client now needs: giving up would leave the daemon dropping
    // the just-opened session's message_chunks with nothing scheduled to retry,
    // and the timeline would sit frozen until some unrelated session happened to
    // be selected. Under-delivery, not over-delivery.
    this.resubscribeFailures = failed ? this.resubscribeFailures + 1 : 0;
    if (!failed && this.resubscribeTimer !== null) {
      // A genuine interest change must not inherit a long backoff delay that was
      // armed by earlier failures; re-arm it at the short debounce instead.
      clearTimeout(this.resubscribeTimer);
      this.resubscribeTimer = null;
    }
    if (this.resubscribeTimer !== null) return;
    this.armResubscribeTimer(this.resubscribeDelay(failed));
  }

  /**
   * Re-arm the window for a retry that is NOT a failure: `resubscribe` found a swap
   * already in flight and simply wants to try again once it settles. The current
   * backoff level is preserved but NOT advanced — routing this through
   * `scheduleResubscribe(this.resubscribeFailures > 0)` incremented the counter on a
   * path where nothing failed, inflating the delay one step per in-flight collision.
   */
  private rearmResubscribe() {
    if (this.resubscribeTimer !== null) return;
    this.armResubscribeTimer(this.resubscribeDelay(this.resubscribeFailures > 0));
  }

  private resubscribeDelay(failed: boolean) {
    if (!failed) return RESUBSCRIBE_DEBOUNCE_MS;
    return Math.min(
      RESUBSCRIBE_DEBOUNCE_MS * 2 ** Math.min(this.resubscribeFailures, RESUBSCRIBE_MAX_ATTEMPTS),
      RESUBSCRIBE_MAX_BACKOFF_MS,
    );
  }

  private armResubscribeTimer(delay: number) {
    this.resubscribeTimer = setTimeout(() => {
      this.resubscribeTimer = null;
      this.resubscribe();
    }, delay);
  }

  /**
   * Swap the live stream onto the current filter. Exposed so tests (and any
   * caller that must observe the swap synchronously) can run it deterministically
   * instead of sleeping out the window — same rationale as `flushEmit`.
   */
  flushResubscribe() {
    if (this.resubscribeTimer === null) return;
    clearTimeout(this.resubscribeTimer);
    this.resubscribeTimer = null;
    this.resubscribe();
  }

  private resubscribe() {
    // Not connected: `connect()` will derive the current filter itself.
    if (!this.stream) return;
    // A swap is already in flight. Re-arm rather than opening a third connection;
    // the retry re-derives the filter, so nothing is lost by waiting.
    if (this.pendingStream) {
      this.rearmResubscribe();
      return;
    }
    const filter = this.runtimeEventFilter();
    const key = serializeRuntimeEventFilter(filter);
    if (key === this.streamFilterKey) return;
    const next = this.openStream(filter);
    // No EventSource in this environment — the existing stream stays as it is.
    if (!next) return;
    this.pendingStream = next;
  }

  /**
   * Declare that the live stream now carries this session's full runtime-event
   * stream. Exposed for tests that exercise the incremental replay path without
   * driving a real filter promotion — same rationale as `flushEmit`.
   */
  markRuntimeEventCoverageForTest(sessionId: string) {
    this.sparseRuntimeEventSessionIds.delete(sessionId);
  }

  /**
   * Record that the link delivered something.
   *
   * Deliberately does NOT touch the timer: a streaming session delivers
   * thousands of deltas, and clearing and re-arming a timeout on each one is
   * pure churn. The timer stays a coarse tick and compares timestamps when it
   * fires, which costs nothing per delta.
   */
  private noteStreamActivity() {
    this.lastDeltaAt = Date.now();
  }

  private armStreamWatchdog(delayMs = STREAM_STALL_MS) {
    if (this.watchdogTimer !== null) clearTimeout(this.watchdogTimer);
    // Nothing to watch: this environment has no EventSource at all.
    if (!this.stream) {
      this.watchdogTimer = null;
      return;
    }
    if (this.lastDeltaAt === 0) this.lastDeltaAt = Date.now();
    this.watchdogTimer = setTimeout(
      () => {
        this.watchdogTimer = null;
        this.handleStreamStall();
      },
      Math.max(delayMs, 0),
    );
  }

  /**
   * The silence window elapsed. Decide from the wall clock, not from the fact
   * that the timer fired: a timer that was overdue because the machine slept
   * reports a real age here, which is exactly the case worth acting on.
   */
  private handleStreamStall() {
    const silentFor = Date.now() - this.lastDeltaAt;
    if (silentFor < STREAM_STALL_MS) {
      // Traffic arrived since this timer was armed. Wait out the REMAINDER
      // rather than a fresh full window, so detection stays inside one
      // threshold instead of drifting towards two.
      this.armStreamWatchdog(STREAM_STALL_MS - silentFor);
      return;
    }
    this.markWorkReconnecting();
    // CONNECTING is retrying itself. CLOSED (for example after an HTTP 500)
    // never retries, so replace it just like an OPEN stream that went silent.
    if (!this.stream || this.stream.readyState === EVENT_SOURCE_CONNECTING) {
      this.armStreamWatchdog();
      return;
    }
    // OPEN and silent is the case nobody else handles. No error was ever
    // raised, so native retry will not run, and `connect()` refuses to act
    // while `this.stream` is non-null. Replace it outright.
    //
    // Make-before-break does not apply: the break already happened. Both
    // connections go, and `streamFilterKey` is cleared with them, so the state
    // `connect()` re-enters is the same one a first connect sees — which is
    // what keeps this from fighting an in-flight `resubscribe` swap. The
    // backoff counter is left alone; this is not a subscription failure.
    this.stream.close();
    this.stream = null;
    this.pendingStream?.close();
    this.pendingStream = null;
    this.streamFilterKey = "";
    this.lastDeltaAt = 0;
    this.connect();
    // The fresh connection's `onopen` replays tracked timelines through
    // `handleEventStreamOpen` (`streamHasOpened` is already true). Everything
    // outside those timelines came from the snapshot, so reload it too.
    this.streamRecoveryPending = true;
  }

  /**
   * Run the stall check now instead of sleeping out the window. Exposed for the
   * same reason as `flushResubscribe` and `flushEmit`.
   */
  flushStreamWatchdogForTest() {
    if (this.watchdogTimer === null) return;
    clearTimeout(this.watchdogTimer);
    this.watchdogTimer = null;
    this.handleStreamStall();
  }

  /** Restore fleet checkpoints after a gap, plus rich history only for tracked timelines. */
  handleEventStreamOpen() {
    this.workConnectionStatus = "connected";
    this.notifyWorkUpdates();
    const reconnect = this.streamHasOpened;
    this.streamHasOpened = true;
    if (reconnect || this.streamRecoveryPending) {
      this.streamRecoveryPending = false;
      this.scheduleRefetch("stream-reconnected");
    }
    if (!reconnect) return;
    for (const sessionId of [...this.runtimeEventBackfillSessionIds]) {
      void this.seedRuntimeEvents(sessionId);
    }
  }

  disconnect() {
    this.markWorkReconnecting();
    this.stream?.close();
    this.stream = null;
    // A swap in flight owns a second live connection; tearing down only the
    // promoted one would leak it.
    this.pendingStream?.close();
    this.pendingStream = null;
    this.streamFilterKey = "";
    if (this.watchdogTimer !== null) clearTimeout(this.watchdogTimer);
    this.watchdogTimer = null;
    this.lastDeltaAt = 0;
    if (this.resubscribeTimer !== null) clearTimeout(this.resubscribeTimer);
    this.resubscribeTimer = null;
    if (this.refetchTimer !== null) clearTimeout(this.refetchTimer);
    this.refetchTimer = null;
    for (const timer of this.canvasRefetchTimers.values()) window.clearTimeout(timer);
    this.canvasRefetchTimers.clear();
    if (this.usageSummaryRefreshTimer !== null) {
      window.clearTimeout(this.usageSummaryRefreshTimer);
    }
    this.usageSummaryRefreshTimer = null;
    // Deliver anything still coalesced before dropping the window, so a teardown
    // mid-window cannot strand the last state change unobserved.
    this.flushEmit();
    if (this.emitFlushTimer !== null) clearTimeout(this.emitFlushTimer);
    this.emitFlushTimer = null;
  }

  applyDelta(delta: SseDelta) {
    if (delta.kind === "hello") return;
    if (
      [
        "work_updated",
        "session_launch",
        "session_status",
        "session_deleted",
        "attention",
        "resync",
      ].includes(delta.kind)
    )
      this.notifyWorkUpdates();
    if (delta.kind === "work_updated") return;
    // Which kinds actually arrive tells "one session is streaming" apart from
    // "a refetch replaced everything" — they look identical downstream.
    countDelta(delta.kind);
    if (delta.kind === "session_activity") {
      if (this.deletedSessionIds.has(delta.sessionId)) return;
      this.snapshot = { ...this.snapshot, sessions: this.snapshot.sessions.map((session) => session.id === delta.sessionId && session.hostId === delta.hostId && (session.placement?.epoch ?? 0) === delta.placementEpoch && (session.runtimeSummary?.sequence ?? 0) < delta.summary.sequence ? { ...session, runtimeSummary: delta.summary } : session) };
      this.emit();
      return;
    }
    if (delta.kind === "event") {
      this.snapshot = {
        ...this.snapshot,
        events: capEventHistory(upsertById(this.snapshot.events, delta.event)),
      };
      this.emit();
      return;
    }
    if (delta.kind === "usage") {
      if (this.usageSummaryQuery) this.scheduleUsageSummaryRefresh();
      this.emit();
      return;
    }
    if (delta.kind === "session_status") {
      if (this.deletedSessionIds.has(delta.session.id)) return;
      this.snapshot = {
        ...this.snapshot,
        sessions: limitSessionCache(
          // Ordered owner deltas may refresh derived profile/attachment fields
          // without changing the durable row timestamp. The incoming projection
          // wins ties; placement epochs and genuinely newer rows still take priority.
          reconcileSessionPlacements(
            [carryDerivedSessionFields(this.snapshot.sessions, delta.session), ...this.snapshot.sessions],
          ).sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || right.id.localeCompare(left.id)),
          this.retainedSessionIds,
        ),
      };
      this.emit();
      return;
    }
    if (delta.kind === "session_launch") {
      this.snapshot = {
        ...this.snapshot,
        sessionLaunches: mergeSessionLaunchOperations(
          [delta.operation],
          this.snapshot.sessionLaunches,
        ),
      };
      this.emit();
      return;
    }
    if (delta.kind === "session_relocation") {
      const sessionRelocations = upsertSessionRelocation(
        this.snapshot.sessionRelocations,
        delta.operation,
      );
      if (sessionRelocations === this.snapshot.sessionRelocations) return;
      this.snapshot = { ...this.snapshot, sessionRelocations };
      this.emit();
      return;
    }
    if (delta.kind === "workspace_cleanup") {
      this.snapshot = {
        ...this.snapshot,
        workspaceCleanups: upsertById(this.snapshot.workspaceCleanups, delta.operation),
      };
      this.emit();
      if (delta.operation.phase === "cleaned") this.scheduleRefetch("workspace-cleanup");
      return;
    }
    if (delta.kind === "session_deleted") {
      this.removeSessions([delta.sessionId]);
      return;
    }
    if (delta.kind === "resync") {
      // One host's bridged stream was down for a while and is back. This
      // connection never dropped, so nothing else here can tell that that
      // host's deltas were missing — reload rather than trust the gap.
      this.scheduleRefetch("remote-resync");
      return;
    }
    if (delta.kind === "host_status") {
      this.snapshot = {
        ...this.snapshot,
        hosts: upsertById(this.snapshot.hosts, { ...delta.host, runtimeEventsCompatibility: runtimeEventsCompatibility(delta.host) }),
      };
      this.emit();
      return;
    }
    if (delta.kind === "attention") {
      this.snapshot = {
        ...this.snapshot,
        attention: upsertById(this.snapshot.attention, delta.item),
      };
      this.emit();
      return;
    }
    if (delta.kind === "pull_request") {
      const associations = this.snapshot.sessionPullRequests.slice();
      for (const association of delta.associations) {
        const index = associations.findIndex(
          (candidate) =>
            candidate.sessionId === association.sessionId &&
            candidate.pullRequestId === association.pullRequestId,
        );
        if (index === -1) associations.push(association);
        else associations[index] = association;
      }
      this.snapshot = {
        ...this.snapshot,
        pullRequests: upsertById(this.snapshot.pullRequests, delta.pullRequest),
        sessionPullRequests: associations,
      };
      this.emit();
      return;
    }
    if (delta.kind === "runtime_event") {
      const tracked = this.runtimeEventBackfillSessionIds.has(delta.event.sessionId);
      // An old stream can still deliver while its replacement opens. It must
      // not refill a transcript we just evicted from the warm set.
      if (
        !tracked &&
        this.sparseRuntimeEventSessionIds.has(delta.event.sessionId) &&
        !FLEET_STATUS_RUNTIME_EVENT_TYPES.has(delta.event.type)
      )
        return;
      this.snapshot = appendRuntimeEventSnapshot(
        this.snapshot,
        tracked ? delta.event : statusOnlyRuntimeEvent(delta.event),
        delta.sequence,
      );
      this.emit();
      return;
    }
    if (delta.kind === "canvas") this.scheduleCanvasRefetch(delta.canvasId);
    // Preview environments are derived, never persisted, so they go straight to
    // the mounted surfaces rather than into State — see data/preview-stream.ts.
    if (delta.kind === "preview") publishPreviewEnvironment(delta.environment);
  }

  private scheduleUsageSummaryRefresh() {
    if (this.usageSummaryRefreshTimer !== null) {
      window.clearTimeout(this.usageSummaryRefreshTimer);
    }
    this.usageSummaryRefreshTimer = window.setTimeout(() => {
      this.usageSummaryRefreshTimer = null;
      if (this.usageSummaryQuery) {
        void this.loadUsageSummary(this.usageSummaryQuery).catch(() => undefined);
      }
    }, 500);
  }

  reconcileSnapshot(snapshot: SnapshotResponse) {
    snapshot = { ...snapshot, hosts: (snapshot.hosts ?? []).map((host) => ({ ...host, runtimeEventsCompatibility: runtimeEventsCompatibility(host) })) };
    // Preserve the live RuntimeEvent buffer + optimistic resolution overlay across
    // reconcile too (same rationale as load()).
    const previousSessionLaunches = this.snapshot.sessionLaunches;
    const normalized = normalizeFleetSnapshot(
      snapshot,
      this.snapshot.runtimeEvents,
      this.snapshot.resolvedRequestIds,
      this.snapshot.runtimeEventEntries,
      this.snapshot.sessionRelocations,
      this.snapshot.approvalLifecycles,
    );
    this.snapshot = removeSessionsSnapshot(
      {
        ...normalized,
        sessionLaunches: mergeSessionLaunchOperations(
          normalized.sessionLaunches,
          previousSessionLaunches,
        ),
      },
      this.deletedSessionIds,
    );
    this.error = null;
    // Wholesale authoritative replacement, low frequency: never worth deferring.
    this.emit(true);
  }

  removeSessions(sessionIds: Iterable<string>) {
    const ids = Array.from(sessionIds);
    const newTombstone = ids.some((id) => !this.deletedSessionIds.has(id));
    for (const sessionId of ids) this.deletedSessionIds.add(sessionId);
    const next = removeSessionsSnapshot(this.snapshot, ids);
    // Interest SHRINKS here. Deliberately no resubscribe: the live filter is now
    // wider than needed, which only over-delivers deltas for sessions that no
    // longer exist, and the next growth-driven swap picks the smaller set up.
    // Reconnecting eagerly would spend a connection to save nothing.
    for (const sessionId of ids) {
      this.runtimeEventBackfillSessionIds.delete(sessionId);
      this.sparseRuntimeEventSessionIds.delete(sessionId);
    }
    if (next === this.snapshot) {
      if (newTombstone) this.emit(true);
      return;
    }
    this.snapshot = next;
    // Deletion is user-initiated and removes surfaces out from under the user.
    this.emit(true);
  }

  // Optimistically mark a session's approval/user-input requestId as resolved so
  // the responded composer panel hides immediately; the derivation excludes it
  // until the authoritative provider follow-up / turn_finished arrives over SSE.
  markRequestResolved(sessionId: string, requestId: string) {
    const next = markRequestResolvedSnapshot(this.snapshot, sessionId, requestId);
    if (next === this.snapshot) return;
    this.snapshot = next;
    // Optimistic and user-initiated: the responded prompt has to disappear in the
    // click, not a frame behind whatever the session is streaming.
    this.emit(true);
  }

  // Seed a session's RuntimeEvent buffer from the daemon backfill so the rich
  // timeline reconstructs on (re)open — SSE does not replay history. Merges any
  // live events that arrived during the fetch without loss/duplication (see
  // seedRuntimeEventsSnapshot). Timeline replay stays additive on failure, but
  // approval decisions are fenced by explicit recovery state until a fresh read.
  async seedRuntimeEvents(sessionId: string, { background = false } = {}) {
    if (!sessionId) return;
    const alreadyTracked = this.runtimeEventBackfillSessionIds.has(sessionId);
    this.runtimeEventBackfillSessionIds.delete(sessionId);
    this.runtimeEventBackfillSessionIds.add(sessionId);
    while (this.runtimeEventBackfillSessionIds.size > RUNTIME_EVENT_SESSION_CACHE_LIMIT) {
      const evicted = this.runtimeEventBackfillSessionIds.values().next().value!;
      this.runtimeEventBackfillSessionIds.delete(evicted);
      this.sparseRuntimeEventSessionIds.add(evicted);
      // Fence a replay already in flight, including an eviction followed by a
      // quick reopen. Never reset the request counter (that would permit ABA).
      this.approvalReplayRequests.set(
        evicted,
        (this.approvalReplayRequests.get(evicted) ?? 0) + 1,
      );
      const entries = (this.snapshot.runtimeEventEntries[evicted] ?? [])
        .filter(({ event }) => FLEET_STATUS_RUNTIME_EVENT_TYPES.has(event.type))
        .map((entry) => ({ ...entry, event: statusOnlyRuntimeEvent(entry.event) }));
      this.snapshot = {
        ...this.snapshot,
        runtimeEventEntries: { ...this.snapshot.runtimeEventEntries, [evicted]: entries },
        runtimeEvents: {
          ...this.snapshot.runtimeEvents,
          [evicted]: (this.snapshot.runtimeEvents[evicted] ?? [])
            .filter((event) => FLEET_STATUS_RUNTIME_EVENT_TYPES.has(event.type))
            .map(statusOnlyRuntimeEvent),
        },
      };
    }
    const requestId = (this.approvalReplayRequests.get(sessionId) ?? 0) + 1;
    this.approvalReplayRequests.set(sessionId, requestId);
    const epoch = this.approvalRecoveryEpochs.get(sessionId) ?? 0;
    // Routine polling keeps the last authoritative state (or visible error)
    // while refreshing. Initial reads and reconnect recovery still fence
    // decisions until they complete; per-occurrence delivery fences also stay.
    if (!background || !this.approvalRecovery[sessionId]) {
      this.approvalRecovery = {
        ...this.approvalRecovery,
        [sessionId]: { status: "loading", blocked: this.approvalRecovery[sessionId]?.blocked ?? {} },
      };
      this.emit();
    }
    // A new or evicted timeline needs a fresh full replay and stream coverage.
    // Reopening a still-warm session does not change the subscription.
    if (!alreadyTracked) {
      // Anything buffered for this session so far arrived through the fleet-status
      // exemption, so it is sparse and unusable as a cursor.
      this.sparseRuntimeEventSessionIds.add(sessionId);
      this.scheduleResubscribe();
    }
    // Covered means the live stream carries this session's full runtime-event
    // stream, so from here on the buffer is dense and the cursor is sound.
    const covered = runtimeEventFilterCovers(this.streamFilterKey, sessionId);
    const sparse = this.sparseRuntimeEventSessionIds.has(sessionId);
    try {
      const session = this.snapshot.sessions.find((session) => session.id === sessionId);
      const host = this.snapshot.hosts.find((host) => host.id === session?.hostId);
      if (host && runtimeEventsCompatibility(host)) throw new Error(runtimeEventsCompatibility(host)!.message);
      const current = this.snapshot.runtimeEventEntries[sessionId] ?? [];
      const afterSequence = sparse ? undefined : current.at(-1)?.sequence;
      const { events, lastSequence, reset, approvals } = await client.getRuntimeEvents(
        sessionId,
        afterSequence,
      );
      if (this.approvalReplayRequests.get(sessionId) !== requestId) return;
      if (reset) this.conversationReplayVersions[sessionId] = (this.conversationReplayVersions[sessionId] ?? 0) + 1;
      this.snapshot = seedRuntimeEventsSnapshot(
        this.snapshot,
        sessionId,
        events,
        lastSequence,
        reset,
        approvals,
      );
      if (covered) this.sparseRuntimeEventSessionIds.delete(sessionId);
      const blocked = { ...this.approvalRecovery[sessionId]?.blocked };
      if (epoch === (this.approvalRecoveryEpochs.get(sessionId) ?? 0)) {
        for (const approval of approvals ?? []) {
          if (
            approval.sessionId === sessionId &&
            (approval.state !== "pending" || blocked[approval.approvalId] === "uncertain")
          )
            delete blocked[approval.approvalId];
        }
      }
      this.approvalRecovery = {
        ...this.approvalRecovery,
        [sessionId]: {
          status: approvals === undefined ? "error" : "ready",
          error:
            approvals === undefined
              ? "This host did not provide authoritative approval state."
              : undefined,
          blocked,
        },
      };
      this.emit();
    } catch (reason) {
      if (this.approvalReplayRequests.get(sessionId) !== requestId) return;
      this.approvalRecovery = {
        ...this.approvalRecovery,
        [sessionId]: {
          status: "error",
          error: reason instanceof Error ? reason.message : String(reason),
          blocked: this.approvalRecovery[sessionId]?.blocked ?? {},
        },
      };
      this.emit();
    }
  }

  // --- Provider instances (profiles) -----------------------------------------

  // Adopt a fresh full catalog: store the superset for the management panel and
  // recompute the enabled subset the composer picker reads off the snapshot, so
  // one CRUD round-trip updates BOTH surfaces without a snapshot reload.
  private applyProviderInstances(all: ProviderInstanceRecord[], hostId?: string) {
    const owner =
      hostId ??
      all[0]?.hostId ??
      this.snapshot.hosts.find((host) => host.reachableVia === "local")?.id;
    if (!owner || all.some((instance) => instance.hostId !== owner))
      throw new Error("The profile catalog returned a different owning host.");
    this.allProviderInstances = [
      ...this.allProviderInstances.filter((instance) => instance.hostId !== owner),
      ...all,
    ];
    this.snapshot = {
      ...this.snapshot,
      providerInstances: [
        ...(this.snapshot.providerInstances ?? []).filter((instance) => instance.hostId !== owner),
        ...all.filter((instance) => instance.enabled),
      ],
    };
    this.emit(true);
  }

  private providerCatalogRequests = new Map<string, number>();
  async loadProviderInstances(hostId?: string) {
    const key = hostId ?? "";
    const generation = (this.providerCatalogRequests.get(key) ?? 0) + 1;
    this.providerCatalogRequests.set(key, generation);
    const { instances } = await client.loadAllProviderInstances(hostId);
    if (this.providerCatalogRequests.get(key) === generation)
      this.applyProviderInstances(instances, hostId);
  }

  async createProviderInstance(request: CreateProviderInstanceRequest) {
    const key = request.hostId ?? "";
    const generation = (this.providerCatalogRequests.get(key) ?? 0) + 1;
    this.providerCatalogRequests.set(key, generation);
    const { instances } = await client.createProviderInstance(request);
    if (this.providerCatalogRequests.get(key) === generation)
      this.applyProviderInstances(instances, request.hostId);
    else await this.loadProviderInstances(request.hostId);
  }

  async updateProviderInstance(
    id: string,
    request: UpdateProviderInstanceRequest,
    hostId?: string,
  ) {
    const key = hostId ?? "";
    const generation = (this.providerCatalogRequests.get(key) ?? 0) + 1;
    this.providerCatalogRequests.set(key, generation);
    const { instances } = await client.updateProviderInstance(id, request, hostId);
    if (this.providerCatalogRequests.get(key) === generation)
      this.applyProviderInstances(instances, hostId);
    else await this.loadProviderInstances(hostId);
  }

  async deleteProviderInstance(id: string, hostId?: string) {
    const key = hostId ?? "";
    const generation = (this.providerCatalogRequests.get(key) ?? 0) + 1;
    this.providerCatalogRequests.set(key, generation);
    const { instances } = await client.deleteProviderInstance(id, hostId);
    if (this.providerCatalogRequests.get(key) === generation)
      this.applyProviderInstances(instances, hostId);
    else await this.loadProviderInstances(hostId);
  }

  private scheduleRefetch(cause: RefetchCause) {
    if (this.refetchTimer !== null) return;
    // Tagged so a refetch storm can be told apart from ordinary traffic: a
    // whole-snapshot reload re-keys every derivation at once, and nine of them
    // in five idle minutes is a symptom of something upstream, not of load.
    this.refetchTimer = setTimeout(() => {
      this.refetchTimer = null;
      void this.load(cause).catch(() => undefined);
    }, 500);
  }

  private scheduleCanvasRefetch(canvasId: string) {
    if (this.canvasRefetchTimers.has(canvasId)) return;
    const timer = window.setTimeout(() => {
      this.canvasRefetchTimers.delete(canvasId);
      void this.loadCanvasGraph(canvasId).catch(() => this.scheduleRefetch("canvas-graph"));
    }, 200);
    this.canvasRefetchTimers.set(canvasId, timer);
  }

  async loadCanvasGraph(canvasId: string) {
    const graph = await client.loadCanvasGraph(canvasId);
    this.applyCanvasGraph(canvasId, graph);
  }

  applyCanvasGraph(canvasId: string, graph: CanvasGraphResponse) {
    this.snapshot = replaceCanvasGraphSnapshot(this.snapshot, canvasId, graph);
    this.error = null;
    this.emit();
  }

  // Coalesced change notification. `version` (the useSyncExternalStore snapshot)
  // advances with the state change itself, but listeners are woken at most once
  // per EMIT_COALESCE_MS window: leading edge first — so a single user-initiated
  // change still renders in the same tick — then a trailing flush for everything
  // that arrived during the window, re-armed for as long as changes keep coming.
  //
  // This collapses NOTIFICATIONS ONLY. `this.snapshot` is already fully updated
  // by the caller before we get here, so every delta is still applied, in order,
  // whether or not its own notification is collapsed into a later one.
  //
  // `immediate` forces the pending flush out now, for interactive/optimistic
  // paths that must not wait even a frame behind a streaming session.
  private emit(immediate = false) {
    this.version += 1;
    this.emitPending = true;
    // Arm the window BEFORE flushing, so (a) a listener that writes back into the
    // store re-entrantly coalesces instead of recursing, and (b) anything left
    // pending by such a re-entrant write is still guaranteed a trailing flush.
    const leadingEdge = this.emitFlushTimer === null;
    if (leadingEdge) this.scheduleEmitFlush();
    if (leadingEdge || immediate) this.flushEmit();
  }

  private scheduleEmitFlush() {
    // Idempotent: a re-entrant emit (a listener writing back into the store) may
    // have re-armed the window already, and two live timers would double the
    // wake-ups this exists to prevent.
    if (this.emitFlushTimer !== null) return;
    this.emitFlushTimer = setTimeout(() => {
      this.emitFlushTimer = null;
      if (!this.emitPending) return;
      this.flushEmit();
      // Changes are still arriving: keep the window open so a sustained stream
      // stays at one wake-up per window instead of alternating leading edges.
      this.scheduleEmitFlush();
    }, EMIT_COALESCE_MS);
  }

  /**
   * Deliver any pending change notification now. Exposed so tests (and any
   * caller that must observe listeners synchronously) can flush deterministically
   * instead of sleeping out the coalescing window.
   */
  flushEmit() {
    if (!this.emitPending || this.emitting) return;
    this.emitPending = false;
    this.emitting = true;
    // Everything derived from the snapshot is rebuilt inside this call, so it is
    // the one place worth accounting for allocation. Dev-only and silent unless
    // a single wake-up gets expensive; see emit-cost-log.ts.
    withEmitCostAccounting(() => {
      try {
        for (const listener of this.listeners) listener();
      } finally {
        this.emitting = false;
      }
    });
  }
}

export const fleetStore = new FleetStore();
