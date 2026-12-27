import {
  classifySessionBucket,
  deriveSessionBucket,
  summarizeSessionForBucket,
  summarizePullRequests,
  type SessionBucketSummary,
  type AttentionItemRecord,
  type CanvasFrameRecord,
  type CanvasGraphNodeRecord,
  type CanvasLinkRecord,
  type FilesystemContextRecord,
  type GitHubPullRequestRecord,
  type HostRecord,
  type NormalizedEventRecord,
  type ProjectDeploymentRecord,
  type ProjectRecord,
  type RuntimeEvent,
  type SessionRecord,
  type SessionPullRequestRecord,
} from "@agent-canvas/shared";
import { relativeTime, runtimeAdapterLabels } from "./view-model-formatters";
import { sessionLineVM, shortText } from "./session-line-text";

export { relativeTime } from "./view-model-formatters";
export { toMachineVM, type MachineVM } from "./machine-view-models";

export type SessionLineVM = {
  t: string;
  c: string;
  extra?: string;
};

export type SessionVM = {
  id: string;
  hostId: string;
  contextId: string;
  name: string;
  desc: string;
  status: ReturnType<typeof deriveSessionBucket>;
  host: string;
  project: string;
  branch: string;
  tool: string;
  /** Relative age since the session was created. */
  time: string;
  /** Latest activity timestamp, kept for recency ordering. */
  activityAt?: string;
  adapterSessionId?: string;
  parentSessionId?: string;
  runtimeAttachment?: SessionRecord["runtimeAttachment"];
  disposition?: SessionRecord["disposition"];
  contextRemovedAt?: string;
  forked: boolean;
  workingLabel?: string;
  activity?: SessionBucketSummary["activity"];
  lines: SessionLineVM[];
  pullRequests?: GitHubPullRequestRecord[];
  pullRequestSummary?: ReturnType<typeof summarizePullRequests>;
};

export type ProjectVM = {
  id: string;
  name: string;
  repo: string;
  branch: string;
  deps: {
    machineId: string;
    contextId: string;
    machine: string;
    path: string;
    branch: string;
    commit: string;
    dirty: boolean;
    worktrees: number;
    wtProvisioned?: boolean;
    synced: string;
  }[];
};

/**
 * A session view-model minus everything the clock decides, plus the bucket
 * summary needed to decide it.
 *
 * The split exists because the two halves have completely different lifetimes.
 * The data half is expensive — it sorts the session's events, builds its lines,
 * summarizes its pull requests — and changes only when that session's records
 * change. The clock half is three fields, and MUST be recomputed constantly:
 * a quiet session becomes "idle" at STALE_MS and a silent host turns its
 * sessions "down" at HOST_OFFLINE_MS with no delta involved.
 *
 * Deriving both together forced the whole list to be rebuilt on a timer just to
 * keep those transitions moving. Keeping them apart lets the data half be
 * memoized on input identity while the overlay stays free.
 */
export type SessionCoreVM = {
  vm: Omit<SessionVM, "status" | "workingLabel" | "time">;
  bucketSummary: SessionBucketSummary;
};

/**
 * Takes the host's NAME rather than the host record, deliberately.
 *
 * The record is replaced on every heartbeat (`lastSeen`, `resources`), so
 * depending on it here would invalidate every session's core every few seconds
 * — one of the reasons an earlier memo attempt could never hit. Only the name
 * is data; everything else the host contributes is clock-derived and belongs to
 * `finishSessionVM`.
 */
export function toSessionCoreVM(
  session: SessionRecord,
  hostName: string | undefined,
  context: FilesystemContextRecord | undefined,
  events: readonly NormalizedEventRecord[] = [],
  attention: readonly AttentionItemRecord[] = [],
  runtimeEvents: readonly RuntimeEvent[] = [],
  projectName?: string,
  associatedPullRequests: readonly GitHubPullRequestRecord[] = [],
): SessionCoreVM {
  const latestEvents = events
    .filter((event) => event.sessionId === session.id)
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    .slice(0, 5)
    .reverse();
  const lines =
    session.runtimeSummary?.lastRootMessage ? [{ t: shortText(session.runtimeSummary.lastRootMessage, 96), c: "var(--color-text-secondary)" }] : latestEvents.length > 0
      ? latestEvents.map(sessionLineVM)
      : [{ t: shortText(session.prompt, 96), c: "#6f6f78" }];
  const latestActivityAt = session.runtimeSummary?.lastActivityAt ?? (
    latestEvents.reduce(
      (latest, event) =>
        Date.parse(event.timestamp) > Date.parse(latest) ? event.timestamp : latest,
      session.updatedAt,
    ) || session.updatedAt);
  const pullRequests = associatedPullRequests as GitHubPullRequestRecord[];
  return {
    bucketSummary: summarizeSessionForBucket(session, attention, events, runtimeEvents),
    vm: {
      id: session.id,
      hostId: session.hostId,
      contextId: session.contextId,
      name: session.title || session.id,
      desc: shortText(session.prompt),
      host: hostName ?? session.hostId,
      project:
        projectName ??
        session.contextSnapshot?.projectName ??
        context?.label ??
        session.contextSnapshot?.label ??
        context?.repo?.root ??
        session.contextSnapshot?.repoRoot ??
        "Unassigned",
      branch: context?.repo?.branch ?? session.contextSnapshot?.branch ?? "main",
      tool: runtimeAdapterLabels[session.runtimeAdapter],
      activityAt: latestActivityAt,
      adapterSessionId: session.adapterSessionId,
      parentSessionId: session.parentSessionId,
      runtimeAttachment: session.runtimeAttachment,
      disposition: session.disposition ?? "open",
      contextRemovedAt: session.contextSnapshot?.removedAt,
      forked: Boolean(session.parentSessionId),
      lines,
      pullRequests,
      pullRequestSummary: summarizePullRequests(pullRequests),
    },
  };
}

/**
 * The clock overlay: three fields, no scanning, run on every rebuild.
 *
 * Takes the raw `session` and `host` because classification reads
 * `session.status` / `disposition` / `runtimeAttachment` and `host.pairing` /
 * `lastSeen`. Neither is duplicated into the core — the session record is
 * already a memo key, and the host record is deliberately not one.
 */
export function finishSessionVM(
  core: SessionCoreVM,
  session: SessionRecord,
  host: HostRecord | undefined,
  referenceTime: number,
): SessionVM {
  const bucket = classifySessionBucket(core.bucketSummary, session, host, referenceTime);
  return {
    ...core.vm,
    status: bucket,
    activity: bucket === "progress" || bucket === "input" ? core.bucketSummary.activity : undefined,
    workingLabel: bucket === "progress" ? "active" : undefined,
    time: relativeTime(session.createdAt, referenceTime),
  };
}

/**
 * Unchanged signature, now a composition of the two halves, so every caller
 * that derives one session in isolation is unaffected.
 */
export function toSessionVM(
  session: SessionRecord,
  host: HostRecord | undefined,
  context: FilesystemContextRecord | undefined,
  events: readonly NormalizedEventRecord[] = [],
  attention: readonly AttentionItemRecord[] = [],
  runtimeEvents: readonly RuntimeEvent[] = [],
  projectName?: string,
  pullRequests: readonly GitHubPullRequestRecord[] = [],
  associations: readonly SessionPullRequestRecord[] = [],
): SessionVM {
  const associatedIds = new Set(
    associations
      .filter((association) => association.sessionId === session.id)
      .map((association) => association.pullRequestId),
  );
  const associatedPullRequests = pullRequests
    .filter((pullRequest) => associatedIds.has(pullRequest.id))
    .sort(
      (left, right) =>
        Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.number - right.number,
    );
  return finishSessionVM(
    toSessionCoreVM(
      session,
      host?.name,
      context,
      events,
      attention,
      runtimeEvents,
      projectName,
      associatedPullRequests,
    ),
    session,
    host,
    Date.now(),
  );
}

export function isProjectActiveSession(session: Pick<SessionVM, "status">) {
  return session.status === "input" || session.status === "review" || session.status === "progress";
}

export function sessionsForDeployment(
  deployment: ProjectVM["deps"][number],
  sessions: SessionVM[],
) {
  return sessions.filter(
    (session) => session.hostId === deployment.machineId && session.contextId === deployment.contextId,
  );
}

export function sessionsForHost(sessions: SessionVM[], hostId?: string) {
  return hostId ? sessions.filter((session) => session.hostId === hostId) : sessions;
}

export function sessionsForProject(project: ProjectVM, sessions: SessionVM[]) {
  const deploymentKeys = new Set(
    project.deps.map((deployment) => `${deployment.machineId}\u0000${deployment.contextId}`),
  );
  return sessions.filter((session) =>
    deploymentKeys.has(`${session.hostId}\u0000${session.contextId}`),
  );
}

export function toProjectVM(
  project: ProjectRecord,
  deployments: ProjectDeploymentRecord[],
  hosts: HostRecord[],
): ProjectVM {
  return {
    id: project.id,
    name: project.name,
    repo: project.repoUrl ?? "local",
    branch: project.defaultBranch,
    deps: deployments
      .filter((deployment) => deployment.projectId === project.id)
      .map((deployment) => ({
        machineId: deployment.hostId,
        contextId: deployment.contextId,
        machine: hosts.find((host) => host.id === deployment.hostId)?.name ?? deployment.hostId,
        path: deployment.path,
        branch: deployment.branch,
        commit: deployment.commit,
        dirty: deployment.dirty,
        worktrees: deployment.worktrees,
        wtProvisioned: deployment.wtProvisioned,
        synced: relativeTime(deployment.syncedAt),
      })),
  };
}

export function toCanvasVM(
  nodes: CanvasGraphNodeRecord[],
  links: CanvasLinkRecord[],
  frames: CanvasFrameRecord[],
) {
  return { nodes, links, frames };
}
