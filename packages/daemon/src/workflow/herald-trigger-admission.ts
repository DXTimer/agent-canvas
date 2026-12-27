import { createHash } from "node:crypto";
import {
  GITHUB_ISSUE_OPENED_EVENT_CONTRACT,
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type AdmitVerifiedHeraldGitHubIssueOpenedInput,
  type AdmitVerifiedHeraldGitHubIssueOpenedResult,
  type HeraldLeaseMetadata,
  type HeraldConsumerSourceConfig,
  type HeraldGitHubIssueOpenedFields,
  type WorkflowExecutableDocument,
  type WorkflowHeraldAdmissionOutcome,
  type WorkflowHeraldInboxDecision,
  type WorkflowHeraldInboxRecord,
  type WorkflowHeraldRouteBinding,
  type WorkflowHeraldSource,
  type WorkflowTriggerDelivery,
  type WorkflowTriggerDispatch,
  type WorkflowTriggerDispatchStatus,
  type WorkflowTriggerReceipt,
} from "@agent-canvas/shared";
import { now as systemNow, stableId } from "../system/ids";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type WorkflowHeraldAdmissionDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
  readonly inTransaction: boolean;
};

export type WorkflowHeraldAdmissionErrorCode =
  | "invalid_verified_event"
  | "stale_poller"
  | "stale_source_owner"
  | "stale_source_revision"
  | "stale_route_binding";

export class WorkflowHeraldAdmissionError extends Error {
  constructor(
    readonly code: WorkflowHeraldAdmissionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkflowHeraldAdmissionError";
  }
}

const SHA256 = /^sha256:[0-9a-f]{64}$/u;
const WIRE_MESSAGE_ID = /^msg_[0-9a-f]{64}$/u;
const PROVIDER_ID = /^[0-9]{1,30}$/u;
const UNSIGNED_SHA256 = /^[0-9a-f]{64}$/u;
const MAX_RAW_BYTES = 1024 * 1024;
const MAX_ASSERTION_BYTES = 32 * 1024;
const MAX_TEXT = 4096;
const GITHUB_ISSUE_OPENED_FIELD_IDS = ["action", "repositoryId", "issueId", "issueNumber"] as const;

function asText(value: unknown): string {
  return String(value);
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function sha256Bytes(value: Uint8Array): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function sha256Json(value: unknown): `sha256:${string}` {
  return sha256Bytes(Buffer.from(canonicalWorkflowJson(value), "utf8"));
}

function queueIdentity(input: AdmitVerifiedHeraldGitHubIssueOpenedInput): string {
  return canonicalWorkflowJson(input.queue);
}

function transportIdentity(input: AdmitVerifiedHeraldGitHubIssueOpenedInput): string {
  return canonicalWorkflowJson({ q: input.queue, messageId: input.messageId });
}

function semanticFactIdentity(
  input: AdmitVerifiedHeraldGitHubIssueOpenedInput,
  integrationId: string,
): string {
  return canonicalWorkflowJson({
    sourceId: input.sourceId,
    integrationId,
    contract: GITHUB_ISSUE_OPENED_EVENT_CONTRACT.capabilityId,
    repositoryId: input.fields.repositoryId,
    issueId: input.fields.issueId,
    action: "opened",
  });
}

function validateText(value: unknown, path: string): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > MAX_TEXT ||
    value !== value.trim()
  ) {
    throw new WorkflowHeraldAdmissionError(
      "invalid_verified_event",
      `${path} must be bounded canonical text.`,
    );
  }
}

function validatePositiveInteger(value: unknown, path: string): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new WorkflowHeraldAdmissionError(
      "invalid_verified_event",
      `${path} must be a positive safe integer.`,
    );
  }
}

function validateGitHubIssueOpenedFields(
  value: unknown,
): asserts value is HeraldGitHubIssueOpenedFields {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    throw new WorkflowHeraldAdmissionError(
      "invalid_verified_event",
      "github.issue.opened fields must be a plain object.",
    );
  }
  const fields = value as Record<string, unknown>;
  const allowedKeys = new Set<string>(GITHUB_ISSUE_OPENED_FIELD_IDS);
  const ownKeys = Reflect.ownKeys(fields);
  if (
    ownKeys.length !== GITHUB_ISSUE_OPENED_FIELD_IDS.length ||
    ownKeys.some((key) => typeof key !== "string" || !allowedKeys.has(key))
  ) {
    throw new WorkflowHeraldAdmissionError(
      "invalid_verified_event",
      "github.issue.opened fields must exactly match the curated closed field set.",
    );
  }
  if (fields.action !== "opened") {
    throw new WorkflowHeraldAdmissionError(
      "invalid_verified_event",
      "github.issue.opened action must be the curated opened value.",
    );
  }
  validateText(fields.repositoryId, "fields.repositoryId");
  validateText(fields.issueId, "fields.issueId");
  if (!PROVIDER_ID.test(fields.repositoryId) || !PROVIDER_ID.test(fields.issueId)) {
    throw new WorkflowHeraldAdmissionError(
      "invalid_verified_event",
      "github issue identifiers must be bounded decimal provider ids.",
    );
  }
  validatePositiveInteger(fields.issueNumber, "fields.issueNumber");
  if (Buffer.byteLength(canonicalWorkflowJson(fields), "utf8") > 16 * 1024) {
    throw new WorkflowHeraldAdmissionError(
      "invalid_verified_event",
      "Normalized github.issue.opened fields exceed the admission size limit.",
    );
  }
}

function validateInput(
  input: AdmitVerifiedHeraldGitHubIssueOpenedInput,
  lease: HeraldLeaseMetadata,
): void {
  validateGitHubIssueOpenedFields(input.fields);
  for (const [path, value] of Object.entries({
    sourceId: input.sourceId,
    ownerHostId: input.ownerHostId,
    pollerLeaseOwner: input.pollerLeaseOwner,
    routeBindingId: input.routeBindingId,
    authorizationBindingId: input.authorizationBindingId,
    messageId: input.messageId,
    "queue.serviceInstanceId": input.queue.serviceInstanceId,
    "queue.customerId": input.queue.customerId,
    "queue.endpointName": input.queue.endpointName,
    "queue.incarnation": input.queue.incarnation,
    "assertion.assertionId": input.assertion.assertionId,
    "assertion.kid": input.assertion.kid,
    "assertion.audience": input.assertion.audience,
    "lease.receiptHandle": lease.receiptHandle,
  })) {
    validateText(value, path);
  }
  for (const [path, value] of Object.entries({
    ownerEpoch: input.ownerEpoch,
    sourceRevision: input.sourceRevision,
    pollerLeaseGeneration: input.pollerLeaseGeneration,
    routeBindingRevision: input.routeBindingRevision,
    authorizationBindingRevision: input.authorizationBindingRevision,
    "assertion.keyVersion": input.assertion.keyVersion,
    "assertion.signingRingRevision": input.assertion.signingRingRevision,
    "assertion.issuedAt": input.assertion.issuedAt,
    "lease.leaseExpiresAtMs": lease.leaseExpiresAtMs,
  })) {
    validatePositiveInteger(value, path);
  }
  if (!Number.isSafeInteger(lease.deliverCount) || lease.deliverCount < 0) {
    throw new WorkflowHeraldAdmissionError(
      "invalid_verified_event",
      "lease.deliverCount must be a non-negative safe integer.",
    );
  }
  if (!WIRE_MESSAGE_ID.test(input.messageId)) {
    throw new WorkflowHeraldAdmissionError(
      "invalid_verified_event",
      "messageId must be Herald's complete wire message id.",
    );
  }
  if (
    input.rawBody.byteLength > MAX_RAW_BYTES ||
    input.assertion.raw.byteLength > MAX_ASSERTION_BYTES ||
    !SHA256.test(input.rawBodyDigest) ||
    !SHA256.test(input.assertion.digest) ||
    sha256Bytes(input.rawBody) !== input.rawBodyDigest ||
    sha256Bytes(input.assertion.raw) !== input.assertion.digest
  ) {
    throw new WorkflowHeraldAdmissionError(
      "invalid_verified_event",
      "Raw body or assertion evidence is over-limit or has the wrong digest.",
    );
  }
  if (
    input.heraldSchemaVersion !== 7 ||
    input.assertion.object !== "herald_ingress_assertion" ||
    input.assertion.version !== "v1" ||
    input.assertion.algorithm !== "Ed25519" ||
    input.provenance.object !== "github_ingress_provenance" ||
    input.provenance.version !== "v2" ||
    input.provenance.provider !== "github" ||
    input.provenance.profile !== "github-hmac-sha256-v1" ||
    input.provenance.verifierVersion !== "herald-github-verifier-v1" ||
    input.provenance.eventContract !== "github.issue.opened.v1" ||
    input.provenance.validResult !== "accepted" ||
    input.provenance.action !== "opened" ||
    input.fields.action !== "opened" ||
    input.provenance.cryptographicFreshness !== false ||
    input.provenance.freshnessPolicy.mode !== "provider-delivery-not-fresh" ||
    input.provenance.freshnessPolicy.maxAgeSeconds !== "0" ||
    Object.keys(input.provenance.requiredHeaders).length !== 1 ||
    typeof input.provenance.requiredHeaders["x-hub-signature-256"] !== "string" ||
    !UNSIGNED_SHA256.test(input.provenance.requiredHeadersJcsSha256)
  ) {
    throw new WorkflowHeraldAdmissionError(
      "invalid_verified_event",
      "Only Herald v7 verified github issues.opened evidence is accepted.",
    );
  }
  if (
    canonicalWorkflowJson(input.provenance.q) !== canonicalWorkflowJson(input.queue) ||
    input.messageId !== `msg_${input.provenance.messageId}`
  ) {
    throw new WorkflowHeraldAdmissionError(
      "invalid_verified_event",
      "Assertion provenance is not bound to the supplied Q and message.",
    );
  }
  if (
    input.provenance.bodySha256 !== input.rawBodyDigest.slice("sha256:".length) ||
    Number(input.provenance.bodyLength) !== input.rawBody.byteLength ||
    Number(input.provenance.issuedAt) !== input.assertion.issuedAt ||
    input.provenance.repositoryId !== input.fields.repositoryId ||
    input.provenance.issueId !== input.fields.issueId ||
    Number(input.provenance.issueNumber) !== input.fields.issueNumber ||
    !PROVIDER_ID.test(input.fields.repositoryId) ||
    !PROVIDER_ID.test(input.fields.issueId) ||
    !Number.isSafeInteger(input.fields.issueNumber) ||
    input.fields.issueNumber < 1
  ) {
    throw new WorkflowHeraldAdmissionError(
      "invalid_verified_event",
      "Normalized issue claims differ from signed Herald provenance.",
    );
  }
  if (
    !SHA256.test(input.authorizationBindingDigest) ||
    !SHA256.test(input.ingressAuthority.bindingDigest)
  ) {
    throw new WorkflowHeraldAdmissionError(
      "invalid_verified_event",
      "Authorization and ingress binding digests must be lowercase sha256 values.",
    );
  }
  if (!Number.isFinite(Date.parse(input.observedAt))) {
    throw new WorkflowHeraldAdmissionError(
      "invalid_verified_event",
      "observedAt must be an ISO timestamp.",
    );
  }
}

function receiptFromRow(row: Record<string, unknown>): WorkflowTriggerReceipt {
  const authority =
    optionalText(row.authority_definition_id) && row.authority_definition_version !== null
      ? {
          definitionId: asText(row.authority_definition_id),
          definitionVersion: Number(row.authority_definition_version),
          bindingDigest: asText(row.authority_binding_digest),
        }
      : undefined;
  return {
    id: asText(row.id),
    contract: {
      capabilityId: asText(row.event_capability_id),
      version: Number(row.event_contract_version),
    },
    integrationId: asText(row.integration_id),
    factId: asText(row.fact_id),
    factDigest: asText(row.fact_digest) as `sha256:${string}`,
    fields: JSON.parse(asText(row.fields_json)) as Record<string, unknown>,
    actor: JSON.parse(asText(row.actor_json)) as WorkflowTriggerReceipt["actor"],
    observedAt: asText(row.observed_at),
    acceptedAt: asText(row.accepted_at),
    ...(authority ? { ingressAuthority: authority } : {}),
  };
}

function deliveryFromRow(row: Record<string, unknown>): WorkflowTriggerDelivery {
  return {
    integrationId: asText(row.integration_id),
    deliveryId: asText(row.delivery_id),
    receiptId: asText(row.receipt_id),
    transport: asText(row.transport),
    payloadDigest: asText(row.payload_digest) as `sha256:${string}`,
    receivedAt: asText(row.received_at),
  };
}

function dispatchFromRow(row: Record<string, unknown>): WorkflowTriggerDispatch {
  return {
    id: asText(row.id),
    receiptId: asText(row.receipt_id),
    workflowId: asText(row.workflow_id),
    workflowVersion: Number(row.workflow_version),
    workflowDigest: asText(row.workflow_digest),
    triggerId: asText(row.trigger_id),
    trigger: JSON.parse(asText(row.trigger_json)) as WorkflowTriggerDispatch["trigger"],
    inputs: JSON.parse(asText(row.inputs_json)) as Record<string, unknown>,
    runtimePolicy: JSON.parse(
      asText(row.runtime_policy_json),
    ) as WorkflowTriggerDispatch["runtimePolicy"],
    correlation: {
      kind: asText(row.correlation_kind) as "event" | "subject",
      key: asText(row.correlation_key),
    },
    status: asText(row.status) as WorkflowTriggerDispatchStatus,
    runId: asText(row.run_id),
    attempts: Number(row.attempts),
    ...(optionalText(row.prior_dispatch_id)
      ? { priorDispatchId: optionalText(row.prior_dispatch_id) }
      : {}),
    ...(optionalText(row.prior_run_id) ? { priorRunId: optionalText(row.prior_run_id) } : {}),
    ...(optionalText(row.lease_owner) ? { leaseOwner: optionalText(row.lease_owner) } : {}),
    ...(optionalText(row.lease_expires_at)
      ? { leaseExpiresAt: optionalText(row.lease_expires_at) }
      : {}),
    availableAt: asText(row.available_at),
    ...(optionalText(row.last_error) ? { lastError: optionalText(row.last_error) } : {}),
    createdAt: asText(row.created_at),
    updatedAt: asText(row.updated_at),
  };
}

function inboxFromRow(row: Record<string, unknown>): WorkflowHeraldInboxRecord {
  const queue = JSON.parse(asText(row.q)) as WorkflowHeraldInboxRecord["queue"];
  return {
    id: asText(row.id),
    sourceId: asText(row.source_id),
    queue,
    messageId: asText(row.message_id),
    rawBodyDigest: asText(row.raw_digest) as `sha256:${string}`,
    assertionDigest: asText(row.assertion_digest) as `sha256:${string}`,
    assertionId: asText(row.assertion_id),
    assertionKid: asText(row.assertion_kid),
    assertionVersion: "v1",
    assertionAudience: asText(row.assertion_audience),
    semanticFactId: asText(row.semantic_fact),
    normalizedFieldsDigest: asText(row.normalized_digest) as `sha256:${string}`,
    terminalDecision: asText(row.terminal_decision) as WorkflowHeraldInboxDecision,
    ...(optionalText(row.receipt_id) ? { receiptId: optionalText(row.receipt_id) } : {}),
    dispatchIds: JSON.parse(asText(row.dispatch_refs_json)) as string[],
    admittedAt: asText(row.created_at),
  };
}

type CreateWorkflowHeraldAdmissionStoreOptions = {
  db: WorkflowHeraldAdmissionDatabase;
  now?: () => string;
};

export function installWorkflowHeraldSource(
  db: WorkflowHeraldAdmissionDatabase,
  source: WorkflowHeraldSource,
  at: string,
): void {
  if (source.consumer) validateConsumerConfig(source.consumer);
  db.prepare(
    `INSERT INTO workflow_herald_sources
     (id, integration_id, integration_definition_id, integration_definition_version,
      herald_service_id, customer_id, endpoint_name, endpoint_incarnation, q, repository_id,
      audience, host_id, owner_epoch, revision, authorization_binding_id,
      authorization_binding_revision, authorization_binding_digest, authorization_status,
      status, created_at, updated_at, consumer_data_url, consumer_credential_ref,
      pinned_service_instance_id, pinned_audience, pinned_ring_revision, pinned_assertion_keys_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    source.id,
    source.integrationId,
    source.integrationDefinitionId,
    source.integrationDefinitionVersion,
    source.queue.serviceInstanceId,
    source.queue.customerId,
    source.queue.endpointName,
    source.queue.incarnation,
    canonicalWorkflowJson(source.queue),
    source.repositoryId,
    source.audience,
    source.ownerHostId,
    source.ownerEpoch,
    source.sourceRevision,
    source.authorizationBindingId,
    source.authorizationBindingRevision,
    source.authorizationBindingDigest,
    source.authorizationStatus,
    source.status,
    at,
    at,
    source.consumer?.dataUrl ?? null,
    source.consumer?.credentialRef ?? null,
    source.consumer?.pinnedServiceInstanceId ?? null,
    source.consumer?.pinnedAudience ?? null,
    source.consumer?.pinnedRingRevision ?? null,
    canonicalWorkflowJson(source.consumer?.pinnedAssertionKeys ?? []),
  );
}

export function installWorkflowHeraldRouteBinding(
  db: WorkflowHeraldAdmissionDatabase,
  route: WorkflowHeraldRouteBinding,
  at: string,
): void {
  db.prepare(
    `INSERT INTO workflow_herald_route_bindings
     (id, source_id, workflow_id, workflow_version, workflow_digest, trigger_id,
      trigger_json, event_capability_id, event_contract_version, integration_id,
      input_mapping_json, input_mapping_digest, runtime_profile_id, runtime_profile_version,
      runtime_context_json, ingress_definition_id, ingress_definition_version,
      ingress_binding_digest, binding_revision, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    route.id,
    route.sourceId,
    route.workflowId,
    route.workflowVersion,
    route.workflowDigest,
    route.triggerId,
    canonicalWorkflowJson(route.trigger),
    route.contract.capabilityId,
    route.contract.version,
    route.integrationId,
    canonicalWorkflowJson(route.inputMapping),
    sha256Json(route.inputMapping),
    route.runtimeProfile.id,
    route.runtimeProfile.version,
    canonicalWorkflowJson(route.runtimeContext),
    route.ingressAuthority.definitionId,
    route.ingressAuthority.definitionVersion,
    route.ingressAuthority.bindingDigest,
    route.bindingRevision,
    route.status,
    at,
    at,
  );
}

export function installWorkflowHeraldPollerLease(
  db: WorkflowHeraldAdmissionDatabase,
  lease: {
    q: string;
    sourceId: string;
    hostId: string;
    ownerEpoch: number;
    generation: number;
    ownerFence: string;
    owner: string;
    expiresAt: string;
  },
  at: string,
): void {
  db.prepare(
    `INSERT INTO workflow_herald_poller_leases
     (q, source_id, host_id, owner_epoch, generation, owner_fence, lease_owner,
      lease_expires_at, status, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
  ).run(
    lease.q,
    lease.sourceId,
    lease.hostId,
    lease.ownerEpoch,
    lease.generation,
    lease.ownerFence,
    lease.owner,
    lease.expiresAt,
    at,
  );
}

function validateConsumerConfig(config: HeraldConsumerSourceConfig): void {
  let url: URL;
  try {
    url = new URL(config.dataUrl);
  } catch {
    throw new Error("Herald consumer data URL is invalid.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/" && url.pathname !== "")
  ) {
    throw new Error(
      "Herald consumer data URL must be an HTTPS origin without credentials or query state.",
    );
  }
  if (!config.credentialRef.trim() || config.credentialRef.length > 4096) {
    throw new Error("Herald consumer credentialRef must be a bounded broker reference.");
  }
  if (
    !Number.isSafeInteger(config.pinnedRingRevision) ||
    config.pinnedRingRevision < 1 ||
    config.pinnedAssertionKeys.length === 0
  ) {
    throw new Error("Herald consumer assertion-key pins are incomplete.");
  }
  const seen = new Set<string>();
  for (const pin of config.pinnedAssertionKeys) {
    if (
      seen.has(pin.kid) ||
      !/^hak_[0-9a-f]{64}$/u.test(pin.kid) ||
      !Number.isSafeInteger(pin.keyVersion) ||
      pin.keyVersion < 1 ||
      (pin.ringRevision !== undefined &&
        (!Number.isSafeInteger(pin.ringRevision) || pin.ringRevision < 1)) ||
      !/^[A-Za-z0-9_-]{43}$/u.test(pin.publicKey)
    ) {
      throw new Error("Herald consumer assertion-key pins are invalid.");
    }
    seen.add(pin.kid);
  }
}

/** Configure only non-secret transport material; the credential is always a broker reference. */
export function configureWorkflowHeraldConsumer(
  db: WorkflowHeraldAdmissionDatabase,
  sourceId: string,
  config: HeraldConsumerSourceConfig,
  at: string,
): void {
  validateConsumerConfig(config);
  db.prepare(
    `UPDATE workflow_herald_sources
     SET consumer_data_url = ?, consumer_credential_ref = ?, pinned_service_instance_id = ?,
         pinned_audience = ?, pinned_ring_revision = ?, pinned_assertion_keys_json = ?,
         revision = revision + 1, updated_at = ?
     WHERE id = ?`,
  ).run(
    config.dataUrl,
    config.credentialRef,
    config.pinnedServiceInstanceId,
    config.pinnedAudience,
    config.pinnedRingRevision,
    canonicalWorkflowJson(config.pinnedAssertionKeys),
    at,
    sourceId,
  );
}

export function setWorkflowHeraldSourceStatus(
  db: WorkflowHeraldAdmissionDatabase,
  sourceId: string,
  status: WorkflowHeraldSource["status"],
  at: string,
): void {
  db.prepare(
    "UPDATE workflow_herald_sources SET status = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
  ).run(status, at, sourceId);
}

export function createWorkflowHeraldAdmissionStore({
  db,
  now = systemNow,
}: CreateWorkflowHeraldAdmissionStoreOptions) {
  const transact = <T>(operation: () => T): T => {
    if (db.inTransaction) {
      throw new Error("Herald admission requires transaction ownership; nested use is forbidden.");
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the admission failure.
      }
      throw error;
    }
  };

  const readInbox = (id: string): WorkflowHeraldInboxRecord =>
    inboxFromRow(
      db.prepare("SELECT * FROM workflow_herald_inbox WHERE id = ?").get(id) as Record<
        string,
        unknown
      >,
    );

  const readReceipt = (id: string): WorkflowTriggerReceipt | undefined => {
    const row = db
      .prepare(
        `SELECT r.*, a.definition_id AS authority_definition_id,
                a.definition_version AS authority_definition_version,
                a.binding_digest AS authority_binding_digest
         FROM workflow_trigger_receipts r
         LEFT JOIN workflow_trigger_receipt_ingress_authority a ON a.receipt_id = r.id
         WHERE r.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? receiptFromRow(row) : undefined;
  };

  const readDelivery = (
    integrationId: string,
    deliveryId: string,
  ): WorkflowTriggerDelivery | undefined => {
    const row = db
      .prepare(
        "SELECT * FROM workflow_trigger_deliveries WHERE integration_id = ? AND delivery_id = ?",
      )
      .get(integrationId, deliveryId) as Record<string, unknown> | undefined;
    return row ? deliveryFromRow(row) : undefined;
  };

  const listDispatches = (receiptId?: string): WorkflowTriggerDispatch[] =>
    receiptId
      ? (
          db
            .prepare(
              "SELECT * FROM workflow_trigger_dispatches WHERE receipt_id = ? ORDER BY created_at, id",
            )
            .all(receiptId) as Array<Record<string, unknown>>
        ).map(dispatchFromRow)
      : [];

  const recordSettlement = (input: {
    event: AdmitVerifiedHeraldGitHubIssueOpenedInput;
    lease: HeraldLeaseMetadata;
    inboxId?: string;
    outcome: WorkflowHeraldAdmissionOutcome;
    quarantined?: boolean;
    diagnostic?: string;
    at: string;
  }): void => {
    const id = `workflow-herald-settlement-${stableId(
      canonicalWorkflowJson({
        sourceId: input.event.sourceId,
        messageId: input.event.messageId,
        generation: input.event.pollerLeaseGeneration,
      }),
    )}`;
    db.prepare(
      `INSERT INTO workflow_herald_settlement_attempts
       (id, source_id, message_id, inbox_id, receipt_handle, lease_expires_at_ms,
        deliver_count, generation, poller_lease_owner, owner_host_id, owner_epoch,
        ack_state, admission_outcome, diagnostic, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id, message_id, generation) DO UPDATE SET
         inbox_id = excluded.inbox_id,
         receipt_handle = excluded.receipt_handle,
         lease_expires_at_ms = excluded.lease_expires_at_ms,
         deliver_count = excluded.deliver_count,
         ack_state = excluded.ack_state,
         admission_outcome = excluded.admission_outcome,
         diagnostic = excluded.diagnostic,
         updated_at = excluded.updated_at`,
    ).run(
      id,
      input.event.sourceId,
      input.event.messageId,
      input.inboxId ?? null,
      Buffer.from(input.lease.receiptHandle, "utf8"),
      input.lease.leaseExpiresAtMs,
      input.lease.deliverCount,
      input.event.pollerLeaseGeneration,
      input.event.pollerLeaseOwner,
      input.event.ownerHostId,
      input.event.ownerEpoch,
      input.quarantined ? "quarantined" : "ack_pending",
      input.outcome,
      input.diagnostic?.slice(0, 1000) ?? null,
      input.at,
      input.at,
    );
  };

  const insertInbox = (input: {
    event: AdmitVerifiedHeraldGitHubIssueOpenedInput;
    id: string;
    semanticFact: string;
    normalizedDigest: `sha256:${string}`;
    factDigest: `sha256:${string}`;
    authoritySnapshot: Record<string, unknown>;
    decision: WorkflowHeraldInboxDecision;
    receiptId?: string;
    dispatchIds?: readonly string[];
    at: string;
  }): WorkflowHeraldInboxRecord => {
    const { event } = input;
    db.prepare(
      `INSERT INTO workflow_herald_inbox
       (id, source_id, q, message_id, transport_id, raw_body, raw_digest,
        assertion_wire, assertion_digest, assertion_id, assertion_kid, assertion_version,
        assertion_key_version, assertion_ring_revision, assertion_audience, provenance_json,
        normalized_fields_json, normalized_digest, semantic_fact, fact_digest,
        authority_snapshot_json, terminal_decision, receipt_id, dispatch_refs_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'v1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.id,
      event.sourceId,
      queueIdentity(event),
      event.messageId,
      transportIdentity(event),
      Buffer.from(event.rawBody),
      event.rawBodyDigest,
      Buffer.from(event.assertion.raw),
      event.assertion.digest,
      event.assertion.assertionId,
      event.assertion.kid,
      event.assertion.keyVersion,
      event.assertion.signingRingRevision,
      event.assertion.audience,
      canonicalWorkflowJson(event.provenance),
      canonicalWorkflowJson(event.fields),
      input.normalizedDigest,
      input.semanticFact,
      input.factDigest,
      canonicalWorkflowJson(input.authoritySnapshot),
      input.decision,
      input.receiptId ?? null,
      canonicalWorkflowJson(input.dispatchIds ?? []),
      input.at,
    );
    return readInbox(input.id);
  };

  const resultFor = (input: {
    outcome: WorkflowHeraldAdmissionOutcome;
    inbox: WorkflowHeraldInboxRecord;
    integrationId: string;
    deliveryId: string;
    duplicateDelivery: boolean;
    duplicateFact: boolean;
  }): AdmitVerifiedHeraldGitHubIssueOpenedResult => {
    const receipt = input.inbox.receiptId ? readReceipt(input.inbox.receiptId) : undefined;
    return {
      outcome: input.outcome,
      inbox: input.inbox,
      ...(receipt ? { receipt } : {}),
      ...(!input.duplicateDelivery
        ? { delivery: readDelivery(input.integrationId, input.deliveryId) }
        : {}),
      dispatches: listDispatches(input.inbox.receiptId),
      duplicateDelivery: input.duplicateDelivery,
      duplicateFact: input.duplicateFact,
    };
  };

  const admitVerifiedGitHubIssueOpened = (
    event: AdmitVerifiedHeraldGitHubIssueOpenedInput,
    lease: HeraldLeaseMetadata,
  ): AdmitVerifiedHeraldGitHubIssueOpenedResult => {
    validateInput(event, lease);
    const at = now();
    return transact(() => {
      const q = queueIdentity(event);
      const source = db
        .prepare("SELECT * FROM workflow_herald_sources WHERE id = ? AND q = ?")
        .get(event.sourceId, q) as Record<string, unknown> | undefined;
      if (
        !source ||
        asText(source.host_id) !== event.ownerHostId ||
        Number(source.owner_epoch) !== event.ownerEpoch
      ) {
        throw new WorkflowHeraldAdmissionError(
          "stale_source_owner",
          "Herald source Q or owner fence changed before admission.",
        );
      }
      if (Number(source.revision) !== event.sourceRevision) {
        throw new WorkflowHeraldAdmissionError(
          "stale_source_revision",
          "Herald source revision changed before admission.",
        );
      }
      const poller = db
        .prepare("SELECT * FROM workflow_herald_poller_leases WHERE q = ? AND source_id = ?")
        .get(q, event.sourceId) as Record<string, unknown> | undefined;
      if (
        !poller ||
        poller.status !== "active" ||
        poller.lease_owner !== event.pollerLeaseOwner ||
        poller.host_id !== event.ownerHostId ||
        Number(poller.owner_epoch) !== event.ownerEpoch ||
        Number(poller.generation) !== event.pollerLeaseGeneration ||
        typeof poller.lease_expires_at !== "string" ||
        poller.lease_expires_at <= at
      ) {
        throw new WorkflowHeraldAdmissionError(
          "stale_poller",
          "Herald poller lease is stale or no longer owns this Q.",
        );
      }
      const route = db
        .prepare("SELECT * FROM workflow_herald_route_bindings WHERE id = ? AND source_id = ?")
        .get(event.routeBindingId, event.sourceId) as Record<string, unknown> | undefined;
      if (
        !route ||
        route.status !== "active" ||
        Number(route.binding_revision) !== event.routeBindingRevision
      ) {
        throw new WorkflowHeraldAdmissionError(
          "stale_route_binding",
          "Herald route binding changed before admission.",
        );
      }
      const sourceAuthorizationMatches =
        source.authorization_binding_id === event.authorizationBindingId &&
        Number(source.authorization_binding_revision) === event.authorizationBindingRevision &&
        source.authorization_binding_digest === event.authorizationBindingDigest;
      if (!sourceAuthorizationMatches) {
        throw new WorkflowHeraldAdmissionError(
          "stale_source_revision",
          "Herald authorization binding changed before admission.",
        );
      }
      const authorityMatches =
        event.ingressAuthority.definitionId === source.integration_definition_id &&
        event.ingressAuthority.definitionVersion ===
          Number(source.integration_definition_version) &&
        event.ingressAuthority.bindingDigest === source.authorization_binding_digest &&
        event.ingressAuthority.definitionId === route.ingress_definition_id &&
        event.ingressAuthority.definitionVersion === Number(route.ingress_definition_version) &&
        event.ingressAuthority.bindingDigest === route.ingress_binding_digest &&
        event.assertion.audience === source.audience &&
        event.fields.repositoryId === source.repository_id;
      if (!authorityMatches) {
        throw new WorkflowHeraldAdmissionError(
          "stale_source_revision",
          "Ingress authority no longer matches the active source and route binding.",
        );
      }

      const integrationId = asText(source.integration_id);
      const deliveryId = transportIdentity(event);
      const existingTransportRow = db
        .prepare("SELECT * FROM workflow_herald_inbox WHERE q = ? AND message_id = ?")
        .get(q, event.messageId) as Record<string, unknown> | undefined;
      if (existingTransportRow) {
        const inbox = inboxFromRow(existingTransportRow);
        const sameDelivery =
          existingTransportRow.raw_digest === event.rawBodyDigest &&
          existingTransportRow.assertion_digest === event.assertion.digest &&
          existingTransportRow.assertion_id === event.assertion.assertionId;
        const outcome: WorkflowHeraldAdmissionOutcome = sameDelivery
          ? "duplicate_delivery"
          : "quarantined_delivery_collision";
        recordSettlement({
          event,
          lease,
          inboxId: inbox.id,
          outcome,
          quarantined: !sameDelivery,
          diagnostic: sameDelivery
            ? undefined
            : "The same full Q and message_id carried different immutable evidence.",
          at,
        });
        return resultFor({
          outcome,
          inbox,
          integrationId,
          deliveryId,
          duplicateDelivery: true,
          duplicateFact: true,
        });
      }

      const semanticFact = semanticFactIdentity(event, integrationId);
      const normalizedDigest = sha256Json(event.fields);
      const factDigest = sha256Json({
        contract: {
          capabilityId: GITHUB_ISSUE_OPENED_EVENT_CONTRACT.capabilityId,
          version: GITHUB_ISSUE_OPENED_EVENT_CONTRACT.version,
        },
        integrationId,
        factId: semanticFact,
        fields: event.fields,
      });
      const authoritySnapshot = {
        sourceRevision: event.sourceRevision,
        ownerHostId: event.ownerHostId,
        ownerEpoch: event.ownerEpoch,
        authorizationBindingId: event.authorizationBindingId,
        authorizationBindingRevision: event.authorizationBindingRevision,
        authorizationBindingDigest: event.authorizationBindingDigest,
        routeBindingId: event.routeBindingId,
        routeBindingRevision: event.routeBindingRevision,
        ingressAuthority: event.ingressAuthority,
        heraldSchemaVersion: event.heraldSchemaVersion,
        policyRevision: event.provenance.policyRevision,
        registryRevision: event.provenance.registryRevision,
        securityRevision: event.provenance.securityRevision,
      };
      const inboxId = `workflow-herald-inbox-${stableId(deliveryId)}`;
      const existingFactRow = db
        .prepare(
          `SELECT * FROM workflow_herald_inbox
           WHERE source_id = ? AND semantic_fact = ?
           ORDER BY created_at, id LIMIT 1`,
        )
        .get(event.sourceId, semanticFact) as Record<string, unknown> | undefined;
      if (existingFactRow) {
        if (existingFactRow.normalized_digest !== normalizedDigest) {
          const inbox = insertInbox({
            event,
            id: inboxId,
            semanticFact,
            normalizedDigest,
            factDigest,
            authoritySnapshot,
            decision: "quarantined_fact_collision",
            at,
          });
          recordSettlement({
            event,
            lease,
            inboxId,
            outcome: "quarantined_fact_collision",
            quarantined: true,
            diagnostic: "The same semantic GitHub issue-opened fact normalized differently.",
            at,
          });
          return resultFor({
            outcome: "quarantined_fact_collision",
            inbox,
            integrationId,
            deliveryId,
            duplicateDelivery: false,
            duplicateFact: true,
          });
        }
        const original = inboxFromRow(existingFactRow);
        if (original.receiptId) {
          db.prepare(
            `INSERT INTO workflow_trigger_deliveries
             (integration_id, delivery_id, receipt_id, transport, payload_digest, received_at)
             VALUES (?, ?, ?, 'herald-v7-http', ?, ?)`,
          ).run(integrationId, deliveryId, original.receiptId, event.rawBodyDigest, at);
        }
        const inbox = insertInbox({
          event,
          id: inboxId,
          semanticFact,
          normalizedDigest,
          factDigest,
          authoritySnapshot,
          decision: "duplicate_fact",
          receiptId: original.receiptId,
          dispatchIds: original.dispatchIds,
          at,
        });
        recordSettlement({
          event,
          lease,
          inboxId,
          outcome: "duplicate_fact",
          at,
        });
        return resultFor({
          outcome: "duplicate_fact",
          inbox,
          integrationId,
          deliveryId,
          duplicateDelivery: false,
          duplicateFact: true,
        });
      }

      if (source.authorization_status !== "active") {
        const inbox = insertInbox({
          event,
          id: inboxId,
          semanticFact,
          normalizedDigest,
          factDigest,
          authoritySnapshot,
          decision: "quarantined_authorization",
          at,
        });
        recordSettlement({
          event,
          lease,
          inboxId,
          outcome: "quarantined_authorization",
          quarantined: true,
          diagnostic: "The exact configured consumer authorization is not active.",
          at,
        });
        return resultFor({
          outcome: "quarantined_authorization",
          inbox,
          integrationId,
          deliveryId,
          duplicateDelivery: false,
          duplicateFact: false,
        });
      }

      const actor = { kind: "system" as const, id: `herald:${event.queue.serviceInstanceId}` };
      const receiptId = `workflow-trigger-receipt-${stableId(
        canonicalWorkflowJson({
          contract: {
            capabilityId: GITHUB_ISSUE_OPENED_EVENT_CONTRACT.capabilityId,
            version: GITHUB_ISSUE_OPENED_EVENT_CONTRACT.version,
          },
          integrationId,
          factId: semanticFact,
        }),
      )}`;
      db.prepare(
        `INSERT INTO workflow_trigger_receipts
         (id, event_capability_id, event_contract_version, integration_id, fact_id,
          fact_digest, fields_json, actor_json, observed_at, accepted_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        receiptId,
        GITHUB_ISSUE_OPENED_EVENT_CONTRACT.capabilityId,
        integrationId,
        semanticFact,
        factDigest,
        canonicalWorkflowJson(event.fields),
        canonicalWorkflowJson(actor),
        event.observedAt,
        at,
      );
      db.prepare(
        `INSERT INTO workflow_trigger_receipt_ingress_authority
         (receipt_id, definition_id, definition_version, binding_digest, recorded_at, route_kind)
         VALUES (?, ?, ?, ?, ?, 'start_only')`,
      ).run(
        receiptId,
        event.ingressAuthority.definitionId,
        event.ingressAuthority.definitionVersion,
        event.ingressAuthority.bindingDigest,
        at,
      );
      db.prepare(
        `INSERT INTO workflow_trigger_deliveries
         (integration_id, delivery_id, receipt_id, transport, payload_digest, received_at)
         VALUES (?, ?, ?, 'herald-v7-http', ?, ?)`,
      ).run(integrationId, deliveryId, receiptId, event.rawBodyDigest, at);

      if (source.status === "disabled") {
        const inbox = insertInbox({
          event,
          id: inboxId,
          semanticFact,
          normalizedDigest,
          factDigest,
          authoritySnapshot,
          decision: "ignored_source_disabled",
          receiptId,
          at,
        });
        recordSettlement({ event, lease, inboxId, outcome: "ignored_source_disabled", at });
        return resultFor({
          outcome: "ignored_source_disabled",
          inbox,
          integrationId,
          deliveryId,
          duplicateDelivery: false,
          duplicateFact: false,
        });
      }

      const target = db
        .prepare(
          `SELECT r.active_version, v.digest, v.executable_json
           FROM workflow_herald_route_bindings b
           JOIN workflow_versions v
             ON v.workflow_id = b.workflow_id AND v.version = b.workflow_version
           JOIN workflow_records r ON r.id = b.workflow_id
           WHERE b.id = ? AND b.source_id = ?`,
        )
        .get(event.routeBindingId, event.sourceId) as Record<string, unknown> | undefined;
      let executable: WorkflowExecutableDocument | undefined;
      let trigger: WorkflowTriggerDispatch["trigger"] | undefined;
      try {
        executable = target
          ? (JSON.parse(asText(target.executable_json)) as WorkflowExecutableDocument)
          : undefined;
        trigger = executable?.triggers.find(
          (candidate) => candidate.kind === "external_event" && candidate.id === route.trigger_id,
        ) as WorkflowTriggerDispatch["trigger"] | undefined;
      } catch {
        executable = undefined;
      }
      const targetValid =
        target &&
        target.active_version !== null &&
        Number(target.active_version) === Number(route.workflow_version) &&
        target.digest === route.workflow_digest &&
        executable &&
        canonicalWorkflowJson(executable) === target.executable_json &&
        workflowExecutableDigest(executable) === target.digest &&
        trigger &&
        canonicalWorkflowJson(trigger) === route.trigger_json &&
        trigger.integrationId === integrationId &&
        trigger.eventContract.capabilityId === GITHUB_ISSUE_OPENED_EVENT_CONTRACT.capabilityId &&
        trigger.eventContract.version === GITHUB_ISSUE_OPENED_EVENT_CONTRACT.version &&
        route.event_capability_id === GITHUB_ISSUE_OPENED_EVENT_CONTRACT.capabilityId &&
        Number(route.event_contract_version) === GITHUB_ISSUE_OPENED_EVENT_CONTRACT.version &&
        route.integration_id === integrationId &&
        route.input_mapping_json === canonicalWorkflowJson(trigger.inputBindings) &&
        route.input_mapping_digest === sha256Json(trigger.inputBindings) &&
        route.runtime_profile_id === trigger.runtimePolicy.profile.id &&
        Number(route.runtime_profile_version) === trigger.runtimePolicy.profile.version &&
        route.runtime_context_json === canonicalWorkflowJson(trigger.runtimePolicy.context) &&
        trigger.inputBindings.every((binding) => Object.hasOwn(event.fields, binding.fieldId));
      if (!targetValid || !trigger || !executable) {
        const inbox = insertInbox({
          event,
          id: inboxId,
          semanticFact,
          normalizedDigest,
          factDigest,
          authoritySnapshot,
          decision: "quarantined_target_unavailable",
          receiptId,
          at,
        });
        recordSettlement({
          event,
          lease,
          inboxId,
          outcome: "quarantined_target_unavailable",
          quarantined: true,
          diagnostic:
            "The exact installed workflow version, digest, trigger, or mapping is unavailable.",
          at,
        });
        return resultFor({
          outcome: "quarantined_target_unavailable",
          inbox,
          integrationId,
          deliveryId,
          duplicateDelivery: false,
          duplicateFact: false,
        });
      }

      const inputs = Object.fromEntries(
        trigger.inputBindings.map((binding) => [
          binding.inputId,
          (event.fields as Readonly<Record<string, unknown>>)[binding.fieldId],
        ]),
      );
      const identity = {
        receiptId,
        workflowId: asText(route.workflow_id),
        version: Number(route.workflow_version),
        digest: asText(route.workflow_digest),
        triggerId: trigger.id,
      };
      const dispatchId = `workflow-trigger-dispatch-${stableId(canonicalWorkflowJson(identity))}`;
      const runId = `workflow-trigger-run-${stableId(canonicalWorkflowJson(identity))}`;
      const correlationKey =
        trigger.correlation.kind === "event"
          ? `event:${receiptId}`
          : `subject:${stableId(
              canonicalWorkflowJson({
                contract: {
                  capabilityId: GITHUB_ISSUE_OPENED_EVENT_CONTRACT.capabilityId,
                  version: 1,
                },
                integrationId,
                value: event.fields.issueId,
              }),
            )}`;
      const isLate = Date.parse(at) - Date.parse(event.observedAt) > trigger.lateDelivery.maxAgeMs;
      let dispatchStatus: WorkflowTriggerDispatchStatus = isLate ? "ignored_stale" : "pending";
      let prior: Record<string, unknown> | undefined;
      if (!isLate && trigger.correlation.kind === "subject") {
        prior = db
          .prepare(
            `SELECT id, run_id FROM workflow_trigger_dispatches
             WHERE workflow_id = ? AND trigger_id = ? AND correlation_kind = 'subject'
               AND correlation_key = ? AND status IN ('pending', 'leased', 'started')
             ORDER BY created_at, id LIMIT 1`,
          )
          .get(route.workflow_id, trigger.id, correlationKey) as
          | Record<string, unknown>
          | undefined;
        if (prior) dispatchStatus = "ignored_active_subject";
      }
      db.prepare(
        `INSERT INTO workflow_trigger_dispatches
         (id, receipt_id, workflow_id, workflow_version, workflow_digest, trigger_id,
          trigger_json, inputs_json, runtime_policy_json, correlation_kind, correlation_key,
          status, prior_dispatch_id, prior_run_id, run_id, attempts, available_at,
          created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      ).run(
        dispatchId,
        receiptId,
        route.workflow_id,
        route.workflow_version,
        route.workflow_digest,
        trigger.id,
        canonicalWorkflowJson(trigger),
        canonicalWorkflowJson(inputs),
        canonicalWorkflowJson(trigger.runtimePolicy),
        trigger.correlation.kind,
        correlationKey,
        dispatchStatus,
        prior ? prior.id : null,
        prior ? prior.run_id : null,
        runId,
        at,
        at,
        at,
      );
      const decision: WorkflowHeraldInboxDecision = "dispatched";
      const inbox = insertInbox({
        event,
        id: inboxId,
        semanticFact,
        normalizedDigest,
        factDigest,
        authoritySnapshot,
        decision,
        receiptId,
        dispatchIds: [dispatchId],
        at,
      });
      recordSettlement({ event, lease, inboxId, outcome: decision, at });
      return resultFor({
        outcome: decision,
        inbox,
        integrationId,
        deliveryId,
        duplicateDelivery: false,
        duplicateFact: false,
      });
    });
  };

  return { admitVerifiedGitHubIssueOpened, readInbox };
}

export type WorkflowHeraldAdmissionStore = ReturnType<typeof createWorkflowHeraldAdmissionStore>;
