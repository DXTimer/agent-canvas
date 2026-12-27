import { createHash, randomUUID } from "node:crypto";
import type {
  AdmitVerifiedHeraldGitHubIssueOpenedInput,
  HeraldQueueIdentity,
  WorkflowExternalEventIngressAuthority,
} from "@agent-canvas/shared";
import { now as systemNow } from "../system/ids";
import {
  createWorkflowHeraldAdmissionStore,
  type WorkflowHeraldAdmissionDatabase,
} from "./herald-trigger-admission";
import {
  HeraldConsumerClient,
  HeraldConsumerClientError,
  validateHeraldAssertionKeySet,
  type HeraldAssertionKeyResponse,
} from "./herald-consumer-client";
import {
  HeraldVerificationError,
  verifyHeraldV7Message,
  type HeraldLeasedMessage,
  type HeraldVerificationContext,
} from "./herald-v7-verifier";

const POLLER_LEASE_MS = 120_000;
const POLLER_HEARTBEAT_MS = 30_000;
const MAX_HEARTBEAT_EXTENSION_MS = 5 * 60_000;
const KEY_STATUS_MAX_AGE_MS = 60_000;
const MAX_DIAGNOSTIC = 1000;

export function isHeraldAssertionKeyStatusFresh(observedAtMs: number, nowMs: number): boolean {
  const ageMs = nowMs - observedAtMs;
  return ageMs >= 0 && ageMs <= KEY_STATUS_MAX_AGE_MS;
}

export type HeraldTriggerWorkerDatabase = WorkflowHeraldAdmissionDatabase & {
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): unknown;
  };
  readonly inTransaction: boolean;
};

export type HeraldTriggerWorkerOptions = {
  db: HeraldTriggerWorkerDatabase;
  localHostId: string;
  owner?: string;
  now?: () => string;
  nowMs?: () => number;
  resolveCredential: (credentialRef: string) => Promise<string> | string;
  createClient?: (source: HeraldSourceRow) => HeraldConsumerClient;
};

type HeraldSourceRow = {
  id: string;
  integration_id: string;
  integration_definition_id: string;
  integration_definition_version: number;
  herald_service_id: string;
  customer_id: string;
  endpoint_name: string;
  endpoint_incarnation: string;
  q: string;
  repository_id: string;
  audience: string;
  host_id: string;
  owner_epoch: number;
  revision: number;
  authorization_binding_id: string;
  authorization_binding_revision: number;
  authorization_binding_digest: string;
  authorization_status: "active" | "revoked" | "missing";
  status: "active" | "disabled";
  consumer_data_url: string | null;
  consumer_credential_ref: string | null;
  pinned_service_instance_id: string | null;
  pinned_audience: string | null;
  pinned_ring_revision: number | null;
  pinned_assertion_keys_json: string;
};

type Lease = {
  q: string;
  sourceId: string;
  ownerEpoch: number;
  generation: number;
  owner: string;
  expiresAt: string;
};

type KeyCache = {
  fetchedAtMs: number;
  response: HeraldAssertionKeyResponse;
};

export type HeraldTriggerWorkerOutcome =
  | "idle"
  | "admitted"
  | "ignored_disabled"
  | "duplicate"
  | "quarantined"
  | "deferred"
  | "lease_lost";

export type HeraldTriggerWorkerStatus = {
  owner: string;
  sources: number;
  configured: number;
  keyCacheEntries: number;
  pendingSettlements: number;
};

function row<T>(value: unknown): T {
  return value as T;
}

function sha256(value: Uint8Array): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function parseJson<T>(value: string, label: string): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    throw new Error(`Herald ${label} configuration is invalid.`);
  }
}

function queueFromSource(source: HeraldSourceRow): HeraldQueueIdentity {
  return {
    serviceInstanceId: source.herald_service_id,
    customerId: source.customer_id,
    endpointName: source.endpoint_name,
    incarnation: source.endpoint_incarnation,
  };
}

function redactError(error: unknown): string {
  if (error instanceof HeraldVerificationError) return `verification_${error.code}`;
  if (error instanceof HeraldConsumerClientError) return `transport_${error.kind}`;
  return "worker_error";
}

function decodeBoundedBodyEvidence(bodyBase64: string): Uint8Array | undefined {
  if (
    typeof bodyBase64 !== "string" ||
    bodyBase64.length === 0 ||
    bodyBase64.length > Math.ceil((1024 * 1024 * 4) / 3) + 4 ||
    !/^[A-Za-z0-9+/]*={0,2}$/u.test(bodyBase64) ||
    bodyBase64.length % 4 !== 0
  )
    return undefined;
  const decoded = Buffer.from(bodyBase64, "base64");
  if (decoded.byteLength > 1024 * 1024 || decoded.toString("base64") !== bodyBase64)
    return undefined;
  return decoded;
}

export function assertHeraldAckDurability(db: HeraldTriggerWorkerDatabase): void {
  const journal = row<{ journal_mode?: string }>(db.prepare("PRAGMA journal_mode").get());
  const synchronous = row<{ synchronous?: number }>(db.prepare("PRAGMA synchronous").get());
  if (
    String(journal?.journal_mode ?? "").toLowerCase() !== "wal" ||
    Number(synchronous?.synchronous ?? 0) < 2
  ) {
    throw new Error("Herald ACKs require WAL journaling and SQLite synchronous=FULL.");
  }
}

export function createWorkflowHeraldTriggerWorker(options: HeraldTriggerWorkerOptions) {
  const now = options.now ?? systemNow;
  const nowMs = options.nowMs ?? (() => Date.now());
  const owner = options.owner ?? `herald-poller:${randomUUID()}`;
  const admission = createWorkflowHeraldAdmissionStore({ db: options.db, now });
  const keyCache = new Map<string, KeyCache>();
  const clients = new Map<string, HeraldConsumerClient>();
  const clientFingerprints = new Map<string, string>();
  const backoff = new Map<string, { failures: number; untilMs: number }>();
  const deferSource = (sourceId: string) => {
    const previous = backoff.get(sourceId) ?? { failures: 0, untilMs: 0 };
    const failures = Math.min(previous.failures + 1, 5);
    const ceiling = Math.min(30_000, 1_000 * 2 ** failures);
    backoff.set(sourceId, {
      failures,
      untilMs: nowMs() + Math.floor(ceiling * (0.5 + Math.random())),
    });
  };
  const clearSourceBackoff = (sourceId: string) => backoff.delete(sourceId);

  const sourceTransportFingerprint = (source: HeraldSourceRow) =>
    JSON.stringify({
      q: source.q,
      revision: source.revision,
      ownerEpoch: source.owner_epoch,
      endpointIncarnation: source.endpoint_incarnation,
      dataUrl: source.consumer_data_url,
      credentialRef: source.consumer_credential_ref,
      pinnedServiceInstanceId: source.pinned_service_instance_id,
      pinnedAudience: source.pinned_audience,
      pinnedRingRevision: source.pinned_ring_revision,
      pinnedAssertionKeys: source.pinned_assertion_keys_json,
    });

  const sources = (): HeraldSourceRow[] =>
    options.db
      .prepare("SELECT * FROM workflow_herald_sources WHERE host_id = ? ORDER BY id")
      .all(options.localHostId) as HeraldSourceRow[];

  const clientFor = (source: HeraldSourceRow): HeraldConsumerClient | undefined => {
    const fingerprint = sourceTransportFingerprint(source);
    if (clientFingerprints.get(source.id) !== fingerprint) {
      clients.delete(source.id);
      keyCache.delete(source.id);
      clientFingerprints.delete(source.id);
    }
    if (
      !source.consumer_data_url ||
      !source.consumer_credential_ref ||
      !source.pinned_service_instance_id ||
      !source.pinned_audience ||
      !source.pinned_ring_revision
    )
      return undefined;
    const existing = clients.get(source.id);
    if (existing) return existing;
    const client =
      options.createClient?.(source) ??
      new HeraldConsumerClient({
        dataUrl: source.consumer_data_url,
        endpointName: source.endpoint_name,
        credentialRef: source.consumer_credential_ref,
        resolveCredential: options.resolveCredential,
      });
    clients.set(source.id, client);
    clientFingerprints.set(source.id, fingerprint);
    return client;
  };

  const claim = (source: HeraldSourceRow): Lease | undefined => {
    const at = now();
    const expiresAt = new Date(nowMs() + POLLER_LEASE_MS).toISOString();
    options.db.exec("BEGIN IMMEDIATE");
    try {
      const currentSource = row<Record<string, unknown> | undefined>(
        options.db
          .prepare("SELECT host_id, owner_epoch, q FROM workflow_herald_sources WHERE id = ?")
          .get(source.id),
      );
      if (
        !currentSource ||
        currentSource.host_id !== options.localHostId ||
        currentSource.q !== source.q ||
        Number(currentSource.owner_epoch) !== source.owner_epoch
      ) {
        options.db.exec("ROLLBACK");
        return undefined;
      }
      const current = row<Record<string, unknown> | undefined>(
        options.db
          .prepare("SELECT * FROM workflow_herald_poller_leases WHERE q = ? AND source_id = ?")
          .get(source.q, source.id),
      );
      if (
        current &&
        (Number(current.owner_epoch) > source.owner_epoch ||
          (Number(current.owner_epoch) === source.owner_epoch &&
            current.host_id !== options.localHostId) ||
          (current.status === "active" &&
            String(current.lease_owner) !== owner &&
            Number(current.owner_epoch) === source.owner_epoch &&
            String(current.lease_expires_at) > at))
      ) {
        options.db.exec("ROLLBACK");
        return undefined;
      }
      const currentOwnedLease = Boolean(
        current &&
        current.host_id === options.localHostId &&
        Number(current.owner_epoch) === source.owner_epoch &&
        current.status === "active" &&
        String(current.lease_owner) === owner &&
        String(current.lease_expires_at) > at,
      );
      const generation = current ? Number(current.generation) + (currentOwnedLease ? 0 : 1) : 1;
      const fence = currentOwnedLease ? String(current!.owner_fence) : randomUUID();
      options.db
        .prepare(
          `INSERT INTO workflow_herald_poller_leases
         (q, source_id, host_id, owner_epoch, generation, owner_fence, lease_owner, lease_expires_at, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
         ON CONFLICT(q) DO UPDATE SET
           host_id = excluded.host_id, owner_epoch = excluded.owner_epoch,
           generation = excluded.generation, owner_fence = excluded.owner_fence,
           lease_owner = excluded.lease_owner, lease_expires_at = excluded.lease_expires_at,
           status = 'active', updated_at = excluded.updated_at`,
        )
        .run(
          source.q,
          source.id,
          options.localHostId,
          source.owner_epoch,
          generation,
          fence,
          owner,
          expiresAt,
          at,
        );
      options.db.exec("COMMIT");
      return {
        q: source.q,
        sourceId: source.id,
        ownerEpoch: source.owner_epoch,
        generation,
        owner,
        expiresAt,
      };
    } catch (error) {
      try {
        options.db.exec("ROLLBACK");
      } catch {
        /* preserve original */
      }
      throw error;
    }
  };

  const leaseIsCurrent = (source: HeraldSourceRow, lease: Lease): boolean => {
    const at = now();
    const currentSource = row<Record<string, unknown> | undefined>(
      options.db
        .prepare("SELECT host_id, owner_epoch, q FROM workflow_herald_sources WHERE id = ?")
        .get(source.id),
    );
    const currentLease = row<Record<string, unknown> | undefined>(
      options.db
        .prepare("SELECT * FROM workflow_herald_poller_leases WHERE q = ? AND source_id = ?")
        .get(source.q, source.id),
    );
    return Boolean(
      currentSource &&
      currentSource.q === source.q &&
      currentSource.host_id === options.localHostId &&
      Number(currentSource.owner_epoch) === source.owner_epoch &&
      currentLease &&
      currentLease.status === "active" &&
      currentLease.host_id === options.localHostId &&
      Number(currentLease.owner_epoch) === lease.ownerEpoch &&
      Number(currentLease.generation) === lease.generation &&
      currentLease.lease_owner === lease.owner &&
      String(currentLease.lease_expires_at) > at,
    );
  };

  const renewLocalLease = (
    source: HeraldSourceRow,
    lease: Lease,
    deadlineMs: number,
    processingDeadlineMs: number,
  ): boolean => {
    const at = now();
    const boundedDeadline = new Date(Math.min(deadlineMs, processingDeadlineMs)).toISOString();
    options.db
      .prepare(
        `UPDATE workflow_herald_poller_leases
         SET lease_expires_at = ?, updated_at = ?
         WHERE q = ? AND source_id = ? AND host_id = ? AND owner_epoch = ?
           AND generation = ? AND lease_owner = ? AND status = 'active'
           AND lease_expires_at > ?`,
      )
      .run(
        boundedDeadline,
        at,
        source.q,
        source.id,
        options.localHostId,
        lease.ownerEpoch,
        lease.generation,
        lease.owner,
        at,
      );
    return leaseIsCurrent(source, lease);
  };

  const readKeys = async (
    source: HeraldSourceRow,
    client: HeraldConsumerClient,
  ): Promise<HeraldVerificationContext> => {
    const pinnedServiceInstanceId = source.pinned_service_instance_id;
    const pinnedAudience = source.pinned_audience;
    const pinnedRingRevision = source.pinned_ring_revision;
    if (!pinnedServiceInstanceId || !pinnedAudience || !pinnedRingRevision)
      throw new HeraldConsumerClientError("invalid", "Herald assertion-key pins are incomplete.");
    const cached = keyCache.get(source.id);
    const currentMs = nowMs();
    let response: HeraldAssertionKeyResponse;
    if (cached && isHeraldAssertionKeyStatusFresh(cached.fetchedAtMs, currentMs)) {
      response = cached.response;
    } else {
      response = await client.assertionKeys();
      keyCache.set(source.id, { fetchedAtMs: nowMs(), response });
    }
    const pins = parseJson<Array<{ kid: string; keyVersion: number; publicKey: string }>>(
      source.pinned_assertion_keys_json,
      "assertion key pins",
    );
    const keys = validateHeraldAssertionKeySet(response, {
      pinnedServiceInstanceId,
      pinnedAudience,
      pinnedRingRevision,
      pinnedAssertionKeys: pins,
    });
    return {
      serviceInstanceId: pinnedServiceInstanceId,
      customerId: source.customer_id,
      endpointName: source.endpoint_name,
      incarnation: source.endpoint_incarnation,
      audience: pinnedAudience,
      ringRevision: pinnedRingRevision,
      keys,
      nowMs: nowMs(),
    };
  };

  const startHeartbeat = (
    source: HeraldSourceRow,
    lease: Lease,
    client: HeraldConsumerClient,
    message: HeraldLeasedMessage,
  ) => {
    const startedAt = nowMs();
    const processingDeadlineMs = startedAt + MAX_HEARTBEAT_EXTENSION_MS;
    let leaseLost = false;
    let lastDeadline = message.leaseExpiresAtMs;
    const beat = async () => {
      if (leaseLost || nowMs() >= processingDeadlineMs) return;
      try {
        const result = await client.heartbeat(
          message,
          Math.min(120, Math.max(1, Math.floor((processingDeadlineMs - nowMs()) / 1000))),
        );
        if (
          result.status !== "accepted" ||
          !result.leaseExpiresAtMs ||
          result.leaseExpiresAtMs <= lastDeadline
        )
          leaseLost = true;
        else if (!renewLocalLease(source, lease, result.leaseExpiresAtMs, processingDeadlineMs))
          leaseLost = true;
        else lastDeadline = result.leaseExpiresAtMs;
      } catch {
        leaseLost = true;
      }
    };
    const timer = setInterval(() => void beat(), POLLER_HEARTBEAT_MS);
    timer.unref?.();
    return {
      hasLost: () => leaseLost || lastDeadline <= nowMs() || !leaseIsCurrent(source, lease),
      stop: () => clearInterval(timer),
    };
  };

  const updateSettlement = (
    source: HeraldSourceRow,
    messageId: string,
    generation: number,
    lease: Lease,
    state: "acked" | "uncertain",
    diagnostic?: string,
  ): boolean => {
    const result = options.db
      .prepare(
        `UPDATE workflow_herald_settlement_attempts
       SET ack_state = ?, diagnostic = COALESCE(?, diagnostic), updated_at = ?, settled_at = CASE WHEN ? = 'acked' THEN ? ELSE settled_at END
       WHERE source_id = ? AND message_id = ? AND generation = ?
         AND EXISTS (
           SELECT 1 FROM workflow_herald_poller_leases p
           WHERE p.q = ? AND p.source_id = ? AND p.host_id = ? AND p.owner_epoch = ?
             AND p.generation = ? AND p.lease_owner = ? AND p.status = 'active'
             AND p.lease_expires_at > ?
         )`,
      )
      .run(
        state,
        diagnostic?.slice(0, MAX_DIAGNOSTIC) ?? null,
        now(),
        state,
        now(),
        source.id,
        messageId,
        generation,
        source.q,
        source.id,
        options.localHostId,
        lease.ownerEpoch,
        lease.generation,
        lease.owner,
        now(),
      );
    return Number((result as { changes?: number }).changes ?? 0) === 1;
  };

  const settleAfterCommit = async (
    source: HeraldSourceRow,
    message: HeraldLeasedMessage,
    lease: Lease,
    client: HeraldConsumerClient,
    heartbeat: { hasLost(): boolean },
  ) => {
    try {
      assertHeraldAckDurability(options.db);
    } catch {
      updateSettlement(
        source,
        message.messageId,
        lease.generation,
        lease,
        "uncertain",
        "ack_durability_unavailable",
      );
      return "uncertain" as const;
    }
    if (heartbeat.hasLost()) {
      updateSettlement(
        source,
        message.messageId,
        lease.generation,
        lease,
        "uncertain",
        "lease_lost_before_ack",
      );
      return "lease_lost" as const;
    }
    if (!leaseIsCurrent(source, lease)) {
      updateSettlement(
        source,
        message.messageId,
        lease.generation,
        lease,
        "uncertain",
        "lease_lost_before_ack",
      );
      return "lease_lost" as const;
    }
    try {
      const result = await client.ack(message);
      const updated = updateSettlement(
        source,
        message.messageId,
        lease.generation,
        lease,
        result.status === "accepted" ? "acked" : "uncertain",
        result.status === "accepted" ? undefined : "stale_ack",
      );
      if (!updated) return "lease_lost" as const;
      return result.status === "accepted" ? ("acked" as const) : ("uncertain" as const);
    } catch (error) {
      updateSettlement(
        source,
        message.messageId,
        lease.generation,
        lease,
        "uncertain",
        redactError(error),
      );
      return "uncertain" as const;
    }
  };

  const quarantine = (
    source: HeraldSourceRow,
    message: HeraldLeasedMessage,
    lease: Lease,
    reason: string,
    diagnostic: string,
    rawBody?: Uint8Array,
  ) => {
    const at = now();
    options.db.exec("BEGIN IMMEDIATE");
    try {
      const current = row<Record<string, unknown> | undefined>(
        options.db
          .prepare("SELECT * FROM workflow_herald_poller_leases WHERE q = ? AND source_id = ?")
          .get(source.q, source.id),
      );
      if (
        !current ||
        current.host_id !== options.localHostId ||
        Number(current.owner_epoch) !== source.owner_epoch ||
        current.status !== "active" ||
        current.lease_owner !== lease.owner ||
        Number(current.generation) !== lease.generation ||
        String(current.lease_expires_at) <= at
      )
        throw new Error("Herald poller lease was lost before quarantine.");
      const currentSource = row<Record<string, unknown> | undefined>(
        options.db
          .prepare("SELECT host_id, owner_epoch, q FROM workflow_herald_sources WHERE id = ?")
          .get(source.id),
      );
      if (
        !currentSource ||
        currentSource.host_id !== options.localHostId ||
        currentSource.q !== source.q ||
        Number(currentSource.owner_epoch) !== source.owner_epoch
      )
        throw new Error("Herald source ownership changed before quarantine.");
      const quarantineId = `workflow-herald-quarantine-${createHash("sha256").update(`${source.q}:${message.messageId}`).digest("hex").slice(0, 32)}`;
      const evidence =
        rawBody && rawBody.byteLength <= 1024 * 1024
          ? Buffer.from(rawBody)
          : decodeBoundedBodyEvidence(message.bodyBase64);
      const raw = evidence ?? null;
      const bodyOmitted = raw ? 0 : 1;
      const bodyOmissionReason = raw ? null : "body_unavailable_before_successful_verification";
      const assertion =
        message.assertion && Buffer.byteLength(message.assertion, "utf8") <= 32 * 1024
          ? Buffer.from(message.assertion)
          : null;
      const rawDigest = raw ? sha256(raw) : null;
      const assertionDigest = assertion ? sha256(assertion) : null;
      options.db
        .prepare(
          `INSERT INTO workflow_herald_quarantines
         (id, source_id, q, message_id, receipt_handle, raw_body, raw_digest, assertion_wire, assertion_digest, body_omitted, body_omission_reason, deliver_count, reason, diagnostic, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(q, message_id) DO NOTHING`,
        )
        .run(
          quarantineId,
          source.id,
          source.q,
          message.messageId,
          Buffer.from(message.receiptHandle),
          raw,
          rawDigest,
          assertion,
          assertionDigest,
          bodyOmitted,
          bodyOmissionReason,
          message.deliverCount,
          reason,
          diagnostic.slice(0, MAX_DIAGNOSTIC),
          at,
        );
      const settlementId = `workflow-herald-settlement-${createHash("sha256").update(`${source.id}:${message.messageId}:${lease.generation}`).digest("hex").slice(0, 32)}`;
      options.db
        .prepare(
          `INSERT INTO workflow_herald_settlement_attempts
         (id, source_id, message_id, inbox_id, receipt_handle, lease_expires_at_ms, deliver_count, generation, poller_lease_owner, owner_host_id, owner_epoch, ack_state, admission_outcome, diagnostic, created_at, updated_at)
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'ack_pending', 'quarantined_poison', ?, ?, ?)
         ON CONFLICT(source_id, message_id, generation) DO UPDATE SET ack_state = 'ack_pending', updated_at = excluded.updated_at`,
        )
        .run(
          settlementId,
          source.id,
          message.messageId,
          Buffer.from(message.receiptHandle),
          message.leaseExpiresAtMs,
          message.deliverCount,
          lease.generation,
          lease.owner,
          options.localHostId,
          source.owner_epoch,
          diagnostic.slice(0, MAX_DIAGNOSTIC),
          at,
          at,
        );
      options.db.exec("COMMIT");
    } catch (error) {
      try {
        options.db.exec("ROLLBACK");
      } catch {
        /* preserve original */
      }
      throw error;
    }
  };

  const runSource = async (source: HeraldSourceRow): Promise<HeraldTriggerWorkerOutcome> => {
    if (source.status !== "active") return "idle";
    if ((backoff.get(source.id)?.untilMs ?? 0) > nowMs()) return "idle";
    const client = clientFor(source);
    if (!client) {
      deferSource(source.id);
      return "deferred";
    }
    const lease = claim(source);
    if (!lease) return "idle";
    let polled: HeraldLeasedMessage;
    try {
      const result = await client.poll(queueFromSource(source));
      if (result.status === "empty") {
        clearSourceBackoff(source.id);
        return "idle";
      }
      polled = result.message;
    } catch {
      deferSource(source.id);
      return "deferred";
    }
    if (
      !renewLocalLease(
        source,
        lease,
        nowMs() + POLLER_LEASE_MS,
        nowMs() + MAX_HEARTBEAT_EXTENSION_MS,
      )
    )
      return "lease_lost";
    const heartbeat = startHeartbeat(source, lease, client, polled);
    try {
      let verified;
      try {
        const context = await readKeys(source, client);
        verified = verifyHeraldV7Message(polled, context);
      } catch (error) {
        if (
          !(error instanceof HeraldVerificationError) ||
          ![
            "malformed",
            "non_canonical",
            "unknown_key",
            "revoked_key",
            "invalid_signature",
          ].includes(error.code)
        ) {
          deferSource(source.id);
          return "deferred";
        }
        try {
          quarantine(source, polled, lease, "poison_assertion", redactError(error));
        } catch {
          return "lease_lost";
        }
        const settled = await settleAfterCommit(source, polled, lease, client, heartbeat);
        return settled === "acked" ? "quarantined" : "lease_lost";
      }
      const route = row<Record<string, unknown> | undefined>(
        options.db
          .prepare(
            "SELECT * FROM workflow_herald_route_bindings WHERE source_id = ? AND status = 'active' ORDER BY binding_revision DESC LIMIT 1",
          )
          .get(source.id),
      );
      if (!route) {
        deferSource(source.id);
        return "deferred";
      }
      const ingressAuthority: WorkflowExternalEventIngressAuthority = {
        definitionId: String(route.ingress_definition_id),
        definitionVersion: Number(route.ingress_definition_version),
        bindingDigest: String(route.ingress_binding_digest),
      };
      const event: AdmitVerifiedHeraldGitHubIssueOpenedInput = {
        heraldSchemaVersion: 7,
        sourceId: source.id,
        ownerHostId: source.host_id,
        ownerEpoch: source.owner_epoch,
        sourceRevision: source.revision,
        pollerLeaseOwner: lease.owner,
        pollerLeaseGeneration: lease.generation,
        routeBindingId: String(route.id),
        routeBindingRevision: Number(route.binding_revision),
        authorizationBindingId: source.authorization_binding_id,
        authorizationBindingRevision: source.authorization_binding_revision,
        authorizationBindingDigest: source.authorization_binding_digest as `sha256:${string}`,
        ingressAuthority,
        queue: verified.provenance.q,
        messageId: verified.messageId,
        rawBody: verified.rawBody,
        rawBodyDigest: verified.rawBodyDigest,
        assertion: verified.assertion,
        provenance: verified.provenance,
        fields: verified.fields,
        observedAt: verified.observedAt,
      };
      assertHeraldAckDurability(options.db);
      const result = admission.admitVerifiedGitHubIssueOpened(event, {
        receiptHandle: polled.receiptHandle,
        leaseExpiresAtMs: polled.leaseExpiresAtMs,
        deliverCount: polled.deliverCount,
      });
      const settled = await settleAfterCommit(source, polled, lease, client, heartbeat);
      if (settled !== "acked") {
        if (settled !== "lease_lost") deferSource(source.id);
        return settled === "lease_lost" ? "lease_lost" : "deferred";
      }
      clearSourceBackoff(source.id);
      if (result.outcome === "ignored_source_disabled") return "ignored_disabled";
      if (result.outcome === "duplicate_delivery" || result.outcome === "duplicate_fact")
        return "duplicate";
      if (result.outcome.startsWith("quarantined")) return "quarantined";
      return "admitted";
    } finally {
      heartbeat.stop();
    }
  };

  const reconcilePendingSettlements = async () => {
    assertHeraldAckDurability(options.db);
    const pending = options.db
      .prepare(
        `SELECT a.*
         FROM workflow_herald_settlement_attempts a
         JOIN workflow_herald_sources s ON s.id = a.source_id
         WHERE a.ack_state IN ('ack_pending', 'uncertain') AND s.host_id = ?
         ORDER BY a.updated_at LIMIT 20`,
      )
      .all(options.localHostId) as Array<Record<string, unknown>>;
    for (const attempt of pending) {
      const source = sources().find((candidate) => candidate.id === String(attempt.source_id));
      if (!source) continue;
      const client = clientFor(source);
      if (!client) continue;
      const lease = claim(source);
      if (!lease || !leaseIsCurrent(source, lease)) continue;
      const message = {
        messageId: String(attempt.message_id),
        receiptHandle: Buffer.from(attempt.receipt_handle as Uint8Array).toString("utf8"),
        leaseExpiresAtMs: Number(attempt.lease_expires_at_ms),
        deliverCount: Number(attempt.deliver_count),
        incarnation: source.endpoint_incarnation,
        fingerprint: "fp_" + "0".repeat(64),
        bodyBase64: "AA==",
        receivedAt: 0,
        assertion: "{}",
      } satisfies HeraldLeasedMessage;
      try {
        if (!leaseIsCurrent(source, lease)) continue;
        const result = await client.ack(message);
        updateSettlement(
          source,
          message.messageId,
          Number(attempt.generation),
          lease,
          result.status === "accepted" ? "acked" : "uncertain",
          result.status === "accepted" ? undefined : "stale_ack",
        );
      } catch (error) {
        updateSettlement(
          source,
          message.messageId,
          Number(attempt.generation),
          lease,
          "uncertain",
          redactError(error),
        );
      }
    }
  };

  const runOnce = async (): Promise<HeraldTriggerWorkerOutcome[]> => {
    await reconcilePendingSettlements();
    const outcomes: HeraldTriggerWorkerOutcome[] = [];
    for (const source of sources()) outcomes.push(await runSource(source));
    return outcomes;
  };

  const status = (): HeraldTriggerWorkerStatus => ({
    owner,
    sources: sources().length,
    configured: sources().filter((source) => Boolean(clientFor(source))).length,
    keyCacheEntries: keyCache.size,
    pendingSettlements: Number(
      (
        options.db
          .prepare(
            `SELECT COUNT(*) AS count
             FROM workflow_herald_settlement_attempts a
             JOIN workflow_herald_sources s ON s.id = a.source_id
             WHERE a.ack_state IN ('ack_pending', 'uncertain') AND s.host_id = ?`,
          )
          .get(options.localHostId) as { count: number }
      ).count,
    ),
  });

  return { runOnce, runSource, reconcilePendingSettlements, status, owner };
}

export type WorkflowHeraldTriggerWorker = ReturnType<typeof createWorkflowHeraldTriggerWorker>;
