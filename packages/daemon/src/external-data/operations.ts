import { randomUUID } from "node:crypto";
import type {
  ApproveProviderWriteGrantRequest,
  IngestionJobRecord,
  ProviderWriteGrantRequestRecord,
  ProviderWriteGrantRecord,
  RequestProviderWriteGrantRequest,
} from "@agent-canvas/shared";
import type { ExternalDataDatabase } from "./database";
import type { ExternalDataAuditRecorder } from "./audit";

type InternalProviderWriteGrantRequest = RequestProviderWriteGrantRequest & {
  approvedBy: string;
};

export type ProviderWriteGrantRequestProvenance = {
  sessionId: string;
  contextCapabilityGrantId: string;
  setupPlanId: string;
  requestKeyDigest?: string;
};

export function createExternalDataOperations({
  db,
  now,
  assertLocalWritable,
  recordAudit,
  hostId,
}: {
  db: ExternalDataDatabase;
  now: () => string;
  assertLocalWritable: (action: string) => void;
  recordAudit?: ExternalDataAuditRecorder;
  hostId?: string;
}) {
  const controllers = new Map<string, AbortController>();
  const retries = new Map<string, () => Promise<unknown>>();
  let writeGrantApprovalVerifier:
    | ((
        origin: string,
        requestId: string,
        input: ApproveProviderWriteGrantRequest,
      ) => Promise<{ credentialId: string; action: "issue_write_grant" }>)
    | undefined;

  const getJob = (id: string) => {
    const row = db.prepare("SELECT * FROM ingestion_jobs WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? jobFromRow(row) : undefined;
  };
  const listJobs = (connectionId?: string): IngestionJobRecord[] =>
    (connectionId
      ? db
          .prepare("SELECT * FROM ingestion_jobs WHERE connection_id = ? ORDER BY created_at DESC")
          .all(connectionId)
      : db.prepare("SELECT * FROM ingestion_jobs ORDER BY created_at DESC").all()
    ).map((row) => jobFromRow(row as Record<string, unknown>));

  const execute = async <T>({
    connectionId,
    kind,
    work,
    retry,
  }: {
    connectionId: string;
    kind: string;
    work: (signal: AbortSignal, jobId: string) => Promise<T>;
    retry?: () => Promise<unknown>;
  }) => {
    if (!db.prepare("SELECT 1 FROM data_connections WHERE id = ?").get(connectionId)) {
      throw new Error(`Unknown data connection: ${connectionId}`);
    }
    const id = randomUUID();
    const timestamp = now();
    db.prepare(
      "INSERT INTO ingestion_jobs (id, connection_id, kind, state, cursor_json, progress_json, attempt, error, started_at, finished_at, created_at, updated_at) VALUES (?, ?, ?, 'queued', NULL, '{}', 1, NULL, NULL, NULL, ?, ?)",
    ).run(id, connectionId, boundedLabel(kind, "job kind"), timestamp, timestamp);
    if (retry) retries.set(id, retry);
    const controller = new AbortController();
    controllers.set(id, controller);
    db.prepare(
      "UPDATE ingestion_jobs SET state = 'running', started_at = ?, updated_at = ? WHERE id = ?",
    ).run(timestamp, timestamp, id);
    try {
      const result = await work(controller.signal, id);
      const finishedAt = now();
      const state = controller.signal.aborted ? "cancelled" : "succeeded";
      db.prepare(
        "UPDATE ingestion_jobs SET state = ?, progress_json = ?, finished_at = ?, updated_at = ? WHERE id = ?",
      ).run(
        state,
        JSON.stringify({ completed: state === "succeeded" }),
        finishedAt,
        finishedAt,
        id,
      );
      if (state === "cancelled") throw new Error("Ingestion job was cancelled.");
      recordAudit?.({
        action: "ingestion.run",
        connectionId,
        outcome: "succeeded",
        detail: { jobId: id, kind, attempt: 1 },
      });
      return { job: getJob(id)!, result };
    } catch (error) {
      const finishedAt = now();
      const cancelled = controller.signal.aborted;
      db.prepare(
        "UPDATE ingestion_jobs SET state = ?, error = ?, finished_at = ?, updated_at = ? WHERE id = ?",
      ).run(
        cancelled ? "cancelled" : "failed",
        cancelled ? null : safeError(error),
        finishedAt,
        finishedAt,
        id,
      );
      recordAudit?.({
        action: "ingestion.run",
        connectionId,
        outcome: cancelled ? "cancelled" : "failed",
        detail: { jobId: id, kind, error: cancelled ? undefined : safeError(error) },
      });
      throw error;
    } finally {
      controllers.delete(id);
    }
  };

  const cancelJob = (id: string) => {
    assertLocalWritable("Cancel ingestion job");
    const job = getJob(id);
    if (!job) throw new Error(`Unknown ingestion job: ${id}`);
    if (job.state !== "queued" && job.state !== "running") return job;
    controllers.get(id)?.abort();
    const timestamp = now();
    db.prepare(
      "UPDATE ingestion_jobs SET state = 'cancelled', finished_at = ?, updated_at = ? WHERE id = ?",
    ).run(timestamp, timestamp, id);
    recordAudit?.({
      action: "ingestion.cancel",
      actorKind: "user",
      connectionId: job.connectionId,
      outcome: "cancelled",
      detail: { jobId: id, kind: job.kind },
    });
    return getJob(id)!;
  };

  const retryJob = async (id: string) => {
    assertLocalWritable("Retry ingestion job");
    const job = getJob(id);
    if (!job) throw new Error(`Unknown ingestion job: ${id}`);
    if (job.state !== "failed" && job.state !== "cancelled")
      throw new Error("Only failed or cancelled jobs can be retried.");
    const retry = retries.get(id);
    if (!retry)
      throw new Error(
        "This job cannot be retried after process restart; submit the capture again.",
      );
    return retry();
  };

  const listWriteGrants = (): ProviderWriteGrantRecord[] =>
    db
      .prepare("SELECT * FROM provider_write_grants ORDER BY created_at DESC")
      .all()
      .map((row) => grantFromRow(row as Record<string, unknown>));

  const refreshExpiredWriteGrantRequests = () => {
    const timestamp = now();
    db.prepare(
      `UPDATE provider_write_grant_requests
       SET state = 'expired', updated_at = ?
       WHERE state = 'awaiting_user' AND expires_at <= ?`,
    ).run(timestamp, timestamp);
  };

  const listWriteGrantRequests = (): ProviderWriteGrantRequestRecord[] => {
    refreshExpiredWriteGrantRequests();
    return db
      .prepare("SELECT * FROM provider_write_grant_requests ORDER BY created_at DESC, id DESC")
      .all()
      .map((row) => writeGrantRequestFromRow(row as Record<string, unknown>));
  };

  const getWriteGrantRequest = (id: string) => {
    refreshExpiredWriteGrantRequests();
    const row = db.prepare("SELECT * FROM provider_write_grant_requests WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? writeGrantRequestFromRow(row) : undefined;
  };

  const requestWriteGrant = (
    request: RequestProviderWriteGrantRequest,
    provenance?: ProviderWriteGrantRequestProvenance,
  ) => {
    assertLocalWritable("Request provider write capability");
    const connection = db
      .prepare("SELECT connector_host_id FROM data_connections WHERE id = ?")
      .get(request.connectionId) as { connector_host_id?: unknown } | undefined;
    if (!connection) throw new Error(`Unknown data connection: ${request.connectionId}`);
    if (hostId && String(connection.connector_host_id) !== hostId) {
      throw new Error("Provider write authority must be requested on the connector host.");
    }
    const capability = boundedLabel(request.capability, "capability");
    const resourceScope = boundedLabel(request.resourceScope, "resource scope");
    const requestKeyDigest = provenance?.requestKeyDigest;
    if (requestKeyDigest && !/^[a-f0-9]{64}$/.test(requestKeyDigest)) {
      throw new Error("Provider write request idempotency digest is invalid.");
    }
    const timestamp = now();
    const expiresAt = validatedGrantExpiry(request.expiresAt, timestamp);
    refreshExpiredWriteGrantRequests();
    if (requestKeyDigest && provenance) {
      const keyed = db
        .prepare(
          `SELECT * FROM provider_write_grant_requests
           WHERE requested_by_session_id = ? AND request_key_digest = ?
           LIMIT 1`,
        )
        .get(provenance.sessionId, requestKeyDigest) as Record<string, unknown> | undefined;
      if (keyed) {
        const existingRequest = writeGrantRequestFromRow(keyed);
        if (
          existingRequest.connectionId !== request.connectionId ||
          existingRequest.capability !== capability ||
          existingRequest.resourceScope !== resourceScope ||
          existingRequest.contextCapabilityGrantId !== provenance.contextCapabilityGrantId ||
          existingRequest.setupPlanId !== provenance.setupPlanId
        ) {
          throw new Error(
            "Provider write request idempotency key was already used for a different request.",
          );
        }
        return existingRequest;
      }
    }
    const existing = db
      .prepare(
        `SELECT * FROM provider_write_grant_requests
         WHERE connection_id = ? AND capability = ? AND resource_scope = ?
           AND expires_at = ? AND requested_by_session_id IS ?
           AND context_capability_grant_id IS ? AND setup_plan_id IS ?
           AND request_key_digest IS ?
           AND state = 'awaiting_user'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(
        request.connectionId,
        capability,
        resourceScope,
        expiresAt,
        provenance?.sessionId ?? null,
        provenance?.contextCapabilityGrantId ?? null,
        provenance?.setupPlanId ?? null,
        requestKeyDigest ?? null,
      ) as Record<string, unknown> | undefined;
    if (existing) return writeGrantRequestFromRow(existing);
    const id = randomUUID();
    db.prepare(
      `INSERT INTO provider_write_grant_requests (
         id, connection_id, capability, resource_scope, state, expires_at,
         approved_by, fulfilled_grant_id, requested_by_session_id,
         context_capability_grant_id, setup_plan_id, request_key_digest,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'awaiting_user', ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      request.connectionId,
      capability,
      resourceScope,
      expiresAt,
      provenance?.sessionId ?? null,
      provenance?.contextCapabilityGrantId ?? null,
      provenance?.setupPlanId ?? null,
      requestKeyDigest ?? null,
      timestamp,
      timestamp,
    );
    recordAudit?.({
      action: "provider-write-grant.request",
      actorKind: provenance ? "session" : "daemon",
      actorId: provenance?.sessionId,
      connectionId: request.connectionId,
      outcome: "succeeded",
      policyDecision: "awaiting exact human-control approval",
      detail: {
        requestId: id,
        capability,
        resourceScope,
        expiresAt,
        contextCapabilityGrantId: provenance?.contextCapabilityGrantId,
        setupPlanId: provenance?.setupPlanId,
      },
    });
    return getWriteGrantRequest(id)!;
  };

  const reviewWriteGrantRequest = (id: string) => {
    const request = getWriteGrantRequest(id);
    if (!request || request.state !== "awaiting_user") {
      throw new Error("Provider write grant request is not awaiting a human.");
    }
    const connection = db
      .prepare("SELECT label, connector_host_id FROM data_connections WHERE id = ?")
      .get(request.connectionId) as { label: string; connector_host_id: string } | undefined;
    if (!connection || (hostId && connection.connector_host_id !== hostId)) {
      throw new Error("Provider write grant connection is unavailable on this host.");
    }
    return {
      request,
      connectionLabel: String(connection.label),
      targetHostId: String(connection.connector_host_id),
    };
  };

  const createWriteGrant = (request: InternalProviderWriteGrantRequest) => {
    assertLocalWritable("Grant provider write capability");
    if (!db.prepare("SELECT 1 FROM data_connections WHERE id = ?").get(request.connectionId))
      throw new Error(`Unknown data connection: ${request.connectionId}`);
    const capability = boundedLabel(request.capability, "capability");
    const resourceScope = boundedLabel(request.resourceScope, "resource scope");
    const approvedBy = boundedLabel(request.approvedBy, "approver");
    const timestamp = now();
    const expiresAt = validatedGrantExpiry(request.expiresAt, timestamp);
    const id = randomUUID();
    db.prepare(
      "INSERT INTO provider_write_grants (id, connection_id, capability, resource_scope, approved_by, state, expires_at, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, NULL)",
    ).run(id, request.connectionId, capability, resourceScope, approvedBy, expiresAt, timestamp);
    recordAudit?.({
      action: "provider-write-grant.create",
      actorKind: "user",
      actorId: approvedBy,
      connectionId: request.connectionId,
      outcome: "succeeded",
      policyDecision: "temporary exact-scope grant created",
      detail: { capability, resourceScope, expiresAt },
    });
    return getWriteGrant(id)!;
  };

  const fulfillWriteGrantRequest = (id: string, humanCredentialId: string) => {
    assertLocalWritable("Approve provider write capability");
    const review = reviewWriteGrantRequest(id);
    const approvedBy = `human-control:${boundedLabel(humanCredentialId, "human credential")}`;
    const timestamp = now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = db
        .prepare("SELECT state, expires_at FROM provider_write_grant_requests WHERE id = ?")
        .get(id) as { state: string; expires_at: string } | undefined;
      if (!current || current.state !== "awaiting_user" || current.expires_at <= timestamp) {
        throw new Error("Provider write grant request changed before approval.");
      }
      const grant = createWriteGrant({ ...review.request, approvedBy });
      const updated = db
        .prepare(
          `UPDATE provider_write_grant_requests
           SET state = 'fulfilled', approved_by = ?, fulfilled_grant_id = ?, updated_at = ?
           WHERE id = ? AND state = 'awaiting_user'`,
        )
        .run(approvedBy, grant.id, timestamp, id) as { changes?: number };
      if (Number(updated.changes ?? 0) !== 1) {
        throw new Error("Provider write grant request changed before approval.");
      }
      db.exec("COMMIT");
      return { request: getWriteGrantRequest(id)!, grant };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  const setWriteGrantApprovalVerifier = (
    verifier: NonNullable<typeof writeGrantApprovalVerifier>,
  ) => {
    writeGrantApprovalVerifier = verifier;
  };

  const approveWriteGrantRequest = async (
    origin: string,
    id: string,
    input: ApproveProviderWriteGrantRequest,
  ) => {
    if (!writeGrantApprovalVerifier) {
      throw new Error("Provider write grant human approval is unavailable.");
    }
    const approval = await writeGrantApprovalVerifier(origin, id, input);
    if (approval.action !== "issue_write_grant") {
      throw new Error(
        "Human-control approval action does not match provider write grant issuance.",
      );
    }
    return fulfillWriteGrantRequest(id, approval.credentialId);
  };

  const getWriteGrant = (id: string) => {
    const row = db.prepare("SELECT * FROM provider_write_grants WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? grantFromRow(row) : undefined;
  };
  const revokeWriteGrant = (id: string) => {
    assertLocalWritable("Revoke provider write capability");
    if (!getWriteGrant(id)) throw new Error(`Unknown provider write grant: ${id}`);
    const timestamp = now();
    db.prepare(
      "UPDATE provider_write_grants SET state = 'revoked', revoked_at = ? WHERE id = ?",
    ).run(timestamp, id);
    const grant = getWriteGrant(id)!;
    recordAudit?.({
      action: "provider-write-grant.revoke",
      actorKind: "daemon",
      connectionId: grant.connectionId,
      outcome: "succeeded",
      detail: { grantId: id, capability: grant.capability, resourceScope: grant.resourceScope },
    });
    return grant;
  };
  const assertWriteAuthorized = (
    connectionId: string,
    capability: string,
    resourceScope: string,
  ) => {
    const timestamp = now();
    const row = db
      .prepare(
        "SELECT id FROM provider_write_grants WHERE connection_id = ? AND capability = ? AND resource_scope = ? AND state = 'active' AND expires_at > ? ORDER BY expires_at DESC LIMIT 1",
      )
      .get(connectionId, capability, resourceScope, timestamp);
    if (!row) {
      recordAudit?.({
        action: "provider-write.attempt",
        connectionId,
        outcome: "denied",
        policyDecision: "no active exact-scope grant",
        detail: { capability, resourceScope },
      });
      throw new Error("Provider write-back is denied: no active exact-scope grant.");
    }
    recordAudit?.({
      action: "provider-write.attempt",
      connectionId,
      outcome: "succeeded",
      policyDecision: "active exact-scope grant",
      detail: { capability, resourceScope },
    });
  };

  return {
    execute,
    listJobs,
    getJob,
    cancelJob,
    retryJob,
    listWriteGrants,
    listWriteGrantRequests,
    getWriteGrantRequest,
    requestWriteGrant,
    reviewWriteGrantRequest,
    setWriteGrantApprovalVerifier,
    approveWriteGrantRequest,
    revokeWriteGrant,
    assertWriteAuthorized,
  };
}

function validatedGrantExpiry(value: string, timestamp: string) {
  const expiresAt = new Date(value);
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt.toISOString() <= timestamp) {
    throw new Error("Write grant expiry must be in the future.");
  }
  if (expiresAt.getTime() - new Date(timestamp).getTime() > 24 * 60 * 60 * 1_000) {
    throw new Error("Write grants may last at most 24 hours.");
  }
  return expiresAt.toISOString();
}

function jobFromRow(row: Record<string, unknown>): IngestionJobRecord {
  return {
    id: String(row.id),
    connectionId: String(row.connection_id),
    kind: String(row.kind),
    state: String(row.state) as IngestionJobRecord["state"],
    progress: JSON.parse(String(row.progress_json)),
    attempt: Number(row.attempt),
    error: row.error == null ? undefined : String(row.error),
    startedAt: row.started_at == null ? undefined : String(row.started_at),
    finishedAt: row.finished_at == null ? undefined : String(row.finished_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function grantFromRow(row: Record<string, unknown>): ProviderWriteGrantRecord {
  return {
    id: String(row.id),
    connectionId: String(row.connection_id),
    capability: String(row.capability),
    resourceScope: String(row.resource_scope),
    approvedBy: String(row.approved_by),
    state: String(row.state) as ProviderWriteGrantRecord["state"],
    expiresAt: String(row.expires_at),
    createdAt: String(row.created_at),
    revokedAt: row.revoked_at == null ? undefined : String(row.revoked_at),
  };
}

function writeGrantRequestFromRow(row: Record<string, unknown>): ProviderWriteGrantRequestRecord {
  return {
    id: String(row.id),
    connectionId: String(row.connection_id),
    capability: String(row.capability),
    resourceScope: String(row.resource_scope),
    state: String(row.state) as ProviderWriteGrantRequestRecord["state"],
    expiresAt: String(row.expires_at),
    requestedBySessionId:
      row.requested_by_session_id == null ? undefined : String(row.requested_by_session_id),
    contextCapabilityGrantId:
      row.context_capability_grant_id == null ? undefined : String(row.context_capability_grant_id),
    setupPlanId: row.setup_plan_id == null ? undefined : String(row.setup_plan_id),
    approvedBy: row.approved_by == null ? undefined : String(row.approved_by),
    fulfilledGrantId: row.fulfilled_grant_id == null ? undefined : String(row.fulfilled_grant_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function boundedLabel(value: string, label: string) {
  const normalized = value.trim();
  if (!normalized || normalized.length > 200 || /[\r\n]/.test(normalized))
    throw new Error(`Invalid ${label}.`);
  return normalized;
}

function safeError(error: unknown) {
  const message = error instanceof Error ? error.message : "Ingestion failed.";
  return message.replace(/https?:\/\/[^\s]+/g, "[url]").slice(0, 500);
}
