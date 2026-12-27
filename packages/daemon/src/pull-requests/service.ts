import type {
  FilesystemContextRecord,
  GitHubPullRequestRecord,
  RuntimeEvent,
  SessionPullRequestRecord,
  SessionPullRequestsResponse,
  SessionRecord,
} from "@agent-canvas/shared";
import { detectPullRequestCandidates } from "./detector";
import type { GitHubPullRequestClient } from "./github-client";
import {
  associatePullRequest,
  associationsForPullRequest,
  enqueuePullRequestCandidate,
  listPullRequests,
  listSessionPullRequestAssociations,
  markPullRequestCandidateConfirmed,
  pendingPullRequestCandidates,
  retryPullRequestCandidate,
  sessionPullRequests,
  staleOpenPullRequests,
  type PullRequestCandidate,
  type PullRequestDatabase,
  upsertPullRequest,
} from "./store";

type PullRequestUpdate = {
  pullRequest: GitHubPullRequestRecord;
  associations: SessionPullRequestRecord[];
};

export type PullRequestService = {
  observeRuntimeEvent(event: RuntimeEvent): void;
  listPullRequests(): GitHubPullRequestRecord[];
  listAssociations(): SessionPullRequestRecord[];
  sessionPullRequests(sessionId: string): SessionPullRequestsResponse;
  refreshSession(sessionId: string): Promise<SessionPullRequestsResponse>;
  reconcileNow(): Promise<void>;
  start(): void;
  stop(): void;
};

export function createPullRequestService({
  db,
  github,
  sessionById,
  contextById,
  onUpdate,
  clock = () => new Date().toISOString(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
}: {
  db: PullRequestDatabase;
  github: GitHubPullRequestClient;
  sessionById: (sessionId: string) => SessionRecord | undefined;
  contextById: (contextId: string) => FilesystemContextRecord | undefined;
  onUpdate?: (update: PullRequestUpdate) => void;
  clock?: () => string;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
}): PullRequestService {
  let interval: ReturnType<typeof setInterval> | undefined;
  let reconciling: Promise<void> | undefined;

  const emitUpdate = (pullRequest: GitHubPullRequestRecord) => {
    onUpdate?.({
      pullRequest,
      associations: associationsForPullRequest(db, pullRequest.id),
    });
  };

  const confirmCandidate = async (candidate: PullRequestCandidate) => {
    const session = sessionById(candidate.sessionId);
    if (!session) throw new Error("The candidate session no longer exists.");
    let pullRequest: GitHubPullRequestRecord | undefined;
    if (candidate.repositoryFullName && candidate.pullRequestNumber) {
      pullRequest = await github.getPullRequest({
        githubHost: candidate.githubHost,
        repositoryFullName: candidate.repositoryFullName,
        number: candidate.pullRequestNumber,
      });
    } else if (candidate.repositoryFullName && candidate.headRef) {
      const matches = await github.findPullRequestsByHead({
        githubHost: candidate.githubHost,
        repositoryFullName: candidate.repositoryFullName,
        headRef: candidate.headRef,
      });
      const earliest = Date.parse(session.createdAt) - 5 * 60_000;
      pullRequest = matches
        .filter((match) => Date.parse(match.createdAt) >= earliest)
        .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0];
      if (!pullRequest) throw new Error("GitHub has not exposed a matching pull request yet.");
    } else {
      throw new Error("The pull request candidate lacks a resolvable GitHub reference.");
    }

    const observedAt = clock();
    upsertPullRequest(db, { ...pullRequest, lastSyncedAt: observedAt });
    associatePullRequest(db, {
      sessionId: candidate.sessionId,
      pullRequestId: pullRequest.id,
      attribution: candidate.attribution,
      evidenceSource: candidate.evidenceSource,
      providerInstanceId: candidate.providerInstanceId,
      providerKind: candidate.providerKind,
      toolCallId: candidate.toolCallId,
      firstDetectedAt: candidate.createdAt,
      confirmedAt: observedAt,
    });
    markPullRequestCandidateConfirmed(db, candidate.id, observedAt);
    emitUpdate({ ...pullRequest, lastSyncedAt: observedAt });
  };

  const refreshPullRequest = async (pullRequest: GitHubPullRequestRecord) => {
    const refreshed = await github.getPullRequest({
      githubHost: pullRequest.githubHost,
      repositoryFullName: pullRequest.repositoryFullName,
      number: pullRequest.number,
    });
    upsertPullRequest(db, refreshed);
    emitUpdate(refreshed);
  };

  const reconcile = async () => {
    const observedAt = clock();
    for (const candidate of pendingPullRequestCandidates(db, observedAt)) {
      try {
        await confirmCandidate(candidate);
      } catch (error) {
        retryPullRequestCandidate(
          db,
          candidate,
          error instanceof Error ? error.message : String(error),
          clock(),
        );
      }
    }
    const staleBefore = new Date(Date.parse(clock()) - 2 * 60_000).toISOString();
    for (const pullRequest of staleOpenPullRequests(db, staleBefore)) {
      try {
        await refreshPullRequest(pullRequest);
      } catch {
        // A transient status refresh failure leaves the previous confirmed state
        // intact and is retried on the next reconciliation pass.
      }
    }
  };

  const reconcileNow = () => {
    if (!reconciling) {
      reconciling = reconcile().finally(() => {
        reconciling = undefined;
      });
    }
    return reconciling;
  };

  return {
    observeRuntimeEvent(event) {
      const candidates = detectPullRequestCandidates(event, () => {
        const session = sessionById(event.sessionId);
        return session ? contextById(session.contextId) : undefined;
      });
      for (const candidate of candidates) {
        enqueuePullRequestCandidate(db, {
          sessionId: event.sessionId,
          ...candidate,
          providerInstanceId: event.providerInstanceId,
          providerKind: event.providerKind,
          toolCallId: event.type === "tool_call" ? event.toolCallId : undefined,
          observedAt: event.timestamp,
        });
      }
      if (candidates.length > 0) void reconcileNow();
    },
    listPullRequests: () => listPullRequests(db),
    listAssociations: () => listSessionPullRequestAssociations(db),
    sessionPullRequests: (sessionId) => sessionPullRequests(db, sessionId),
    async refreshSession(sessionId) {
      const current = sessionPullRequests(db, sessionId);
      await Promise.allSettled(current.pullRequests.map(refreshPullRequest));
      await reconcileNow();
      return sessionPullRequests(db, sessionId);
    },
    reconcileNow,
    start() {
      if (interval) return;
      void reconcileNow();
      interval = setIntervalFn(() => void reconcileNow(), 30_000);
      interval.unref?.();
    },
    stop() {
      if (interval) clearIntervalFn(interval);
      interval = undefined;
    },
  };
}
