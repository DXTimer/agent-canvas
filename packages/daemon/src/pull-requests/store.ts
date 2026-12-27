import type {
  GitHubPullRequestRecord,
  PullRequestAttribution,
  PullRequestEvidenceSource,
  PullRequestState,
  PullRequestStatusHistoryRecord,
  SessionPullRequestRecord,
  SessionPullRequestsResponse,
} from "@agent-canvas/shared";
import { stableId } from "../system/ids";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type PullRequestDatabase = {
  prepare(sql: string): Statement;
};

export type PullRequestCandidate = {
  id: string;
  sessionId: string;
  githubHost: string;
  repositoryFullName?: string;
  pullRequestNumber?: number;
  pullRequestUrl?: string;
  headRef?: string;
  attribution: PullRequestAttribution;
  evidenceSource: PullRequestEvidenceSource;
  providerInstanceId?: string;
  providerKind?: string;
  toolCallId?: string;
  state: "pending" | "confirmed" | "failed";
  attempts: number;
  nextAttemptAt: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
};

function optionalString(value: unknown) {
  return typeof value === "string" && value ? value : undefined;
}

function pullRequestFromRow(row: Record<string, unknown>): GitHubPullRequestRecord {
  return {
    id: String(row.id),
    githubHost: String(row.github_host),
    repositoryId: String(row.repository_id),
    repositoryNodeId: optionalString(row.repository_node_id),
    repositoryFullName: String(row.repository_full_name),
    number: Number(row.number),
    nodeId: optionalString(row.node_id),
    url: String(row.url),
    title: String(row.title),
    authorLogin: optionalString(row.author_login),
    state: String(row.state) as PullRequestState,
    isDraft: Boolean(row.is_draft),
    headRef: String(row.head_ref),
    headSha: String(row.head_sha),
    baseRef: String(row.base_ref),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    closedAt: optionalString(row.closed_at),
    mergedAt: optionalString(row.merged_at),
    lastSyncedAt: String(row.last_synced_at),
  };
}

function associationFromRow(row: Record<string, unknown>): SessionPullRequestRecord {
  return {
    sessionId: String(row.session_id),
    pullRequestId: String(row.pull_request_id),
    attribution: String(row.attribution) as PullRequestAttribution,
    evidenceSource: String(row.evidence_source) as PullRequestEvidenceSource,
    providerInstanceId: optionalString(row.provider_instance_id),
    providerKind: optionalString(row.provider_kind),
    toolCallId: optionalString(row.tool_call_id),
    firstDetectedAt: String(row.first_detected_at),
    confirmedAt: String(row.confirmed_at),
  };
}

function historyFromRow(row: Record<string, unknown>): PullRequestStatusHistoryRecord {
  return {
    id: String(row.id),
    pullRequestId: String(row.pull_request_id),
    previousState: optionalString(row.previous_state) as PullRequestState | undefined,
    state: String(row.state) as PullRequestState,
    observedAt: String(row.observed_at),
  };
}

function candidateFromRow(row: Record<string, unknown>): PullRequestCandidate {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    githubHost: String(row.github_host),
    repositoryFullName: optionalString(row.repository_full_name),
    pullRequestNumber:
      typeof row.pull_request_number === "number" ? row.pull_request_number : undefined,
    pullRequestUrl: optionalString(row.pull_request_url),
    headRef: optionalString(row.head_ref),
    attribution: String(row.attribution) as PullRequestAttribution,
    evidenceSource: String(row.evidence_source) as PullRequestEvidenceSource,
    providerInstanceId: optionalString(row.provider_instance_id),
    providerKind: optionalString(row.provider_kind),
    toolCallId: optionalString(row.tool_call_id),
    state: String(row.state) as PullRequestCandidate["state"],
    attempts: Number(row.attempts),
    nextAttemptAt: String(row.next_attempt_at),
    lastError: optionalString(row.last_error),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function listPullRequests(db: PullRequestDatabase): GitHubPullRequestRecord[] {
  return db
    .prepare("SELECT * FROM github_pull_requests ORDER BY updated_at DESC, id DESC")
    .all()
    .map((row) => pullRequestFromRow(row as Record<string, unknown>));
}

export function listSessionPullRequestAssociations(
  db: PullRequestDatabase,
): SessionPullRequestRecord[] {
  return db
    .prepare("SELECT * FROM session_pull_requests ORDER BY first_detected_at ASC")
    .all()
    .map((row) => associationFromRow(row as Record<string, unknown>));
}

export function associationsForPullRequest(
  db: PullRequestDatabase,
  pullRequestId: string,
): SessionPullRequestRecord[] {
  return db
    .prepare(
      "SELECT * FROM session_pull_requests WHERE pull_request_id = ? ORDER BY first_detected_at",
    )
    .all(pullRequestId)
    .map((row) => associationFromRow(row as Record<string, unknown>));
}

export function sessionPullRequests(
  db: PullRequestDatabase,
  sessionId: string,
): SessionPullRequestsResponse {
  const associations = db
    .prepare("SELECT * FROM session_pull_requests WHERE session_id = ? ORDER BY first_detected_at")
    .all(sessionId)
    .map((row) => associationFromRow(row as Record<string, unknown>));
  if (associations.length === 0) {
    return { sessionId, pullRequests: [], associations: [], history: [] };
  }
  const ids = associations.map((association) => association.pullRequestId);
  const placeholders = ids.map(() => "?").join(", ");
  const pullRequests = db
    .prepare(`SELECT * FROM github_pull_requests WHERE id IN (${placeholders})`)
    .all(...ids)
    .map((row) => pullRequestFromRow(row as Record<string, unknown>));
  const history = db
    .prepare(
      `SELECT * FROM github_pull_request_status_history
       WHERE pull_request_id IN (${placeholders}) ORDER BY observed_at ASC, id ASC`,
    )
    .all(...ids)
    .map((row) => historyFromRow(row as Record<string, unknown>));
  return { sessionId, pullRequests, associations, history };
}

export function upsertPullRequest(
  db: PullRequestDatabase,
  pullRequest: GitHubPullRequestRecord,
): { changed: boolean; previousState?: PullRequestState } {
  const existing = db
    .prepare("SELECT state FROM github_pull_requests WHERE id = ?")
    .get(pullRequest.id) as { state?: unknown } | undefined;
  const previousState = existing?.state as PullRequestState | undefined;
  db.prepare(
    `INSERT INTO github_pull_requests (
      id, github_host, repository_id, repository_node_id, repository_full_name, number,
      node_id, url, title, author_login, state, is_draft, head_ref, head_sha, base_ref,
      created_at, updated_at, closed_at, merged_at, last_synced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      repository_full_name = excluded.repository_full_name,
      node_id = excluded.node_id,
      url = excluded.url,
      title = excluded.title,
      author_login = excluded.author_login,
      state = excluded.state,
      is_draft = excluded.is_draft,
      head_ref = excluded.head_ref,
      head_sha = excluded.head_sha,
      base_ref = excluded.base_ref,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at,
      closed_at = excluded.closed_at,
      merged_at = excluded.merged_at,
      last_synced_at = excluded.last_synced_at`,
  ).run(
    pullRequest.id,
    pullRequest.githubHost,
    pullRequest.repositoryId,
    pullRequest.repositoryNodeId ?? null,
    pullRequest.repositoryFullName,
    pullRequest.number,
    pullRequest.nodeId ?? null,
    pullRequest.url,
    pullRequest.title,
    pullRequest.authorLogin ?? null,
    pullRequest.state,
    pullRequest.isDraft ? 1 : 0,
    pullRequest.headRef,
    pullRequest.headSha,
    pullRequest.baseRef,
    pullRequest.createdAt,
    pullRequest.updatedAt,
    pullRequest.closedAt ?? null,
    pullRequest.mergedAt ?? null,
    pullRequest.lastSyncedAt,
  );
  const changed = previousState !== pullRequest.state;
  if (changed) {
    const historyId = stableId(
      `${pullRequest.id}:${previousState ?? "none"}:${pullRequest.state}:${pullRequest.lastSyncedAt}`,
    );
    db.prepare(
      `INSERT OR IGNORE INTO github_pull_request_status_history
       (id, pull_request_id, previous_state, state, observed_at) VALUES (?, ?, ?, ?, ?)`,
    ).run(
      historyId,
      pullRequest.id,
      previousState ?? null,
      pullRequest.state,
      pullRequest.lastSyncedAt,
    );
  }
  return { changed, previousState };
}

export function associatePullRequest(
  db: PullRequestDatabase,
  association: SessionPullRequestRecord,
) {
  db.prepare(
    `INSERT INTO session_pull_requests (
      session_id, pull_request_id, attribution, evidence_source, provider_instance_id,
      provider_kind, tool_call_id, first_detected_at, confirmed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, pull_request_id) DO UPDATE SET
      attribution = CASE
        WHEN session_pull_requests.attribution = 'confirmed' THEN 'confirmed'
        ELSE excluded.attribution
      END,
      evidence_source = CASE
        WHEN session_pull_requests.attribution = 'confirmed' THEN session_pull_requests.evidence_source
        ELSE excluded.evidence_source
      END,
      provider_instance_id = COALESCE(session_pull_requests.provider_instance_id, excluded.provider_instance_id),
      provider_kind = COALESCE(session_pull_requests.provider_kind, excluded.provider_kind),
      tool_call_id = COALESCE(session_pull_requests.tool_call_id, excluded.tool_call_id),
      confirmed_at = excluded.confirmed_at`,
  ).run(
    association.sessionId,
    association.pullRequestId,
    association.attribution,
    association.evidenceSource,
    association.providerInstanceId ?? null,
    association.providerKind ?? null,
    association.toolCallId ?? null,
    association.firstDetectedAt,
    association.confirmedAt,
  );
}

export function enqueuePullRequestCandidate(
  db: PullRequestDatabase,
  input: Omit<
    PullRequestCandidate,
    "id" | "state" | "attempts" | "nextAttemptAt" | "createdAt" | "updatedAt"
  > & {
    observedAt: string;
  },
) {
  const identity =
    input.pullRequestUrl ??
    `${input.githubHost}:${input.repositoryFullName ?? "unknown"}:${input.headRef ?? "unknown"}`;
  const id = stableId(
    `github-pr-candidate:${input.sessionId}:${input.toolCallId ?? input.observedAt}:${identity}`,
  );
  db.prepare(
    `INSERT OR IGNORE INTO github_pull_request_candidates (
      id, session_id, github_host, repository_full_name, pull_request_number,
      pull_request_url, head_ref, attribution, evidence_source, provider_instance_id,
      provider_kind, tool_call_id, state, attempts, next_attempt_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
  ).run(
    id,
    input.sessionId,
    input.githubHost,
    input.repositoryFullName ?? null,
    input.pullRequestNumber ?? null,
    input.pullRequestUrl ?? null,
    input.headRef ?? null,
    input.attribution,
    input.evidenceSource,
    input.providerInstanceId ?? null,
    input.providerKind ?? null,
    input.toolCallId ?? null,
    input.observedAt,
    input.observedAt,
    input.observedAt,
  );
  return id;
}

export function pendingPullRequestCandidates(
  db: PullRequestDatabase,
  observedAt: string,
  limit = 20,
): PullRequestCandidate[] {
  return db
    .prepare(
      `SELECT * FROM github_pull_request_candidates
       WHERE state = 'pending' AND next_attempt_at <= ?
       ORDER BY next_attempt_at ASC, created_at ASC LIMIT ?`,
    )
    .all(observedAt, limit)
    .map((row) => candidateFromRow(row as Record<string, unknown>));
}

export function markPullRequestCandidateConfirmed(
  db: PullRequestDatabase,
  id: string,
  observedAt: string,
) {
  db.prepare(
    `UPDATE github_pull_request_candidates
     SET state = 'confirmed', updated_at = ?, last_error = NULL WHERE id = ?`,
  ).run(observedAt, id);
}

export function retryPullRequestCandidate(
  db: PullRequestDatabase,
  candidate: PullRequestCandidate,
  error: string,
  observedAt: string,
) {
  const attempts = candidate.attempts + 1;
  const failed = attempts >= 8;
  const delayMs = Math.min(15 * 60_000, 2 ** Math.min(attempts, 8) * 5_000);
  const nextAttemptAt = new Date(Date.parse(observedAt) + delayMs).toISOString();
  db.prepare(
    `UPDATE github_pull_request_candidates
     SET state = ?, attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    failed ? "failed" : "pending",
    attempts,
    nextAttemptAt,
    error.slice(0, 1000),
    observedAt,
    candidate.id,
  );
}

export function staleOpenPullRequests(
  db: PullRequestDatabase,
  syncedBefore: string,
  limit = 50,
): GitHubPullRequestRecord[] {
  return db
    .prepare(
      `SELECT * FROM github_pull_requests
       WHERE state IN ('draft', 'open') AND last_synced_at <= ?
       ORDER BY last_synced_at ASC LIMIT ?`,
    )
    .all(syncedBefore, limit)
    .map((row) => pullRequestFromRow(row as Record<string, unknown>));
}
