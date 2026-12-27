import { reconcileSessionPlacements } from "@agent-canvas/shared";
import { approvalRecordFromEvent, mergeApprovalRecords } from "./approval-lifecycle-model";
import type {
  AttentionItemRecord,
  BootstrapResponse,
  CanvasFrameRecord,
  CanvasGraphNodeRecord,
  CanvasLinkRecord,
  CanvasRecord,
  HostRecord,
  GitHubPullRequestRecord,
  NormalizedEventRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
  ProviderInstanceRecord,
  RuntimeEvent,
  SequencedRuntimeEvent,
  SecretsSnapshotResponse,
  SessionRecord,
  SessionPullRequestRecord,
  SessionLaunchOperation,
  SessionRelocationOperation,
  WorkspaceCleanupOperation,
  SessionUsageRecord,
  SnapshotResponse,
} from "@agent-canvas/shared";

// Cap the per-session raw RuntimeEvent buffer so a long-lived session cannot grow
// the client snapshot without bound; oldest events drop first.
export const RUNTIME_EVENT_CAP = 1000;

function newerSessionLaunchOperation(
  current: SessionLaunchOperation,
  candidate: SessionLaunchOperation,
) {
  return (candidate.updatedAt ?? "").localeCompare(current.updatedAt ?? "") >= 0
    ? candidate
    : current;
}

export function mergeSessionLaunchOperations(
  incoming: SessionLaunchOperation[],
  previous: SessionLaunchOperation[],
) {
  const merged = previous.slice();
  for (const operation of incoming) {
    const index = merged.findIndex((candidate) => candidate.id === operation.id);
    if (index === -1) merged.unshift(operation);
    else merged[index] = newerSessionLaunchOperation(merged[index]!, operation);
  }
  return merged;
}

export type FleetSnapshot = {
  approvalLifecycles?: Record<string, import("@agent-canvas/shared").ApprovalLifecycleRecord[]>;
  hosts: HostRecord[];
  contexts: SnapshotResponse["contexts"];
  projects: ProjectRecord[];
  deployments: ProjectDeploymentRecord[];
  secrets: SecretsSnapshotResponse;
  sessions: SessionRecord[];
  pullRequests: GitHubPullRequestRecord[];
  sessionPullRequests: SessionPullRequestRecord[];
  sessionLaunches: SessionLaunchOperation[];
  /** Durable relocation operations are loaded separately and updated over SSE. */
  sessionRelocations: SessionRelocationOperation[];
  workspaceCleanups: WorkspaceCleanupOperation[];
  events: NormalizedEventRecord[];
  // Raw canonical ProviderRuntime events, buffered per session (bounded to
  // RUNTIME_EVENT_CAP, oldest-dropped). Live-only: SSE `runtime_event` deltas
  // append here; the REST snapshot does not carry them.
  runtimeEvents: Record<string, RuntimeEvent[]>;
  // Sequence-bearing transport entries backing `runtimeEvents`. Kept separate
  // so timeline consumers continue to receive canonical RuntimeEvent objects
  // while reconnect/replay can merge identical payloads by exact sequence.
  runtimeEventEntries: Record<string, SequencedRuntimeEvent[]>;
  // Optimistic client-side resolution overlay: requestIds (approval/user-input)
  // the user has just answered, per session. The timeline derivation excludes
  // these from its pending lists so a responded composer panel hides immediately,
  // before the authoritative provider follow-up / turn_finished arrives over SSE.
  // Client-only, like runtimeEvents; the REST snapshot never carries it.
  resolvedRequestIds: Record<string, string[]>;
  usage: SessionUsageRecord[];
  attention: AttentionItemRecord[];
  canvases: CanvasRecord[];
  canvasNodes: CanvasGraphNodeRecord[];
  canvasLinks: CanvasLinkRecord[];
  canvasFrames: CanvasFrameRecord[];
  // The enabled provider instances (profile catalog) the composer picker selects
  // from. Static this slice: carried on the REST snapshot, no SSE delta.
  providerInstances: ProviderInstanceRecord[];
};

export const emptyFleetSnapshot: FleetSnapshot = {
  hosts: [],
  contexts: [],
  projects: [],
  deployments: [],
  secrets: { sources: [], keys: [] },
  sessions: [],
  pullRequests: [],
  sessionPullRequests: [],
  sessionLaunches: [],
  sessionRelocations: [],
  workspaceCleanups: [],
  events: [],
  runtimeEvents: {},
  runtimeEventEntries: {},
  resolvedRequestIds: {},
  usage: [],
  attention: [],
  canvases: [],
  canvasNodes: [],
  canvasLinks: [],
  canvasFrames: [],
  providerInstances: [],
};

// Carry the live per-session RuntimeEvent buffer forward across a snapshot
// (re)load, pruned to sessions still present in the incoming snapshot. The REST
// snapshot never carries raw RuntimeEvents, so WITHOUT this an unrelated refetch
// (follow-up send, status change, SSE reconnect) would wipe the rich timeline;
// pruning to present sessions still drops a deleted session's buffer on the next
// reload (the only intended drop). Backfill seeding (seedRuntimeEventsSnapshot)
// re-populates buffers that a hard page reload starts empty.
function carryForwardRuntimeEvents(
  previous: Record<string, RuntimeEvent[]>,
  sessions: SessionRecord[],
): Record<string, RuntimeEvent[]> {
  return pruneToPresentSessions(previous, sessions);
}

// Prune a per-session client-only map to sessions still present in the incoming
// snapshot (the only intended drop). Shared by the runtimeEvents buffer and the
// optimistic resolvedRequestIds overlay — both are live-only and must survive an
// unrelated REST refetch that never carries them.
function pruneToPresentSessions<T>(
  previous: Record<string, T>,
  sessions: SessionRecord[],
): Record<string, T> {
  const present = new Set(sessions.map((session) => session.id));
  const next: Record<string, T> = {};
  for (const [sessionId, value] of Object.entries(previous)) {
    if (present.has(sessionId)) next[sessionId] = value;
  }
  return next;
}

export function normalizeFleetSnapshot(
  snapshot: SnapshotResponse,
  previousRuntimeEvents: Record<string, RuntimeEvent[]> = {},
  previousResolvedRequestIds: Record<string, string[]> = {},
  previousRuntimeEventEntries: Record<string, SequencedRuntimeEvent[]> = {},
  previousSessionRelocations: SessionRelocationOperation[] = [],
  previousApprovals: NonNullable<FleetSnapshot["approvalLifecycles"]> = {},
): FleetSnapshot {
  const hosts = snapshot.hosts ?? (snapshot.host ? [snapshot.host] : []);
  return {
    hosts,
    approvalLifecycles: pruneToPresentSessions(previousApprovals, snapshot.sessions),
    contexts: snapshot.contexts,
    projects: snapshot.projects ?? [],
    deployments: snapshot.deployments ?? [],
    secrets: snapshot.secrets ?? { sources: [], keys: [] },
    sessions: snapshot.sessions,
    pullRequests: snapshot.pullRequests ?? [],
    sessionPullRequests: snapshot.sessionPullRequests ?? [],
    sessionLaunches: snapshot.sessionLaunches ?? [],
    sessionRelocations: previousSessionRelocations.filter((operation) =>
      snapshot.sessions.some((session) => session.id === operation.sessionId),
    ),
    workspaceCleanups: snapshot.workspaceCleanups ?? [],
    events: snapshot.events,
    // The REST snapshot never carries raw RuntimeEvents; preserve the live buffer
    // across the (re)load instead of clearing it (see carryForwardRuntimeEvents).
    runtimeEvents: carryForwardRuntimeEvents(previousRuntimeEvents, snapshot.sessions),
    runtimeEventEntries: pruneToPresentSessions(previousRuntimeEventEntries, snapshot.sessions),
    // Same rationale: the optimistic resolution overlay is client-only and must
    // survive the refetch (pruned to sessions still present).
    resolvedRequestIds: pruneToPresentSessions(previousResolvedRequestIds, snapshot.sessions),
    usage: snapshot.usage ?? [],
    attention: snapshot.attention ?? [],
    canvases: snapshot.canvases ?? [],
    canvasNodes: snapshot.canvasNodes,
    canvasLinks: snapshot.canvasLinks ?? [],
    canvasFrames: snapshot.canvasFrames ?? [],
    providerInstances: snapshot.providerInstances ?? [],
  };
}


export function mergeBootstrapSnapshot(
  bootstrap: BootstrapResponse,
  previous: FleetSnapshot = emptyFleetSnapshot,
  retainedIds: ReadonlySet<string> = new Set(),
): FleetSnapshot {
  const sessions = limitSessionCache(
    reconcileSessionPlacements(previous.sessions.concat(bootstrap.sessions)).sort(
      (left, right) =>
        Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || right.id.localeCompare(left.id),
    ),
    retainedIds,
  );
  return {
    ...previous,
    hosts: bootstrap.hosts,
    contexts: bootstrap.contexts,
    projects: bootstrap.projects,
    deployments: bootstrap.deployments,
    sessions,
    pullRequests: bootstrap.pullRequests ?? previous.pullRequests,
    sessionPullRequests: bootstrap.sessionPullRequests ?? previous.sessionPullRequests,
    sessionLaunches: bootstrap.sessionLaunches
      ? mergeSessionLaunchOperations(bootstrap.sessionLaunches, previous.sessionLaunches)
      : previous.sessionLaunches,
    workspaceCleanups: bootstrap.workspaceCleanups ?? previous.workspaceCleanups,
    events: bootstrap.events,
    runtimeEvents: carryForwardRuntimeEvents(previous.runtimeEvents, sessions),
    approvalLifecycles: pruneToPresentSessions(previous.approvalLifecycles ?? {}, sessions),
    runtimeEventEntries: pruneToPresentSessions(previous.runtimeEventEntries, sessions),
    resolvedRequestIds: pruneToPresentSessions(previous.resolvedRequestIds, sessions),
    usage: [],
    attention: bootstrap.attention,
    canvases: bootstrap.canvases,
    providerInstances: bootstrap.providerInstances,
  };
}

/** Keep the bounded cache's recent order while protecting the user's working set. */
export function limitSessionCache(
  sessions: SessionRecord[],
  retainedIds: ReadonlySet<string> = new Set(),
): SessionRecord[] {
  const protectedIds = new Set(
    sessions
      .filter((session) => retainedIds.has(session.id))
      .slice(0, 1_000)
      .map((session) => session.id),
  );
  let remaining = 1_000 - protectedIds.size;
  return sessions.filter((session) => protectedIds.has(session.id) || remaining-- > 0);
}

const RELOCATION_PHASE_ORDER: Record<SessionRelocationOperation["phase"], number> = {
  preflight: 0,
  quiescing: 1,
  snapshotting: 2,
  transferring: 3,
  importing: 4,
  validating: 5,
  committing: 6,
  completed: 8,
  rolling_back: 7,
  failed: 8,
};

/**
 * Accept only a newer operation snapshot. This protects live progress from an
 * older inspect response or a delayed SSE frame; retries win by attempt even
 * when the daemon timestamps are equal at millisecond resolution.
 */
export function upsertSessionRelocation(
  operations: SessionRelocationOperation[],
  next: SessionRelocationOperation,
): SessionRelocationOperation[] {
  const index = operations.findIndex((operation) => operation.id === next.id);
  if (index < 0) return [next, ...operations];
  const current = operations[index];
  const currentTime = Date.parse(current.updatedAt);
  const nextTime = Date.parse(next.updatedAt);
  const isNewer =
    nextTime > currentTime ||
    (nextTime === currentTime &&
      (next.attempt > current.attempt ||
        (next.attempt === current.attempt &&
          RELOCATION_PHASE_ORDER[next.phase] >= RELOCATION_PHASE_ORDER[current.phase])));
  if (!isNewer) return operations;
  const result = operations.slice();
  result[index] = next;
  return result;
}

export function removeSessionsSnapshot(
  snapshot: FleetSnapshot,
  sessionIds: Iterable<string>,
): FleetSnapshot {
  const removed = new Set(sessionIds);
  if (!removed.size || !snapshot.sessions.some((session) => removed.has(session.id))) {
    return snapshot;
  }
  const sessions = snapshot.sessions.filter((session) => !removed.has(session.id));
  const sessionPullRequests = snapshot.sessionPullRequests.filter(
    (association) => !removed.has(association.sessionId),
  );
  const sessionRelocations = snapshot.sessionRelocations.filter(
    (operation) => !removed.has(operation.sessionId),
  );
  const retainedPullRequestIds = new Set(
    sessionPullRequests.map((association) => association.pullRequestId),
  );
  return {
    ...snapshot,
    sessions,
    pullRequests: snapshot.pullRequests.filter((pullRequest) =>
      retainedPullRequestIds.has(pullRequest.id),
    ),
    sessionPullRequests,
    sessionRelocations,
    events: snapshot.events.filter((event) => !removed.has(event.sessionId)),
    attention: snapshot.attention.filter((item) => !item.sessionId || !removed.has(item.sessionId)),
    runtimeEvents: pruneToPresentSessions(snapshot.runtimeEvents, sessions),
    approvalLifecycles: pruneToPresentSessions(snapshot.approvalLifecycles ?? {}, sessions),
    runtimeEventEntries: pruneToPresentSessions(snapshot.runtimeEventEntries, sessions),
    resolvedRequestIds: pruneToPresentSessions(snapshot.resolvedRequestIds, sessions),
  };
}


export function appendRuntimeEventSnapshot(
  snapshot: FleetSnapshot,
  event: RuntimeEvent,
  sequence?: number,
): FleetSnapshot {
  if (sequence !== undefined && Number.isSafeInteger(sequence) && sequence > 0) {
    const record = approvalRecordFromEvent(event, sequence);
    if (record)
      snapshot = {
        ...snapshot,
        approvalLifecycles: {
          ...snapshot.approvalLifecycles,
          [event.sessionId]: mergeApprovalRecords(
            snapshot.approvalLifecycles?.[event.sessionId] ?? [],
            [record],
          ),
        },
      };
  }
  if (sequence !== undefined && Number.isSafeInteger(sequence) && sequence > 0) {
    const existing = snapshot.runtimeEventEntries[event.sessionId] ?? [];
    const lastSequence = existing.at(-1)?.sequence ?? 0;
    if (sequence <= lastSequence && existing.some((item) => item.sequence === sequence)) {
      return snapshot;
    }
    const appended = existing.concat({ sequence, event });
    // The live stream is ordered, so the hot path is O(1). Sorting is only for
    // an out-of-order item racing an HTTP replay.
    const entries =
      sequence > lastSequence
        ? appended
        : appended.sort((left, right) => left.sequence - right.sequence);
    const cappedEntries =
      entries.length > RUNTIME_EVENT_CAP
        ? entries.slice(entries.length - RUNTIME_EVENT_CAP)
        : entries;
    return {
      ...snapshot,
      runtimeEvents: {
        ...snapshot.runtimeEvents,
        [event.sessionId]: cappedEntries.map((item) => item.event),
      },
      runtimeEventEntries: {
        ...snapshot.runtimeEventEntries,
        [event.sessionId]: cappedEntries,
      },
    };
  }

  // Compatibility fallback for an older daemon that does not stamp sequence.
  const existing = snapshot.runtimeEvents[event.sessionId] ?? [];
  const next = existing.concat(event);
  const capped =
    next.length > RUNTIME_EVENT_CAP ? next.slice(next.length - RUNTIME_EVENT_CAP) : next;
  return {
    ...snapshot,
    runtimeEvents: {
      ...snapshot.runtimeEvents,
      [event.sessionId]: capped,
    },
  };
}

/**
 * Merge a sequence-aware HTTP replay with events that may already have arrived
 * over the live SSE connection. Opening SSE before replay means an event emitted
 * during the fetch is present on at least one path; sequence identity collapses
 * overlap without collapsing two distinct events with identical payloads.
 */
export function seedRuntimeEventsSnapshot(
  snapshot: FleetSnapshot,
  sessionId: string,
  backfill: SequencedRuntimeEvent[],
  lastSequence: number,
  reset: boolean,
  approvals?: import("@agent-canvas/shared").ApprovalLifecycleRecord[],
): FleetSnapshot {
  const live = snapshot.runtimeEventEntries[sessionId] ?? [];
  const base = reset
    ? backfill.concat(live.filter((item) => item.sequence > lastSequence))
    : live.concat(backfill);
  const bySequence = new Map<number, SequencedRuntimeEvent>();
  for (const item of base) bySequence.set(item.sequence, item);
  const merged = [...bySequence.values()].sort((left, right) => left.sequence - right.sequence);
  const capped =
    merged.length > RUNTIME_EVENT_CAP ? merged.slice(merged.length - RUNTIME_EVENT_CAP) : merged;
  return {
    ...snapshot,
    approvalLifecycles: {
      ...snapshot.approvalLifecycles,
      [sessionId]: mergeApprovalRecords(
        snapshot.approvalLifecycles?.[sessionId] ?? [],
        (approvals ?? []).filter((record) => record.sessionId === sessionId),
      ),
    },
    runtimeEvents: {
      ...snapshot.runtimeEvents,
      [sessionId]: capped.map((item) => item.event),
    },
    runtimeEventEntries: {
      ...snapshot.runtimeEventEntries,
      [sessionId]: capped,
    },
  };
}

// Record an optimistic resolution for a session's requestId (approval/user-input),
// deduped. The timeline derivation reads this overlay to hide a just-answered
// composer panel immediately. Idempotent: re-marking the same id is a no-op.
export function markRequestResolvedSnapshot(
  snapshot: FleetSnapshot,
  sessionId: string,
  requestId: string,
): FleetSnapshot {
  if (!sessionId || !requestId) return snapshot;
  const existing = snapshot.resolvedRequestIds[sessionId] ?? [];
  if (existing.includes(requestId)) return snapshot;
  return {
    ...snapshot,
    resolvedRequestIds: {
      ...snapshot.resolvedRequestIds,
      [sessionId]: existing.concat(requestId),
    },
  };
}

export function replaceCanvasGraphSnapshot(
  snapshot: FleetSnapshot,
  canvasId: string,
  graph: {
    revision?: number;
    nodes: CanvasGraphNodeRecord[];
    links: CanvasLinkRecord[];
    frames: CanvasFrameRecord[];
  },
): FleetSnapshot {
  return {
    ...snapshot,
    canvases: snapshot.canvases.map((canvas) =>
      canvas.id === canvasId && graph.revision !== undefined
        ? { ...canvas, revision: graph.revision }
        : canvas,
    ),
    canvasNodes: snapshot.canvasNodes
      .filter((node) => node.canvasId !== canvasId)
      .concat(graph.nodes),
    canvasLinks: snapshot.canvasLinks
      .filter((link) => link.canvasId !== canvasId)
      .concat(graph.links),
    canvasFrames: snapshot.canvasFrames
      .filter((frame) => frame.canvasId !== canvasId)
      .concat(graph.frames),
  };
}
