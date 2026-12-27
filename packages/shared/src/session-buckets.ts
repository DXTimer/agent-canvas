import { deriveMachineStatus, type HostRecord } from "./host";
import {
  latestRuntimeActivity,
  reduceRuntimeObservation,
  runtimeObservationWaits,
  type RuntimeObservation,
  type RuntimeObservationEvent,
  type RuntimeActivityEvidence,
  type SessionRuntimeState,
} from "./runtime-observation";
import type {
  AttentionItemRecord,
  NormalizedEventRecord,
  SessionRecord,
  SessionStatus,
} from "./sessions";

export const STALE_MS = 90_000;

export type SessionBucket =
  | "input"
  | "review"
  | "progress"
  | "idle"
  | "stopped"
  | "done"
  | "down"
  | "unknown";

type SessionActivityEvent = {
  sessionId: string;
  type: string;
  timestamp: string;
  status?:
    | SessionStatus
    | "pending"
    | "in_progress"
    | "completed"
    | "cancelled"
    | "paused"
    | "inactive";
  toolCallId?: string;
  workId?: string;
  workKind?: "subagent" | "workflow" | "background";
  threadId?: string;
  parentThreadId?: string;
  source?: RuntimeObservation["source"];
  activity?: RuntimeObservation["activity"];
  attention?: RuntimeObservation["attention"];
  reason?: string;
};

type RuntimeActivitySummary = {
  lastTurnStarted: number;
  lastTurnFinished: number;
  latestRuntimeEventTime: number;
  latestActiveToolAt: number;
  latestActiveChildWorkAt: number;
  activeChildWork: { workId: string; kind?: string; timestamp: number }[];
  observations?: SessionRuntimeState;
};

// Fleet snapshots replace a session's runtime-event array on append and retain
// every unaffected session's array by reference. Cache the expensive bounded
// reduction by that immutable array identity so one busy session does not make
// every quiet session rescan its history on each SSE update. Weak keys prevent
// old snapshots from being retained.
const runtimeActivityCache = new WeakMap<
  readonly SessionActivityEvent[],
  { sessionId: string; state?: SessionRuntimeState; summary: RuntimeActivitySummary }
>();

/**
 * The data-only half of the bucket derivation.
 *
 * Every field here is a reduction over the session's own records — no clock is
 * read. That is the whole point of the split: the expensive part (scanning
 * attention, events and the runtime buffer) depends only on data, so it can be
 * memoized on input identity, while the parts that must keep moving on their
 * own — a quiet session going idle at STALE_MS, a host going offline — are
 * recomputed cheaply against `referenceTime` on every rebuild.
 *
 * Fields mirror the locals the single-pass derivation used, deliberately, so
 * the classification below stays readable against its previous form. The one
 * collapsed field is `hasActiveExecutionEvidence`: its three comparisons are
 * all timestamp-vs-timestamp, but the guards around them (`hostUnavailable` in
 * particular) are NOT, and folding those in here is the way to silently freeze
 * a session on "progress" forever.
 */
export type SessionBucketSummary = {
  activity: { main: boolean; agents: number; commands: number; bounded: boolean };
  /** The raw evidence disjunction only. The `!hostUnavailable` /
   *  `!terminalSession` / not-detached guards belong to classification. */
  hasActiveExecutionEvidence: boolean;
  /** Native work can continue after its terminal/control surface disconnects. */
  hasProviderExecutionEvidence: boolean;
  latestRunningEvidenceAt: number;
  lastTurnFinished: number;
  /** Newest event or runtime event, falling back to `updatedAt`. Parsed from
   *  records, so data — it is compared against the clock, not read from it. */
  activityTime: number;
  dispositionAt: number;
  reviewedAt: number;
  reviewed: boolean;
  hasSessionFailureEvent: boolean;
  hasSessionAttentionHistory: boolean;
  hasOpenFailedAttention: boolean;
  hasOpenReviewAttention: boolean;
  openInputAttentionCount: number;
  latestInputAttentionAt: number;
  providerActivity?: RuntimeActivityEvidence;
  providerWaitCount: number;
  providerWaitReason?: string;
};

export function summarizeSessionForBucket(
  session: SessionRecord,
  attention: readonly AttentionItemRecord[] = [],
  events: readonly NormalizedEventRecord[] = [],
  runtimeEvents: readonly SessionActivityEvent[] = [],
): SessionBucketSummary {
  // Reduce each source once. Session lists call this derivation frequently, so
  // avoid filter/map chains and avoid rescanning the bounded runtime buffer for
  // every individual signal.
  let reviewed = false;
  let reviewedAt = 0;
  let hasSessionAttentionHistory = false;
  let hasOpenFailedAttention = false;
  let hasOpenReviewAttention = false;
  let openInputAttentionCount = 0;
  let latestInputAttentionAt = 0;
  for (const item of attention) {
    if (item.sessionId !== session.id) continue;
    if (
      session.runtimeSummary?.pendingAttentionIds &&
      ["question", "approval_needed"].includes(item.type) &&
      !session.runtimeSummary.pendingAttentionIds.includes(item.id)
    )
      continue;
    hasSessionAttentionHistory = true;
    if (item.type === "review_ready" && item.state === "resolved") {
      reviewed = true;
      reviewedAt = Math.max(reviewedAt, parsedTimestamp(item.resolvedAt ?? item.createdAt));
    }
    if (item.state !== "open") continue;
    if (item.type === "failed") hasOpenFailedAttention = true;
    if (item.type === "review_ready") hasOpenReviewAttention = true;
    if (item.type === "question" || item.type === "approval_needed") {
      openInputAttentionCount += 1;
      latestInputAttentionAt = Math.max(latestInputAttentionAt, parsedTimestamp(item.createdAt));
    }
  }

  let latestSessionFailureAt = 0;
  let latestSessionStartedAt = 0;
  let latestEventTime = 0;
  let latestNormalizedRunningEvidenceAt = 0;
  for (const event of session.runtimeSummary ? [] : events) {
    if (event.sessionId !== session.id) continue;
    const timestamp = parsedTimestamp(event.timestamp);
    latestEventTime = Math.max(latestEventTime, timestamp);
    if (event.type === "session_failed")
      latestSessionFailureAt = Math.max(latestSessionFailureAt, timestamp);
    if (event.type === "session_started")
      latestSessionStartedAt = Math.max(latestSessionStartedAt, timestamp);
    if (
      (event.type === "progress" && event.summary === "Turn started.") ||
      (event.type === "tool_activity" && event.summary.startsWith("Running "))
    ) {
      latestNormalizedRunningEvidenceAt = Math.max(latestNormalizedRunningEvidenceAt, timestamp);
    }
  }

  const runtimeActivity = summarizeRuntimeActivity(session.id, runtimeEvents, session.runtimeState);
  const checkpoint = session.runtimeSummary;
  const lastTurnStarted = checkpoint
    ? parsedTimestamp(checkpoint.lastRootTurnStartedAt ?? "")
    : runtimeActivity.lastTurnStarted;
  const lastTurnFinished = checkpoint
    ? parsedTimestamp(checkpoint.lastRootTurnFinishedAt ?? "")
    : runtimeActivity.lastTurnFinished;
  const latestRuntimeEventTime = Math.max(
    runtimeActivity.latestRuntimeEventTime,
    parsedTimestamp(checkpoint?.lastActivityAt ?? ""),
  );
  const latestActiveToolAt = checkpoint
    ? Math.max(0, ...Object.values(checkpoint.activeTools).map(parsedTimestamp))
    : runtimeActivity.latestActiveToolAt;
  const latestActiveChildWorkAt = checkpoint
    ? Math.max(0, ...Object.values(checkpoint.activeChildren).map(parsedTimestamp))
    : runtimeActivity.latestActiveChildWorkAt;
  if (checkpoint?.terminalStatus === "failed")
    latestSessionFailureAt = parsedTimestamp(checkpoint.terminalAt ?? checkpoint.lastActivityAt);
  const providerActivity = latestRuntimeActivity(runtimeActivity.observations);
  const providerWaits = runtimeObservationWaits(runtimeActivity.observations);
  const providerAt = parsedTimestamp(providerActivity?.timestamp ?? "");
  const providerIdleAt =
    providerActivity && providerActivity.activity !== "running" ? providerAt : 0;
  const unavailableAt = parsedTimestamp(runtimeActivity.observations?.unavailableAt ?? "");
  const lastRootEvidenceAt = Math.max(lastTurnStarted, latestActiveToolAt);
  const rootHasExecution =
    (providerActivity?.activity === "running" &&
      providerActivity.workKind !== "background" &&
      providerAt >= lastTurnFinished) ||
    (lastRootEvidenceAt > providerIdleAt && lastRootEvidenceAt > lastTurnFinished);
  const providerBackgroundWork =
    providerActivity?.activity === "running" &&
    providerActivity.workKind === "background" &&
    providerAt > unavailableAt;
  const nativeChildAt = Object.values(runtimeActivity.observations?.children ?? {}).reduce(
    (latest, child) =>
      child.activity === "running" && parsedTimestamp(child.timestamp) > unavailableAt
        ? Math.max(latest, parsedTimestamp(child.timestamp))
        : latest,
    0,
  );
  const activeChildWork = runtimeActivity.activeChildWork.filter(
    (work) => work.timestamp > unavailableAt,
  );
  // Native Claude tasks survive the daemon. Fresh provider evidence restores
  // their durable lifecycle inventory; the reconnect itself never completes a task.
  const recoveredClaudeWork =
    session.runtimeAdapter === "claude-code" &&
    providerAt > unavailableAt &&
    (providerActivity?.activity === "running" || providerActivity?.activity === "idle");
  const childWorkAvailable = latestActiveChildWorkAt > unavailableAt || recoveredClaudeWork;
  let agents = childWorkAvailable ? (checkpoint?.activeAgentCount ?? 0) : 0;
  let commands =
    childWorkAvailable || providerBackgroundWork
      ? (checkpoint?.activeBackgroundCommandCount ?? 0)
      : 0;
  let eventAgents = 0;
  let eventCommands = 0;
  for (const work of activeChildWork) {
    if (work.kind === "background") eventCommands++;
    else if (work.kind === "subagent" || work.kind === "workflow") eventAgents++;
  }
  if (!checkpoint) {
    agents = eventAgents;
    commands = eventCommands;
  }
  // A process-verified native shell state reconfirms independent work after a
  // daemon restart. Keep its retained task count; without one, report a lower bound.
  const bounded = providerBackgroundWork && commands === 0;
  if (bounded) commands = 1;
  // These are overlapping provider inventories, not additional agents.
  const observedAgents = Object.values(runtimeActivity.observations?.children ?? {}).filter(
    (child) => child.activity === "running" && parsedTimestamp(child.timestamp) > unavailableAt,
  ).length;
  agents = Math.max(agents, observedAgents);

  const sessionStatusRunningEvidenceAt =
    session.status === "running" || session.status === "starting" || session.status === "queued"
      ? parsedTimestamp(session.updatedAt)
      : 0;

  const fallbackTime = Date.parse(session.updatedAt);
  const latestRecoveryEvidenceAt = Math.max(
    latestSessionStartedAt,
    lastRootEvidenceAt,
    sessionStatusRunningEvidenceAt,
    providerActivity?.activity === "running" || providerActivity?.activity === "idle"
      ? providerAt
      : 0,
  );

  return {
    activity: { main: rootHasExecution, agents, commands, bounded },
    hasActiveExecutionEvidence:
      latestActiveChildWorkAt > unavailableAt ||
      agents > 0 ||
      commands > 0 ||
      nativeChildAt > 0 ||
      rootHasExecution ||
      providerBackgroundWork,
    hasProviderExecutionEvidence:
      (providerActivity?.activity === "running" && providerAt >= lastTurnFinished) ||
      (recoveredClaudeWork && (agents > 0 || commands > 0)) ||
      nativeChildAt > 0,
    latestRunningEvidenceAt: Math.max(
      sessionStatusRunningEvidenceAt,
      lastTurnStarted,
      latestActiveToolAt,
      latestActiveChildWorkAt,
      latestNormalizedRunningEvidenceAt,
      providerActivity?.activity === "running" ? providerAt : 0,
      nativeChildAt,
    ),
    lastTurnFinished,
    activityTime:
      Math.max(latestEventTime, latestRuntimeEventTime) ||
      (Number.isFinite(fallbackTime) ? fallbackTime : 0),
    dispositionAt: parsedTimestamp(session.dispositionAt ?? ""),
    reviewedAt,
    reviewed,
    hasSessionFailureEvent:
      latestSessionFailureAt > 0 && latestSessionFailureAt >= latestRecoveryEvidenceAt,
    hasSessionAttentionHistory,
    hasOpenFailedAttention,
    hasOpenReviewAttention,
    openInputAttentionCount,
    latestInputAttentionAt,
    providerActivity,
    providerWaitCount: providerWaits.length,
    providerWaitReason: providerWaits[0]?.reason,
  };
}

/**
 * The clock-reading half. Cheap, allocation-free, and re-run on every rebuild.
 *
 * `referenceTime` is an explicit parameter and must stay one: a `Date.now()`
 * inside here would make the result untestable at a chosen instant, and the
 * tests that prove a session still goes idle and a host still goes offline
 * depend on calling this twice against one summary.
 */
export function classifySessionBucket(
  summary: SessionBucketSummary,
  session: SessionRecord,
  host: HostRecord | undefined,
  referenceTime: number,
): SessionBucket {
  const hostUnavailable = Boolean(
    host &&
    (host.pairing?.state !== undefined && host.pairing.state !== "paired"
      ? true
      : deriveMachineStatus(host, referenceTime) === "offline"),
  );
  const terminalSession =
    session.status === "finished" ||
    session.status === "failed" ||
    session.status === "stopped" ||
    session.status === "archived";
  const activeExecution =
    !hostUnavailable &&
    !terminalSession &&
    !summary.hasSessionFailureEvent &&
    !summary.hasOpenFailedAttention &&
    (session.runtimeAttachment?.state !== "detached" || summary.hasProviderExecutionEvidence) &&
    summary.hasActiveExecutionEvidence;

  // A persisted disposition describes a quiescent session. Provider-owned work
  // can outlive the parent turn, so live execution must win over both disposition
  // and review attention. A newer running transition also makes an older
  // disposition stale even before the provider emits its first turn boundary.
  const hasDoneDisposition = session.disposition === "done" || session.disposition === "discarded";
  const effectiveDoneDisposition =
    hasDoneDisposition &&
    summary.latestRunningEvidenceAt <= summary.dispositionAt &&
    !activeExecution;
  const effectiveReviewed =
    summary.reviewed && summary.latestRunningEvidenceAt <= summary.reviewedAt && !activeExecution;

  // Unrelated tool output or child work never answers an outstanding request.
  // Only an explicit resolution removes it from attention or provider evidence.
  const hasCurrentInputAttention =
    summary.openInputAttentionCount > 0 || summary.providerWaitCount > 0;
  if (activeExecution) return hasCurrentInputAttention ? "input" : "progress";
  if (session.status === "archived") return "done";
  if ((effectiveDoneDisposition || effectiveReviewed) && !hasCurrentInputAttention) return "done";

  if (hostUnavailable) return "down";
  if (
    session.status === "failed" ||
    session.status === "stopping" ||
    summary.hasOpenFailedAttention ||
    summary.hasSessionFailureEvent
  ) {
    return "down";
  }
  if (session.status === "stopped") return "stopped";
  if (
    (session.status === "needs_attention" &&
      !summary.hasSessionAttentionHistory &&
      !summary.providerActivity &&
      !session.runtimeState &&
      summary.latestRunningEvidenceAt === 0) ||
    hasCurrentInputAttention
  ) {
    return "input";
  }
  if (summary.hasOpenReviewAttention) return "review";
  if (
    summary.providerActivity?.activity === "unknown" ||
    summary.providerActivity?.activity === "unavailable"
  )
    return "unknown";
  if (session.status === "finished") return "review";
  if (summary.providerActivity?.activity === "idle") return "idle";
  if (
    session.status === "running" ||
    session.status === "starting" ||
    session.status === "queued" ||
    session.status === "needs_attention"
  ) {
    // Attachment establishes liveness, not idleness. A quiet thinking/tool phase
    // may emit nothing; only a completed turn or a native idle observation can
    // establish idle. Missing evidence becomes unknown until reconciliation.
    if (session.runtimeAttachment?.state === "attached") {
      if (summary.lastTurnFinished > 0) return "idle";
      if (referenceTime - summary.activityTime > STALE_MS) return "unknown";
      return "progress";
    }

    // A recoverable detached runtime is available to continue but is not asking
    // the user a question. Reserve NEEDS INPUT for an actual open request.
    if (session.runtimeAttachment?.state === "detached" && session.runtimeAttachment.recoverable) {
      return "idle";
    }
    return referenceTime - summary.activityTime <= STALE_MS ? "progress" : "unknown";
  }
  return "unknown";
}

/**
 * Unchanged signature, now a composition of the two halves. Callers that derive
 * one session's bucket in isolation keep using this; the fleet list splits the
 * two so the data half can be memoized.
 */
export function deriveSessionBucket(
  session: SessionRecord,
  attention: readonly AttentionItemRecord[] = [],
  host?: HostRecord,
  referenceTime = Date.now(),
  events: readonly NormalizedEventRecord[] = [],
  runtimeEvents: readonly SessionActivityEvent[] = [],
): SessionBucket {
  return classifySessionBucket(
    summarizeSessionForBucket(session, attention, events, runtimeEvents),
    session,
    host,
    referenceTime,
  );
}

function summarizeRuntimeActivity(
  sessionId: string,
  runtimeEvents: readonly SessionActivityEvent[],
  state?: SessionRuntimeState,
): RuntimeActivitySummary {
  const cached = runtimeActivityCache.get(runtimeEvents);
  if (cached?.sessionId === sessionId && cached.state === state) return cached.summary;

  let lastTurnStarted = 0;
  let lastTurnFinished = 0;
  let latestRuntimeEventTime = 0;
  let latestToolStates: Map<string, { status: string; timestamp: number }> | undefined;
  let latestChildWorkStates:
    | Map<string, { status: string; timestamp: number; kind?: string }>
    | undefined;
  let anonymousActiveToolAt = 0;
  let observations = state;
  for (const event of runtimeEvents) {
    if (event.sessionId !== sessionId) continue;
    const timestamp = parsedTimestamp(event.timestamp);
    latestRuntimeEventTime = Math.max(latestRuntimeEventTime, timestamp);
    if (event.type === "runtime_observation" && event.source)
      observations = reduceRuntimeObservation(observations, event as RuntimeObservationEvent);
    if (!event.parentThreadId && event.type === "turn_started")
      lastTurnStarted = Math.max(lastTurnStarted, timestamp);
    if (!event.parentThreadId && event.type === "turn_finished")
      lastTurnFinished = Math.max(lastTurnFinished, timestamp);
    if (event.type === "tool_call" && event.status) {
      if (event.parentThreadId) continue;
      if (event.toolCallId) {
        latestToolStates ??= new Map();
        latestToolStates.set(event.toolCallId, { status: event.status, timestamp });
      } else if (event.status === "pending" || event.status === "in_progress") {
        anonymousActiveToolAt = Math.max(anonymousActiveToolAt, timestamp);
      }
    }
    if (event.type === "child_work_status" && event.workId && event.status) {
      latestChildWorkStates ??= new Map();
      const previous = latestChildWorkStates.get(event.workId);
      if (!previous || timestamp >= previous.timestamp)
        latestChildWorkStates.set(event.workId, {
          status: event.status,
          timestamp,
          kind: event.workKind,
        });
    }
  }

  let latestActiveToolAt = anonymousActiveToolAt;
  for (const tool of latestToolStates?.values() ?? []) {
    if (tool.status === "pending" || tool.status === "in_progress") {
      latestActiveToolAt = Math.max(latestActiveToolAt, tool.timestamp);
    }
  }
  let latestActiveChildWorkAt = 0;
  const activeChildWork: RuntimeActivitySummary["activeChildWork"] = [];
  for (const [workId, work] of latestChildWorkStates ?? []) {
    const native = observations?.children[workId];
    if (
      native &&
      native.activity !== "running" &&
      parsedTimestamp(native.timestamp) >= work.timestamp
    )
      continue;
    if (work.status === "in_progress" || work.status === "paused") {
      latestActiveChildWorkAt = Math.max(latestActiveChildWorkAt, work.timestamp);
      if (work.status === "in_progress")
        activeChildWork.push({ workId, kind: work.kind, timestamp: work.timestamp });
    }
  }

  const summary = {
    lastTurnStarted,
    lastTurnFinished,
    latestRuntimeEventTime,
    latestActiveToolAt,
    latestActiveChildWorkAt,
    activeChildWork,
    observations,
  };
  runtimeActivityCache.set(runtimeEvents, { sessionId, state, summary });
  return summary;
}

function parsedTimestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
