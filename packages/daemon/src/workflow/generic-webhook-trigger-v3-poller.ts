import { randomUUID } from "node:crypto";
import { canonicalWorkflowJson, type HeraldConsumerSourceConfig } from "@agent-canvas/shared";
import type {
  GenericWebhookAdmissionMessage,
  GenericWebhookAssertion,
  GenericWebhookClaim,
  GenericWebhookConsumerContext,
  GenericWebhookQueueIdentity,
} from "@agent-canvas/shared";
import {
  HeraldConsumerClient,
  HeraldConsumerClientError,
  type HeraldV3Lease,
  type HeraldV3PollItem,
} from "./herald-consumer-client";
import type { GenericWebhookTriggerService } from "./generic-webhook-trigger-v3";

type Database = {
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): unknown;
  };
};

type SourceRow = Record<string, unknown>;

export type GenericWebhookTriggerV3PollerOptions = {
  db: Database;
  service: GenericWebhookTriggerService;
  localHostId: string;
  lifecycleSecret: Uint8Array | string;
  resolveCredential: (credentialRef: string) => Promise<string> | string;
  now?: () => number;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
};

export type GenericWebhookTriggerV3PollerStatus = {
  running: boolean;
  sources: number;
  activeSources: number;
  lastPollAt?: string;
  lastError?: string;
  backoffUntil?: string;
  pendingDeliveries: number;
  nextAttemptAt?: string;
  configRevisions: readonly { sourceId: string; revision: number }[];
};

function text(row: SourceRow, key: string): string {
  return String(row[key] ?? "");
}

function sourceConfig(row: SourceRow): HeraldConsumerSourceConfig | undefined {
  if (!text(row, "consumer_data_url") || !text(row, "consumer_credential_ref")) return undefined;
  try {
    const pins = JSON.parse(text(row, "pinned_assertion_keys_json")) as unknown;
    if (!Array.isArray(pins) || pins.length === 0) return undefined;
    const pinnedRingRevision = Number(row.pinned_ring_revision);
    if (!Number.isSafeInteger(pinnedRingRevision) || pinnedRingRevision < 1) return undefined;
    if (
      pins.some(
        (pin) =>
          typeof pin !== "object" ||
          pin === null ||
          Array.isArray(pin) ||
          typeof (pin as Record<string, unknown>).kid !== "string" ||
          typeof (pin as Record<string, unknown>).keyVersion !== "number" ||
          !Number.isSafeInteger((pin as Record<string, unknown>).keyVersion) ||
          Number((pin as Record<string, unknown>).keyVersion) < 1 ||
          typeof (pin as Record<string, unknown>).publicKey !== "string" ||
          ((pin as Record<string, unknown>).ringRevision !== undefined &&
            (!Number.isSafeInteger((pin as Record<string, unknown>).ringRevision) ||
              Number((pin as Record<string, unknown>).ringRevision) < 1)),
      )
    )
      return undefined;
    return {
      dataUrl: text(row, "consumer_data_url"),
      credentialRef: text(row, "consumer_credential_ref"),
      pinnedServiceInstanceId: text(row, "pinned_service_instance_id"),
      pinnedAudience: text(row, "pinned_audience"),
      pinnedRingRevision,
      pinnedAssertionKeys: pins as HeraldConsumerSourceConfig["pinnedAssertionKeys"],
    };
  } catch {
    return undefined;
  }
}

function sourceQueue(row: SourceRow): GenericWebhookQueueIdentity {
  return {
    service_instance_id: text(row, "herald_service_id"),
    customer_id: text(row, "customer_id"),
    endpoint_id: text(row, "endpoint_name"),
    incarnation: text(row, "endpoint_incarnation"),
  };
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Herald v3 assertion contains a non-object value.");
  return value as Record<string, unknown>;
}

function number(value: unknown, path: string): number {
  if (typeof value === "string" && !/^(?:0|[1-9][0-9]*)$/u.test(value))
    throw new Error(`${path} is not canonical integer text.`);
  const parsed = typeof value === "string" ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isSafeInteger(parsed) || parsed < 0)
    throw new Error(`${path} is not a safe integer.`);
  return parsed;
}

function string(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${path} is invalid.`);
  return value;
}

function operationId(): string {
  return randomUUID();
}

export function heraldV3HeartbeatExtensionSeconds(
  leasedUntil: number,
  currentTime: number,
): number | undefined {
  const remaining = leasedUntil - currentTime;
  if (remaining <= 0 || remaining >= 3600) return undefined;
  return Math.max(60, remaining + 1);
}

function assertionFor(item: HeraldV3PollItem): GenericWebhookAssertion {
  const assertion = record(item.assertion);
  if (
    assertion.object !== "herald_ingress_assertion" ||
    assertion.version !== 2 ||
    assertion.alg !== "Ed25519" ||
    typeof assertion.payload !== "object" ||
    assertion.payload === null ||
    Array.isArray(assertion.payload) ||
    typeof assertion.signature !== "string"
  )
    throw new Error("Herald v3 assertion envelope is invalid.");
  return assertion as unknown as GenericWebhookAssertion;
}

export function admissionFrom(
  item: HeraldV3PollItem,
  lease: HeraldV3Lease,
): GenericWebhookAdmissionMessage {
  const assertion = assertionFor(item);
  const payload = record(assertion.payload);
  const q = record(payload.q);
  const signedContext = record(payload.consumer_context);
  const signedPolicy = record(payload.policy);
  if (canonicalWorkflowJson(signedContext) !== canonicalWorkflowJson(item.consumerContext))
    throw new Error("Herald v3 consumer context differs from the signed assertion.");
  if (signedPolicy.digest !== item.policyDigest)
    throw new Error("Herald v3 policy digest differs from the signed assertion.");
  if (
    !Array.isArray(payload.claims) ||
    canonicalWorkflowJson(payload.claims) !== canonicalWorkflowJson(item.claims)
  )
    throw new Error("Herald v3 claims differ from the signed assertion.");
  const context = signedContext as GenericWebhookConsumerContext;
  const times = record(payload.times);
  const body = Buffer.from(item.body, "base64url");
  if (body.toString("base64url") !== item.body || body.byteLength !== item.bodyLength)
    throw new Error("Herald v3 body is not canonical or has the wrong length.");
  record(payload.transport);
  const claims = (
    Array.isArray(payload.claims) ? payload.claims : item.claims
  ) as readonly GenericWebhookClaim[];
  return {
    object: "herald_message",
    version: 3,
    q: {
      service_instance_id: string(q.service_instance_id, "assertion.q.service_instance_id"),
      customer_id: string(q.customer_id, "assertion.q.customer_id"),
      endpoint_id: string(q.endpoint_id, "assertion.q.endpoint_id"),
      incarnation: string(q.incarnation, "assertion.q.incarnation"),
    },
    message_id: item.messageId as `msg_${string}`,
    transport_id: item.transportId as `trn_${string}`,
    fingerprint: `fp_${item.bodySha256.slice("sha256:".length)}`,
    received_at: number(times.received_at ?? payload.issued_at, "received_at"),
    received_at_ns: String(
      times.received_at_ns ?? `${times.received_at ?? payload.issued_at}000000000`,
    ),
    body,
    body_sha256: item.bodySha256 as `sha256:${string}`,
    body_length: item.bodyLength,
    headers: item.headers,
    headers_sha256: item.headersSha256 as `sha256:${string}`,
    release_digest: item.releaseDigest as `sha256:${string}`,
    consumer_context: context,
    claims,
    claims_digest: item.claimsDigest as `sha256:${string}`,
    assertion,
    lease: {
      lease_id: lease.leaseId,
      lease_epoch: lease.leaseEpoch,
      leased_until: lease.leasedUntil,
    },
    retention_expires_at: item.retentionExpiresAt,
    policy_digest: string(signedPolicy.digest, "assertion.policy.digest") as `sha256:${string}`,
  };
}

export function createGenericWebhookTriggerV3Poller(options: GenericWebhookTriggerV3PollerOptions) {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const clients = new Map<string, { key: string; client: HeraldConsumerClient }>();
  const leases = new Map<
    string,
    { client: HeraldConsumerClient; lease: HeraldV3Lease; leaseOwner: string }
  >();
  let running = false;
  let lastPollAt: string | undefined;
  let lastError: string | undefined;
  let backoffUntil: number | undefined;
  const failures = new Map<string, { count: number; until: number }>();
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  const sourceRows = () =>
    options.db
      .prepare("SELECT * FROM workflow_herald_sources WHERE host_id = ? ORDER BY id")
      .all(options.localHostId) as SourceRow[];

  const clientFor = (row: SourceRow, config: HeraldConsumerSourceConfig) => {
    const id = text(row, "id");
    const key = canonicalWorkflowJson({
      sourceRevision: Number(row.revision),
      dataUrl: config.dataUrl,
      endpoint: text(row, "endpoint_name"),
      credentialRef: config.credentialRef,
      pins: config.pinnedAssertionKeys,
    });
    const existing = clients.get(id);
    if (existing?.key === key) return existing.client;
    const client = new HeraldConsumerClient({
      dataUrl: config.dataUrl,
      endpointName: text(row, "endpoint_name"),
      credentialRef: config.credentialRef,
      resolveCredential: options.resolveCredential,
      fetchImpl: options.fetchImpl,
    });
    clients.set(id, { key, client });
    return client;
  };

  const hydrateLeases = () => {
    const rows = options.db
      .prepare(
        "SELECT d.message_id, d.lease_id, d.lease_epoch, d.leased_until, s.*, s.id AS source_id FROM canvas_trigger_dispatch_deliveries d JOIN canvas_trigger_inbox i ON i.message_id = d.message_id JOIN workflow_herald_sources s ON s.id = i.source_id WHERE d.state IN ('pending', 'uncertain') AND s.host_id = ?",
      )
      .all(options.localHostId) as SourceRow[];
    for (const row of rows) {
      const config = sourceConfig(row);
      if (!config) continue;
      leases.set(String(row.message_id), {
        client: clientFor(row, config),
        lease: {
          leaseId: text(row, "lease_id"),
          leaseEpoch: text(row, "lease_epoch"),
          leasedUntil: Number(row.leased_until),
          operationId: text(row, "lease_operation_id") || undefined,
        },
        leaseOwner: sourceQueue(row).service_instance_id,
      });
    }
  };

  const leaseFor = (input: { message_id: string; lease_id: string; lease_epoch: string }) => {
    const known = leases.get(input.message_id);
    if (known) return known;
    const row = options.db
      .prepare(
        "SELECT d.message_id, d.lease_id, d.lease_epoch, d.leased_until, s.*, s.id AS source_id FROM canvas_trigger_dispatch_deliveries d JOIN canvas_trigger_inbox i ON i.message_id = d.message_id JOIN workflow_herald_sources s ON s.id = i.source_id WHERE d.message_id = ? AND s.host_id = ?",
      )
      .get(input.message_id, options.localHostId) as SourceRow | undefined;
    const config = row && sourceConfig(row);
    if (!row || !config) return undefined;
    const recovered = {
      client: clientFor(row, config),
      lease: {
        leaseId: input.lease_id,
        leaseEpoch: input.lease_epoch,
        leasedUntil: Number(row.leased_until),
      },
      leaseOwner: sourceQueue(row).service_instance_id,
    };
    leases.set(input.message_id, recovered);
    return recovered;
  };

  const settle = async (input: {
    message_id: string;
    lease_id: string;
    lease_epoch: string;
    outcome: "ack" | "retry" | "quarantine";
  }) => {
    const known = leaseFor(input);
    if (!known) return { durable: false };
    const row = options.db
      .prepare(
        "SELECT settlement_operation_id FROM canvas_trigger_dispatch_deliveries WHERE message_id = ?",
      )
      .get(input.message_id) as { settlement_operation_id?: string } | undefined;
    const settlementOperationId = row?.settlement_operation_id || operationId();
    options.db
      .prepare(
        "UPDATE canvas_trigger_dispatch_deliveries SET settlement_operation_id = ?, updated_at = CURRENT_TIMESTAMP WHERE message_id = ?",
      )
      .run(settlementOperationId, input.message_id);
    const result = await known.client.settleV3(
      input.message_id,
      {
        leaseId: input.lease_id,
        leaseEpoch: input.lease_epoch,
        leasedUntil: 0,
      },
      input.outcome,
      settlementOperationId,
    );
    leases.delete(input.message_id);
    if (result.durable)
      options.db
        .prepare("DELETE FROM canvas_trigger_consumer_leases WHERE message_id = ?")
        .run(input.message_id);
    return { durable: result.durable };
  };

  const heartbeat = async () => {
    for (const [messageId, current] of leases) {
      try {
        const extendSeconds = heraldV3HeartbeatExtensionSeconds(current.lease.leasedUntil, now());
        if (extendSeconds === undefined) continue;
        const row = options.db
          .prepare(
            "SELECT heartbeat_operation_id, heartbeat_extend_seconds FROM canvas_trigger_dispatch_deliveries WHERE message_id = ?",
          )
          .get(messageId) as
          | { heartbeat_operation_id?: string; heartbeat_extend_seconds?: number }
          | undefined;
        const heartbeatOperationId = row?.heartbeat_operation_id || operationId();
        const persistedExtendSeconds = Number(row?.heartbeat_extend_seconds);
        const extend =
          row?.heartbeat_operation_id && Number.isSafeInteger(persistedExtendSeconds)
            ? persistedExtendSeconds
            : extendSeconds;
        options.db
          .prepare(
            "UPDATE canvas_trigger_dispatch_deliveries SET heartbeat_operation_id = ?, heartbeat_extend_seconds = ?, updated_at = CURRENT_TIMESTAMP WHERE message_id = ?",
          )
          .run(heartbeatOperationId, extend, messageId);
        const next = await current.client.heartbeatV3(
          messageId,
          current.lease,
          extend,
          heartbeatOperationId,
        );
        current.lease = next;
        options.db
          .prepare(
            "UPDATE canvas_trigger_dispatch_deliveries SET heartbeat_operation_id = NULL, heartbeat_extend_seconds = NULL, updated_at = CURRENT_TIMESTAMP WHERE message_id = ?",
          )
          .run(messageId);
        options.service.store.renewDeliveryLease({
          message_id: messageId,
          lease_id: next.leaseId,
          lease_owner: current.leaseOwner,
          lease_epoch: next.leaseEpoch,
          leased_until: next.leasedUntil,
        });
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
  };

  const persistFreshLease = (
    row: SourceRow,
    config: HeraldConsumerSourceConfig,
    lease: HeraldV3Lease,
  ) => {
    const queue = sourceQueue(row);
    const dispatch = {
      dispatch_id: text(row, "dispatch_id"),
      message_id: text(row, "message_id"),
      release_digest: text(row, "release_digest"),
      semantic_fact_id: text(row, "dispatch_semantic_fact_id"),
      authorization_scope_id: text(row, "dispatch_authorization_scope_id"),
      replay_generation: Number(row.dispatch_replay_generation),
      lease_id: lease.leaseId,
      lease_owner: queue.service_instance_id,
      lease_epoch: lease.leaseEpoch,
      leased_until: lease.leasedUntil,
      settlement_intent: JSON.parse(text(row, "dispatch_settlement_intent_json") || "{}"),
    };
    options.service.store.reserveDispatch(dispatch as never);
    options.db
      .prepare(
        "UPDATE canvas_trigger_dispatch_deliveries SET lease_operation_id = ?, heartbeat_operation_id = NULL, settlement_operation_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE message_id = ?",
      )
      .run(lease.operationId ?? null, dispatch.message_id);
    options.db
      .prepare(
        "UPDATE canvas_trigger_consumer_leases SET lease_id = ?, lease_epoch = ?, leased_until = ?, state = 'admitted', updated_at = CURRENT_TIMESTAMP WHERE message_id = ?",
      )
      .run(lease.leaseId, lease.leaseEpoch, lease.leasedUntil, dispatch.message_id);
    leases.set(dispatch.message_id, {
      client: clientFor(row, config),
      lease,
      leaseOwner: queue.service_instance_id,
    });
  };

  const reconcileExpiredDeliveries = async () => {
    const rows = options.db
      .prepare(
        "SELECT d.*, i.source_id, s.*, x.semantic_fact_id AS dispatch_semantic_fact_id, x.authorization_scope_id AS dispatch_authorization_scope_id, x.replay_generation AS dispatch_replay_generation, x.settlement_intent_json AS dispatch_settlement_intent_json FROM canvas_trigger_dispatch_deliveries d JOIN canvas_trigger_inbox i ON i.message_id = d.message_id JOIN workflow_herald_sources s ON s.id = i.source_id JOIN canvas_trigger_dispatches x ON x.dispatch_id = d.dispatch_id WHERE d.state IN ('pending', 'uncertain') AND d.leased_until <= ? AND s.host_id = ? ORDER BY d.updated_at",
      )
      .all(now(), options.localHostId) as SourceRow[];
    for (const row of rows) {
      const config = sourceConfig(row);
      if (!config) continue;
      const client = clientFor(row, config);
      const messageId = text(row, "message_id");
      const oldLease: HeraldV3Lease = {
        leaseId: text(row, "lease_id"),
        leaseEpoch: text(row, "lease_epoch"),
        leasedUntil: Number(row.leased_until),
      };
      const settlementOperationId = text(row, "settlement_operation_id") || operationId();
      options.db
        .prepare(
          "UPDATE canvas_trigger_dispatch_deliveries SET settlement_operation_id = ?, updated_at = CURRENT_TIMESTAMP WHERE message_id = ?",
        )
        .run(settlementOperationId, messageId);
      let remoteAck = false;
      try {
        remoteAck = (await client.settleV3(messageId, oldLease, "ack", settlementOperationId))
          .durable;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      if (remoteAck) {
        try {
          options.service.store.recordRemoteSettlement({
            message_id: messageId,
            dispatch_id: text(row, "dispatch_id"),
            lease_id: oldLease.leaseId,
            lease_owner: text(row, "lease_owner"),
            lease_epoch: oldLease.leaseEpoch,
            operation_id: settlementOperationId,
            diagnostic: "Remote Herald ACK was reconciled after local lease expiry.",
          });
          leases.delete(messageId);
          options.db
            .prepare("DELETE FROM canvas_trigger_consumer_leases WHERE message_id = ?")
            .run(messageId);
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
        }
        continue;
      }
      try {
        const consumerId = `consumer_${options.localHostId
          .toLowerCase()
          .replace(/[^a-z0-9_-]/gu, "-")
          .slice(0, 63)}`;
        const staged = options.db
          .prepare(
            "SELECT lease_operation_id, state FROM canvas_trigger_consumer_leases WHERE message_id = ?",
          )
          .get(messageId) as SourceRow | undefined;
        const freshOperationId =
          staged?.state === "acquiring" ? text(staged, "lease_operation_id") : operationId();
        if (staged) {
          options.db
            .prepare(
              "UPDATE canvas_trigger_consumer_leases SET consumer_id = ?, lease_operation_id = ?, lease_id = NULL, lease_epoch = NULL, leased_until = NULL, state = 'acquiring', updated_at = CURRENT_TIMESTAMP WHERE message_id = ?",
            )
            .run(consumerId, freshOperationId, messageId);
        } else {
          options.db
            .prepare(
              "INSERT INTO canvas_trigger_consumer_leases (message_id, source_id, consumer_id, lease_operation_id, item_json, state, updated_at) VALUES (?, ?, ?, ?, '{}', 'acquiring', CURRENT_TIMESTAMP)",
            )
            .run(messageId, text(row, "source_id"), consumerId, freshOperationId);
        }
        const fresh = await client.leaseV3(messageId, consumerId, freshOperationId);
        persistFreshLease(row, config, fresh);
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
  };

  const processItem = async (
    row: SourceRow,
    config: HeraldConsumerSourceConfig,
    item: HeraldV3PollItem,
    lease: HeraldV3Lease,
    client: HeraldConsumerClient,
  ) => {
    let admissionCompleted = false;
    let settlementAttempted = false;
    try {
      const assertion = assertionFor(item);
      const payload = record(assertion.payload);
      const keyId = string(payload.kid, "assertion.kid");
      const pin = config.pinnedAssertionKeys.find((candidate) => candidate.kid === keyId);
      if (!pin) throw new Error("Herald assertion key is not operator-pinned.");
      const keyVersion = string(payload.key_version, "assertion.key_version");
      const ringRevision = string(payload.ring_revision, "assertion.ring_revision");
      if (
        keyVersion !== String(pin.keyVersion) ||
        ringRevision !== String(pin.ringRevision ?? config.pinnedRingRevision)
      )
        throw new Error("Herald assertion key version or ring history is not pinned.");
      const message = admissionFrom(item, lease);
      const lifecycle = options.service.store.getLifecycle(message.release_digest);
      const result = options.service.admit({
        message,
        expectedQueue: sourceQueue(row),
        expectedAudience: config.pinnedAudience,
        publicKey: pin.publicKey,
        expectedKey: {
          kid: pin.kid,
          key_version: keyVersion,
          ring_revision: ringRevision,
        },
        lifecycleSecret: options.lifecycleSecret,
        currentAuthorizationRevision: lifecycle?.authorization_revision ?? 0,
        now: now(),
      });
      admissionCompleted = true;
      options.db
        .prepare(
          "UPDATE canvas_trigger_dispatch_deliveries SET lease_operation_id = ?, updated_at = CURRENT_TIMESTAMP WHERE message_id = ?",
        )
        .run(lease.operationId ?? null, item.messageId);
      options.db
        .prepare(
          "UPDATE canvas_trigger_consumer_leases SET state = 'admitted', updated_at = CURRENT_TIMESTAMP WHERE message_id = ?",
        )
        .run(item.messageId);
      if (result.outcome === "quarantined" || result.outcome === "ignored") {
        settlementAttempted = true;
        const settlement = await client.settleV3(item.messageId, lease, "quarantine");
        leases.delete(item.messageId);
        if (settlement.durable)
          options.db
            .prepare("DELETE FROM canvas_trigger_consumer_leases WHERE message_id = ?")
            .run(item.messageId);
      }
    } catch (error) {
      const admissionDiagnostic = error instanceof Error ? error.message : String(error);
      lastError = admissionDiagnostic;
      const priorQuarantine = options.db
        .prepare("SELECT 1 FROM canvas_trigger_quarantines WHERE message_id = ? LIMIT 1")
        .get(item.messageId);
      if (!admissionCompleted && !priorQuarantine) {
        try {
          options.service.store.quarantine({
            message_id: item.messageId,
            release_digest: item.releaseDigest,
            reason: "admission_failed",
            diagnostic: admissionDiagnostic,
            evidence: item.assertion,
          });
        } catch (quarantineError) {
          lastError = `${admissionDiagnostic}; local quarantine failed: ${quarantineError instanceof Error ? quarantineError.message : String(quarantineError)}`;
        }
      }
      if (!settlementAttempted) {
        try {
          // Once a leased item has crossed the Canvas boundary, malformed or
          // mismatched evidence is poison for this release and must not be
          // retried as if it were a transient provider outage.
          settlementAttempted = true;
          const settlement = await client.settleV3(item.messageId, lease, "quarantine");
          leases.delete(item.messageId);
          if (settlement.durable)
            options.db
              .prepare("DELETE FROM canvas_trigger_consumer_leases WHERE message_id = ?")
              .run(item.messageId);
        } catch (settleError) {
          lastError = `${lastError}; Herald quarantine settlement failed: ${settleError instanceof Error ? settleError.message : String(settleError)}`;
          if (
            settleError instanceof HeraldConsumerClientError &&
            settleError.providerCode === "already_settled"
          ) {
            leases.delete(item.messageId);
            options.db
              .prepare("DELETE FROM canvas_trigger_consumer_leases WHERE message_id = ?")
              .run(item.messageId);
          }
        }
      }
    }
  };

  const pollSource = async (row: SourceRow, config: HeraldConsumerSourceConfig) => {
    const client = clientFor(row, config);
    const polled = await client.pollV3();
    for (const item of polled.items) {
      const consumerId = `consumer_${options.localHostId
        .toLowerCase()
        .replace(/[^a-z0-9_-]/gu, "-")
        .slice(0, 63)}`;
      const existing = options.db
        .prepare(
          "SELECT lease_operation_id, lease_id, lease_epoch, leased_until, item_json, state FROM canvas_trigger_consumer_leases WHERE message_id = ? AND source_id = ?",
        )
        .get(item.messageId, text(row, "id")) as SourceRow | undefined;
      const priorQuarantine = options.db
        .prepare("SELECT 1 FROM canvas_trigger_quarantines WHERE message_id = ? LIMIT 1")
        .get(item.messageId);
      if (!existing && priorQuarantine) continue;
      if (existing?.state === "admitted") continue;
      if (existing?.state === "leased") {
        if (text(existing, "item_json") !== canonicalWorkflowJson(item))
          throw new Error("Herald v3 lease staging record differs from the polled item.");
      }
      const leaseOperationId = existing
        ? text(existing, "lease_operation_id") || operationId()
        : operationId();
      if (!existing) {
        options.db
          .prepare(
            "INSERT INTO canvas_trigger_consumer_leases (message_id, source_id, consumer_id, lease_operation_id, item_json, state, updated_at) VALUES (?, ?, ?, ?, ?, 'acquiring', CURRENT_TIMESTAMP)",
          )
          .run(
            item.messageId,
            text(row, "id"),
            consumerId,
            leaseOperationId,
            canonicalWorkflowJson(item),
          );
      }
      const lease =
        existing?.state === "leased"
          ? {
              leaseId: text(existing, "lease_id"),
              leaseEpoch: text(existing, "lease_epoch"),
              leasedUntil: Number(existing.leased_until),
              operationId: leaseOperationId,
            }
          : await client.leaseV3(item.messageId, consumerId, leaseOperationId);
      options.db
        .prepare(
          "UPDATE canvas_trigger_consumer_leases SET lease_id = ?, lease_epoch = ?, leased_until = ?, state = 'leased', updated_at = CURRENT_TIMESTAMP WHERE message_id = ?",
        )
        .run(lease.leaseId, lease.leaseEpoch, lease.leasedUntil, item.messageId);
      leases.set(item.messageId, {
        client,
        lease,
        leaseOwner: sourceQueue(row).service_instance_id,
      });
      await processItem(row, config, item, lease, client);
    }
  };

  const replayStagedLeases = async () => {
    const rows = options.db
      .prepare(
        "SELECT l.*, s.* FROM canvas_trigger_consumer_leases l JOIN workflow_herald_sources s ON s.id = l.source_id WHERE l.state IN ('acquiring', 'leased') AND s.host_id = ? AND s.status = 'active' ORDER BY l.updated_at",
      )
      .all(options.localHostId) as SourceRow[];
    for (const row of rows) {
      const config = sourceConfig(row);
      if (!config) continue;
      const client = clientFor(row, config);
      const messageId = text(row, "message_id");
      const consumerId = text(row, "consumer_id");
      const stagedItemIsPlaceholder = text(row, "item_json") === "{}";
      const delivery = stagedItemIsPlaceholder
        ? (options.db
            .prepare(
              "SELECT d.*, x.semantic_fact_id AS dispatch_semantic_fact_id, x.authorization_scope_id AS dispatch_authorization_scope_id, x.replay_generation AS dispatch_replay_generation, x.settlement_intent_json AS dispatch_settlement_intent_json FROM canvas_trigger_dispatch_deliveries d JOIN canvas_trigger_dispatches x ON x.dispatch_id = d.dispatch_id WHERE d.message_id = ?",
            )
            .get(messageId) as SourceRow | undefined)
        : undefined;
      if (stagedItemIsPlaceholder && !delivery) continue;
      if (delivery && Number(delivery.leased_until) <= now()) continue;
      let lease: HeraldV3Lease;
      try {
        if (text(row, "state") === "leased" && Number(row.leased_until) > now()) {
          lease = {
            leaseId: text(row, "lease_id"),
            leaseEpoch: text(row, "lease_epoch"),
            leasedUntil: Number(row.leased_until),
            operationId: text(row, "lease_operation_id"),
          };
        } else {
          const nextOperationId =
            text(row, "state") === "acquiring" ? text(row, "lease_operation_id") : operationId();
          options.db
            .prepare(
              "UPDATE canvas_trigger_consumer_leases SET consumer_id = ?, lease_operation_id = ?, lease_id = NULL, lease_epoch = NULL, leased_until = NULL, state = 'acquiring', updated_at = CURRENT_TIMESTAMP WHERE message_id = ?",
            )
            .run(consumerId, nextOperationId, messageId);
          const staged = await client.leaseV3(messageId, consumerId, nextOperationId);
          lease = staged;
          options.db
            .prepare(
              "UPDATE canvas_trigger_consumer_leases SET lease_id = ?, lease_epoch = ?, leased_until = ?, state = 'leased', updated_at = CURRENT_TIMESTAMP WHERE message_id = ?",
            )
            .run(staged.leaseId, staged.leaseEpoch, staged.leasedUntil, messageId);
        }
        leases.set(messageId, {
          client,
          lease,
          leaseOwner: sourceQueue(row).service_instance_id,
        });
        if (delivery) {
          persistFreshLease({ ...row, ...delivery }, config, lease);
        } else {
          const item = JSON.parse(text(row, "item_json")) as HeraldV3PollItem;
          await processItem(row, config, item, lease, client);
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
  };

  const runOnce = async () => {
    if (running) return 0;
    running = true;
    hydrateLeases();
    heartbeatTimer ??= setInterval(() => void heartbeat(), 15_000);
    let admitted = 0;
    try {
      await replayStagedLeases();
      for (const row of sourceRows()) {
        if (text(row, "status") !== "active") continue;
        const config = sourceConfig(row);
        if (!config) continue;
        const blocked = failures.get(text(row, "id"));
        if (blocked && blocked.until > now()) continue;
        try {
          await pollSource(row, config);
          failures.delete(text(row, "id"));
          backoffUntil = [...failures.values()].sort((a, b) => a.until - b.until)[0]?.until;
          admitted += 1;
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          const sourceId = text(row, "id");
          const count = (failures.get(sourceId)?.count ?? 0) + 1;
          const delay = Math.min(60, 2 ** Math.min(count - 1, 6));
          const until = now() + delay;
          failures.set(sourceId, { count, until });
          backoffUntil = [...failures.values()].sort((a, b) => a.until - b.until)[0]?.until;
        }
      }
      await reconcileExpiredDeliveries();
      await options.service.processAvailable();
      lastPollAt = new Date().toISOString();
      return admitted;
    } finally {
      running = false;
    }
  };

  const status = (): GenericWebhookTriggerV3PollerStatus => ({
    running,
    sources: sourceRows().length,
    activeSources: sourceRows().filter(
      (row) => text(row, "status") === "active" && sourceConfig(row),
    ).length,
    ...(lastPollAt ? { lastPollAt } : {}),
    ...(lastError ? { lastError } : {}),
    ...(backoffUntil && backoffUntil > now()
      ? { backoffUntil: new Date(backoffUntil * 1000).toISOString() }
      : {}),
    pendingDeliveries: Number(
      (
        options.db
          .prepare(
            "SELECT COUNT(*) AS count FROM canvas_trigger_dispatch_deliveries WHERE state IN ('pending', 'uncertain')",
          )
          .get() as { count?: number } | undefined
      )?.count ?? 0,
    ),
    ...(backoffUntil && backoffUntil > now()
      ? { nextAttemptAt: new Date(backoffUntil * 1000).toISOString() }
      : {}),
    configRevisions: sourceRows().map((row) => ({
      sourceId: text(row, "id"),
      revision: Number(row.revision),
    })),
  });

  const stop = () => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  };

  const repair = async () => {
    clients.clear();
    failures.clear();
    backoffUntil = undefined;
    lastError = undefined;
    const processed = await runOnce();
    return { repaired: true, processed, status: status() };
  };

  return { runOnce, status, stop, settle, repair };
}

export type GenericWebhookTriggerV3Poller = ReturnType<typeof createGenericWebhookTriggerV3Poller>;
