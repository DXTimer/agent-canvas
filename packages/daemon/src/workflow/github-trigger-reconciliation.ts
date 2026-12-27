import { canonicalWorkflowJson } from "@agent-canvas/shared";
import type {
  GitHubWorkflowTriggerAdapter,
  GitHubWorkflowTriggerReconcileCursor,
} from "./github-trigger-adapter";

export type GitHubTriggerReconciliationOutcome =
  | "never"
  | "complete"
  | "incomplete"
  | "unavailable";

export type GitHubTriggerReconciliationRecord = {
  integrationId: string;
  status: "scheduled" | "leased";
  cursor?: GitHubWorkflowTriggerReconcileCursor;
  resultComplete?: boolean;
  lastOutcome: GitHubTriggerReconciliationOutcome;
  nextRunAt: string;
  leaseOwner?: string;
  leaseExpiresAt?: string;
  claimGeneration: number;
  consecutiveFailures: number;
  lastError?: string;
  lastStartedAt?: string;
  lastSucceededAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type GitHubTriggerReconciliationClaim = GitHubTriggerReconciliationRecord & {
  status: "leased";
  leaseOwner: string;
  leaseExpiresAt: string;
};

export class GitHubTriggerReconciliationStoreError extends Error {
  constructor(
    readonly code: "job_unknown" | "lease_lost" | "state_invalid",
    message: string,
  ) {
    super(message);
    this.name = "GitHubTriggerReconciliationStoreError";
  }
}

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

type ReconciliationDatabase = {
  exec(sql: string): void;
  prepare(sql: string): Statement;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalTimestamp(value: string, name: string): string {
  const millis = Date.parse(value);
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== value) {
    throw new GitHubTriggerReconciliationStoreError(
      "state_invalid",
      `${name} must be a canonical ISO timestamp.`,
    );
  }
  return value;
}

function boundedIntegrationId(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(value)) {
    throw new GitHubTriggerReconciliationStoreError(
      "state_invalid",
      "GitHub reconciliation integrationId is invalid.",
    );
  }
  return value;
}

function parseCursor(value: unknown): GitHubWorkflowTriggerReconcileCursor {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 4 ||
    !Number.isInteger(value.pullRequestPage) ||
    Number(value.pullRequestPage) < 1 ||
    !Number.isInteger(value.pullRequestIndex) ||
    Number(value.pullRequestIndex) < 0 ||
    !Number.isInteger(value.lifecyclePage) ||
    Number(value.lifecyclePage) < 1 ||
    (value.phase !== "pull_request" && value.phase !== "lifecycle")
  ) {
    throw new GitHubTriggerReconciliationStoreError(
      "state_invalid",
      "GitHub reconciliation cursor is malformed.",
    );
  }
  return {
    pullRequestPage: Number(value.pullRequestPage),
    pullRequestIndex: Number(value.pullRequestIndex),
    lifecyclePage: Number(value.lifecyclePage),
    phase: value.phase,
  };
}

function cursorFromJson(value: unknown): GitHubWorkflowTriggerReconcileCursor | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new GitHubTriggerReconciliationStoreError(
      "state_invalid",
      "Stored GitHub reconciliation cursor is malformed.",
    );
  }
  try {
    const cursor = parseCursor(JSON.parse(value));
    if (canonicalWorkflowJson(cursor) !== value) {
      throw new GitHubTriggerReconciliationStoreError(
        "state_invalid",
        "Stored GitHub reconciliation cursor is not canonical.",
      );
    }
    return cursor;
  } catch (error) {
    if (error instanceof GitHubTriggerReconciliationStoreError) throw error;
    throw new GitHubTriggerReconciliationStoreError(
      "state_invalid",
      "Stored GitHub reconciliation cursor is malformed.",
    );
  }
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function recordFromRow(row: Record<string, unknown>): GitHubTriggerReconciliationRecord {
  const status = row.status;
  const lastOutcome = row.last_outcome;
  if (
    (status !== "scheduled" && status !== "leased") ||
    !["never", "complete", "incomplete", "unavailable"].includes(String(lastOutcome))
  ) {
    throw new GitHubTriggerReconciliationStoreError(
      "state_invalid",
      "Stored GitHub reconciliation state is invalid.",
    );
  }
  const cursor = cursorFromJson(row.cursor_json);
  const resultComplete =
    row.result_complete === null || row.result_complete === undefined
      ? undefined
      : Number(row.result_complete) === 1;
  if (
    (resultComplete === undefined && cursor !== undefined) ||
    (resultComplete === true && cursor !== undefined) ||
    (resultComplete === false && cursor === undefined)
  ) {
    throw new GitHubTriggerReconciliationStoreError(
      "state_invalid",
      "Stored GitHub reconciliation result and cursor disagree.",
    );
  }
  const record: GitHubTriggerReconciliationRecord = {
    integrationId: boundedIntegrationId(String(row.integration_id)),
    status,
    ...(cursor ? { cursor } : {}),
    ...(resultComplete === undefined ? {} : { resultComplete }),
    lastOutcome: lastOutcome as GitHubTriggerReconciliationOutcome,
    nextRunAt: canonicalTimestamp(String(row.next_run_at), "nextRunAt"),
    claimGeneration: Number(row.claim_generation),
    consecutiveFailures: Number(row.consecutive_failures),
    ...(optionalText(row.lease_owner) ? { leaseOwner: String(row.lease_owner) } : {}),
    ...(optionalText(row.lease_expires_at)
      ? {
          leaseExpiresAt: canonicalTimestamp(String(row.lease_expires_at), "leaseExpiresAt"),
        }
      : {}),
    ...(optionalText(row.last_error) ? { lastError: String(row.last_error) } : {}),
    ...(optionalText(row.last_started_at)
      ? { lastStartedAt: canonicalTimestamp(String(row.last_started_at), "lastStartedAt") }
      : {}),
    ...(optionalText(row.last_succeeded_at)
      ? {
          lastSucceededAt: canonicalTimestamp(String(row.last_succeeded_at), "lastSucceededAt"),
        }
      : {}),
    createdAt: canonicalTimestamp(String(row.created_at), "createdAt"),
    updatedAt: canonicalTimestamp(String(row.updated_at), "updatedAt"),
  };
  if (
    !Number.isInteger(record.claimGeneration) ||
    record.claimGeneration < 0 ||
    !Number.isInteger(record.consecutiveFailures) ||
    record.consecutiveFailures < 0 ||
    (record.status === "leased" && (!record.leaseOwner || !record.leaseExpiresAt)) ||
    (record.status === "scheduled" && (record.leaseOwner || record.leaseExpiresAt))
  ) {
    throw new GitHubTriggerReconciliationStoreError(
      "state_invalid",
      "Stored GitHub reconciliation lease is invalid.",
    );
  }
  return record;
}

function boundedDuration(value: number, name: string, minimum: number, maximum: number) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new GitHubTriggerReconciliationStoreError(
      "state_invalid",
      `${name} must be an integer from ${minimum} to ${maximum}.`,
    );
  }
  return value;
}

export function createGitHubTriggerReconciliationStore({
  db,
  now = () => new Date().toISOString(),
}: {
  db: ReconciliationDatabase;
  now?: () => string;
}) {
  const timestamp = () => canonicalTimestamp(now(), "now");
  const transact = <T>(operation: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw error;
    }
  };

  const get = (integrationId: string): GitHubTriggerReconciliationRecord | undefined => {
    const row = db
      .prepare("SELECT * FROM workflow_github_trigger_reconciliation WHERE integration_id = ?")
      .get(boundedIntegrationId(integrationId)) as Record<string, unknown> | undefined;
    return row ? recordFromRow(row) : undefined;
  };

  const requireLease = (
    integrationId: string,
    owner: string,
    claimGeneration: number,
    at: string,
  ): GitHubTriggerReconciliationClaim => {
    const record = get(integrationId);
    if (
      !record ||
      record.status !== "leased" ||
      record.leaseOwner !== owner ||
      record.claimGeneration !== claimGeneration ||
      !record.leaseExpiresAt ||
      record.leaseExpiresAt <= at
    ) {
      throw new GitHubTriggerReconciliationStoreError(
        record ? "lease_lost" : "job_unknown",
        `GitHub reconciliation ${integrationId} is not leased by ${owner}.`,
      );
    }
    return record as GitHubTriggerReconciliationClaim;
  };

  const registerIntegration = (
    integrationId: string,
    options?: { firstRunAt?: string },
  ): GitHubTriggerReconciliationRecord =>
    transact(() => {
      const at = timestamp();
      const firstRunAt = canonicalTimestamp(options?.firstRunAt ?? at, "firstRunAt");
      db.prepare(
        `INSERT OR IGNORE INTO workflow_github_trigger_reconciliation (
           integration_id, status, cursor_json, result_complete, last_outcome,
           next_run_at, claim_generation, consecutive_failures, created_at, updated_at
         ) VALUES (?, 'scheduled', NULL, NULL, 'never', ?, 0, 0, ?, ?)`,
      ).run(boundedIntegrationId(integrationId), firstRunAt, at, at);
      return get(integrationId)!;
    });

  const claimDue = (input: {
    owner: string;
    leaseMs?: number;
  }): GitHubTriggerReconciliationClaim | undefined =>
    transact(() => {
      const at = timestamp();
      boundedIntegrationId(input.owner);
      const leaseMs = boundedDuration(input.leaseMs ?? 5 * 60_000, "leaseMs", 1_000, 30 * 60_000);
      db.prepare(
        `UPDATE workflow_github_trigger_reconciliation
         SET status = 'scheduled', lease_owner = NULL, lease_expires_at = NULL,
             updated_at = ?
         WHERE status = 'leased' AND lease_expires_at <= ?`,
      ).run(at, at);
      const row = db
        .prepare(
          `SELECT integration_id FROM workflow_github_trigger_reconciliation
           WHERE status = 'scheduled' AND next_run_at <= ?
           ORDER BY next_run_at, integration_id LIMIT 1`,
        )
        .get(at) as Record<string, unknown> | undefined;
      if (!row) return undefined;
      const integrationId = String(row.integration_id);
      const expiresAt = new Date(Date.parse(at) + leaseMs).toISOString();
      db.prepare(
        `UPDATE workflow_github_trigger_reconciliation
         SET status = 'leased', lease_owner = ?, lease_expires_at = ?,
             claim_generation = claim_generation + 1, last_started_at = ?, updated_at = ?
         WHERE integration_id = ? AND status = 'scheduled'`,
      ).run(input.owner, expiresAt, at, at, integrationId);
      return get(integrationId) as GitHubTriggerReconciliationClaim;
    });

  const recordSuccess = (input: {
    integrationId: string;
    owner: string;
    claimGeneration: number;
    result:
      | { complete: true; nextCursor?: undefined }
      | { complete: false; nextCursor: GitHubWorkflowTriggerReconcileCursor };
    completeIntervalMs: number;
    continuationDelayMs?: number;
  }): GitHubTriggerReconciliationRecord =>
    transact(() => {
      const at = timestamp();
      const claim = requireLease(input.integrationId, input.owner, input.claimGeneration, at);
      const completeIntervalMs = boundedDuration(
        input.completeIntervalMs,
        "completeIntervalMs",
        1_000,
        7 * 24 * 60 * 60_000,
      );
      const continuationDelayMs = boundedDuration(
        input.continuationDelayMs ?? 0,
        "continuationDelayMs",
        0,
        60 * 60_000,
      );
      const cursor = input.result.complete ? undefined : parseCursor(input.result.nextCursor);
      if (
        cursor &&
        claim.cursor &&
        canonicalWorkflowJson(cursor) === canonicalWorkflowJson(claim.cursor)
      ) {
        throw new GitHubTriggerReconciliationStoreError(
          "state_invalid",
          "Incomplete GitHub reconciliation did not advance its cursor.",
        );
      }
      const nextRunAt = new Date(
        Date.parse(at) + (input.result.complete ? completeIntervalMs : continuationDelayMs),
      ).toISOString();
      db.prepare(
        `UPDATE workflow_github_trigger_reconciliation
         SET status = 'scheduled', cursor_json = ?, result_complete = ?, last_outcome = ?,
             next_run_at = ?, lease_owner = NULL, lease_expires_at = NULL,
             consecutive_failures = 0, last_error = NULL, last_succeeded_at = ?, updated_at = ?
         WHERE integration_id = ?`,
      ).run(
        cursor ? canonicalWorkflowJson(cursor) : null,
        input.result.complete ? 1 : 0,
        input.result.complete ? "complete" : "incomplete",
        nextRunAt,
        at,
        at,
        input.integrationId,
      );
      return get(input.integrationId)!;
    });

  const renewLease = (input: {
    integrationId: string;
    owner: string;
    claimGeneration: number;
    leaseMs: number;
  }): GitHubTriggerReconciliationClaim =>
    transact(() => {
      const at = timestamp();
      requireLease(input.integrationId, input.owner, input.claimGeneration, at);
      const leaseMs = boundedDuration(input.leaseMs, "leaseMs", 1_000, 30 * 60_000);
      const leaseExpiresAt = new Date(Date.parse(at) + leaseMs).toISOString();
      db.prepare(
        `UPDATE workflow_github_trigger_reconciliation
         SET lease_expires_at = ?, updated_at = ?
         WHERE integration_id = ? AND status = 'leased'
           AND lease_owner = ? AND claim_generation = ?`,
      ).run(leaseExpiresAt, at, input.integrationId, input.owner, input.claimGeneration);
      return get(input.integrationId) as GitHubTriggerReconciliationClaim;
    });

  const recordFailure = (input: {
    integrationId: string;
    owner: string;
    claimGeneration: number;
    error: string;
    baseBackoffMs: number;
    maxBackoffMs: number;
  }): GitHubTriggerReconciliationRecord =>
    transact(() => {
      const at = timestamp();
      const record = requireLease(input.integrationId, input.owner, input.claimGeneration, at);
      const baseBackoffMs = boundedDuration(
        input.baseBackoffMs,
        "baseBackoffMs",
        1_000,
        60 * 60_000,
      );
      const maxBackoffMs = boundedDuration(
        input.maxBackoffMs,
        "maxBackoffMs",
        baseBackoffMs,
        7 * 24 * 60 * 60_000,
      );
      const consecutiveFailures = record.consecutiveFailures + 1;
      const backoffMs = Math.min(
        baseBackoffMs * 2 ** Math.min(20, consecutiveFailures - 1),
        maxBackoffMs,
      );
      const nextRunAt = new Date(Date.parse(at) + backoffMs).toISOString();
      db.prepare(
        `UPDATE workflow_github_trigger_reconciliation
         SET status = 'scheduled', last_outcome = 'unavailable', next_run_at = ?,
             lease_owner = NULL, lease_expires_at = NULL,
             consecutive_failures = ?, last_error = ?, updated_at = ?
         WHERE integration_id = ?`,
      ).run(nextRunAt, consecutiveFailures, input.error.slice(0, 4_000), at, input.integrationId);
      return get(input.integrationId)!;
    });

  const nextWakeAt = (): string | undefined => {
    const row = db
      .prepare(
        `SELECT MIN(CASE WHEN status = 'leased' THEN lease_expires_at ELSE next_run_at END) AS wake_at
         FROM workflow_github_trigger_reconciliation`,
      )
      .get() as Record<string, unknown> | undefined;
    const value = row?.wake_at;
    return typeof value === "string" ? canonicalTimestamp(value, "nextWakeAt") : undefined;
  };

  return {
    registerIntegration,
    claimDue,
    renewLease,
    recordSuccess,
    recordFailure,
    get,
    nextWakeAt,
  };
}

export type GitHubTriggerReconciliationStore = ReturnType<
  typeof createGitHubTriggerReconciliationStore
>;

export type GitHubWorkflowTriggerReconcilePort = Pick<GitHubWorkflowTriggerAdapter, "reconcile">;

export function createGitHubTriggerReconciliationWorker({
  store,
  adapter,
  owner,
  maxProviderPages = 25,
  leaseMs = 5 * 60_000,
  completeIntervalMs = 5 * 60_000,
  continuationDelayMs = 0,
  baseBackoffMs = 1_000,
  maxBackoffMs = 5 * 60_000,
  now = () => new Date().toISOString(),
  onBackgroundError,
}: {
  store: GitHubTriggerReconciliationStore;
  adapter: GitHubWorkflowTriggerReconcilePort;
  owner: string;
  maxProviderPages?: number;
  leaseMs?: number;
  completeIntervalMs?: number;
  continuationDelayMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => string;
  onBackgroundError?: (error: unknown) => void;
}) {
  boundedIntegrationId(owner);
  boundedDuration(maxProviderPages, "maxProviderPages", 2, 100);
  boundedDuration(leaseMs, "leaseMs", 1_000, 30 * 60_000);
  boundedDuration(completeIntervalMs, "completeIntervalMs", 1_000, 7 * 24 * 60 * 60_000);
  boundedDuration(continuationDelayMs, "continuationDelayMs", 0, 60 * 60_000);
  boundedDuration(baseBackoffMs, "baseBackoffMs", 1_000, 60 * 60_000);
  boundedDuration(maxBackoffMs, "maxBackoffMs", baseBackoffMs, 7 * 24 * 60 * 60_000);

  let started = false;
  let acceptingWork = true;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<GitHubTriggerReconciliationRecord | undefined> | undefined;

  const armWakeup = () => {
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = undefined;
    if (!started || active) return;
    const next = store.nextWakeAt();
    if (!next) return;
    const at = canonicalTimestamp(now(), "now");
    const delay = Math.max(0, Math.min(2_147_000_000, Date.parse(next) - Date.parse(at)));
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined;
      void processDue().catch((error) => onBackgroundError?.(error));
    }, delay);
    if (delay > 0) wakeTimer.unref?.();
  };

  const performDue = async (): Promise<GitHubTriggerReconciliationRecord | undefined> => {
    const claim = store.claimDue({ owner, leaseMs });
    if (!claim) return undefined;
    const leaseRenewal = setInterval(
      () => {
        try {
          store.renewLease({
            integrationId: claim.integrationId,
            owner,
            claimGeneration: claim.claimGeneration,
            leaseMs,
          });
        } catch (error) {
          clearInterval(leaseRenewal);
          onBackgroundError?.(error);
        }
      },
      Math.max(250, Math.floor(leaseMs / 3)),
    );
    leaseRenewal.unref?.();
    try {
      // Adapter resolution re-reads the active binding on every call. Neither
      // this worker nor its durable cursor caches authorization or credentials.
      const result = await adapter.reconcile({
        integrationId: claim.integrationId,
        ...(claim.cursor ? { cursor: claim.cursor } : {}),
        maxProviderPages,
      });
      if (result.complete && result.nextCursor) {
        throw new Error("A complete GitHub reconciliation returned a cursor.");
      }
      if (!result.complete && !result.nextCursor) {
        throw new Error("An incomplete GitHub reconciliation omitted its cursor.");
      }
      return store.recordSuccess({
        integrationId: claim.integrationId,
        owner,
        claimGeneration: claim.claimGeneration,
        result: result.complete
          ? { complete: true }
          : { complete: false, nextCursor: result.nextCursor! },
        completeIntervalMs,
        continuationDelayMs,
      });
    } catch (error) {
      onBackgroundError?.(error);
      try {
        return store.recordFailure({
          integrationId: claim.integrationId,
          owner,
          claimGeneration: claim.claimGeneration,
          error: error instanceof Error ? error.message : String(error),
          baseBackoffMs,
          maxBackoffMs,
        });
      } catch (failureError) {
        if (
          failureError instanceof GitHubTriggerReconciliationStoreError &&
          failureError.code === "lease_lost"
        ) {
          return store.get(claim.integrationId);
        }
        throw failureError;
      }
    } finally {
      clearInterval(leaseRenewal);
    }
  };

  function processDue(): Promise<GitHubTriggerReconciliationRecord | undefined> {
    if (active) return active;
    if (!acceptingWork) return Promise.resolve(undefined);
    active = performDue().finally(() => {
      active = undefined;
      armWakeup();
    });
    return active;
  }

  const registerIntegration = (
    integrationId: string,
    options?: { firstRunAt?: string },
  ): GitHubTriggerReconciliationRecord => {
    const record = store.registerIntegration(integrationId, options);
    armWakeup();
    return record;
  };

  const start = () => {
    acceptingWork = true;
    started = true;
    armWakeup();
  };

  const stop = async () => {
    acceptingWork = false;
    started = false;
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = undefined;
    await active;
  };

  return {
    registerIntegration,
    processDue,
    start,
    stop,
  };
}

export type GitHubTriggerReconciliationWorker = ReturnType<
  typeof createGitHubTriggerReconciliationWorker
>;
