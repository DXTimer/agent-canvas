import { createHash, randomUUID } from "node:crypto";
import {
  canonicalWorkflowJson,
  type HeraldConsumerSourceConfig,
  type HeraldQueueIdentity,
} from "@agent-canvas/shared";
import type { HeraldAssertionKey, HeraldLeasedMessage } from "./herald-v7-verifier";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ASSERTION_BYTES = 32 * 1024;
const MAX_RECEIPT_BYTES = 16 * 1024;
const SAFE_ENDPOINT = /^[A-Za-z0-9._~-]{1,256}$/u;
const SAFE_ERROR_CODE = /^[a-z][a-z0-9_.-]{0,63}$/u;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/u;
const WORKFLOW_DIGEST = /^fnv1a64:[0-9a-f]{16}$/u;
export const HERALD_V3_SERVICE_INSTANCE_ID_PATTERN = /^[0-9a-f]{64}$/u;

export type HeraldConsumerClientOptions = {
  dataUrl: string;
  endpointName: string;
  credentialRef: string;
  resolveCredential: (credentialRef: string) => Promise<string> | string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

export type HeraldAssertionKeyResponse = {
  serviceInstanceId: string;
  audience: string;
  ringRevision: number;
  keys: readonly HeraldAssertionKey[];
};

/** Herald v3 consumer key discovery response. The public v3 route omits
 * customer/audience identity; authentication is bound to the endpoint
 * credential. The service identity is required as the authoritative queue
 * fence, while audience remains an optional deployment field. */
export type HeraldV3AssertionKeyResponse = {
  serviceInstanceId: string;
  audience?: string;
  ringRevision: number;
  keys: readonly HeraldAssertionKey[];
};

type HeraldAssertionKeyPinSet = Pick<
  HeraldConsumerSourceConfig,
  "pinnedServiceInstanceId" | "pinnedAudience" | "pinnedRingRevision" | "pinnedAssertionKeys"
>;

/** Exact `/v2` capabilities object emitted by herald-fenced-core routes/v2.rs. */
export const HERALD_V2_CAPABILITY_KEYS = [
  "inspect",
  "poll",
  "ack",
  "nack",
  "heartbeat",
  "batch_ack",
  "dlq_inspect",
  "dlq_replay",
  "dlq_purge",
  "activation",
  "cli",
  "mcp",
  "ws",
] as const;

export type HeraldV2Capabilities = {
  [K in (typeof HERALD_V2_CAPABILITY_KEYS)[number]]: boolean;
};

export type HeraldEndpointInspection = Omit<HeraldQueueIdentity, "serviceInstanceId"> & {
  capabilities: HeraldV2Capabilities;
  lifecycle: string;
  revision: number;
  securityRevision: number;
  queueDepth: number;
  dlqDepth: number;
};

export type HeraldPollResult =
  | { status: "empty"; incarnation: string; queueDepth: number; dlqDepth: number }
  | {
      status: "ready";
      incarnation: string;
      queueDepth: number;
      dlqDepth: number;
      message: HeraldLeasedMessage;
    };

export type HeraldSettlementResult = {
  leaseExpiresAtMs?: number;
  status: "accepted" | "stale";
};

/** Parsed v3 projections normalize serializer-omitted derived fields from the signed assertion. */
export type HeraldV3PollItem = {
  object: "herald_message";
  version: 3;
  q: HeraldQueueIdentity;
  messageId: string;
  transportId: string;
  fingerprint: string;
  receivedAt: number;
  receivedAtNs: string;
  releaseDigest: string;
  releaseId: string;
  body: string;
  bodySha256: string;
  bodyLength: number;
  headers: Readonly<Record<string, readonly string[]>>;
  headersSha256: string;
  policyDigest: string;
  claims: readonly Record<string, unknown>[];
  claimsDigest: string;
  consumerContext: Record<string, unknown>;
  assertion: Record<string, unknown>;
  lease: HeraldV3Lease;
  retentionExpiresAt: number;
};

export type HeraldV3EndpointInspection = {
  queueDepth: number;
  leaseEpoch: string;
  items: readonly HeraldV3PollItem[];
};

export type HeraldV3Lease = {
  leaseId: string;
  leaseEpoch: string;
  leasedUntil: number;
  operationId?: string;
  heartbeatOperationId?: string;
};

export type HeraldV3Settlement = {
  messageId: string;
  outcome: "ack" | "retry" | "quarantine";
  durable: boolean;
};

export function heraldV3IdempotencyKey(scope: string, value: unknown): string {
  const hex = createHash("sha256")
    .update(canonicalWorkflowJson({ scope, value }), "utf8")
    .digest("hex")
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
}

function v3OperationId(operationId?: string): string {
  const id = operationId ?? randomUUID();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id))
    throw new HeraldConsumerClientError("invalid", "Herald v3 operation identity is invalid.");
  return id;
}

export class HeraldConsumerClientError extends Error {
  constructor(
    readonly kind: "connection" | "invalid" | "stale",
    message: string,
    readonly status?: number,
    readonly providerCode?: string,
  ) {
    super(message);
    this.name = "HeraldConsumerClientError";
  }
}

function samePin(
  key: HeraldAssertionKey,
  pin: HeraldAssertionKeyPinSet["pinnedAssertionKeys"][number],
) {
  return (
    key.kid === pin.kid && key.keyVersion === pin.keyVersion && key.publicKey === pin.publicKey
  );
}

/**
 * Validates the operator-pinned key set against Herald's current assertion-key
 * response. Returned keys retain verify_only history for retained messages.
 */
export function validateHeraldAssertionKeySet(
  response: HeraldAssertionKeyResponse | HeraldV3AssertionKeyResponse,
  pins: HeraldAssertionKeyPinSet,
): readonly HeraldAssertionKey[] {
  if (
    (response.serviceInstanceId !== undefined &&
      response.serviceInstanceId !== pins.pinnedServiceInstanceId) ||
    (response.audience !== undefined && response.audience !== pins.pinnedAudience)
  )
    throw new HeraldConsumerClientError(
      "stale",
      "Herald assertion-key identity no longer matches.",
    );
  if (response.ringRevision !== pins.pinnedRingRevision)
    throw new HeraldConsumerClientError(
      "stale",
      response.ringRevision < pins.pinnedRingRevision
        ? "Herald assertion-key ring rolled back."
        : "Herald assertion-key ring advanced beyond the configured pin.",
    );

  const configuredKidSet = new Set<string>();
  for (const pin of pins.pinnedAssertionKeys) {
    if (configuredKidSet.has(pin.kid))
      throw new HeraldConsumerClientError(
        "stale",
        "The configured Herald assertion-key pins repeat a key.",
      );
    configuredKidSet.add(pin.kid);
  }
  const responseByKid = new Map<string, HeraldAssertionKey>();
  for (const key of response.keys) {
    if (responseByKid.has(key.kid))
      throw new HeraldConsumerClientError("stale", "Herald assertion-key response repeats a key.");
    if (
      key.state !== "active" &&
      key.state !== "retiring" &&
      key.state !== "verify_only" &&
      key.state !== "revoked"
    )
      throw new HeraldConsumerClientError(
        "stale",
        "Herald assertion-key response contains an unknown key state.",
      );
    if (!configuredKidSet.has(key.kid))
      throw new HeraldConsumerClientError(
        "stale",
        "Herald assertion-key response contains an unpinned key.",
      );
    responseByKid.set(key.kid, key);
  }
  const configured = pins.pinnedAssertionKeys.map((pin) => {
    const key = responseByKid.get(pin.kid);
    if (!key || !samePin(key, pin))
      throw new HeraldConsumerClientError(
        "stale",
        "A configured Herald assertion-key pin is missing or mismatched.",
      );
    if (pin.ringRevision !== undefined && key.ringRevision !== pin.ringRevision)
      throw new HeraldConsumerClientError(
        "stale",
        "A configured Herald assertion-key pin is outside its pinned ring revision.",
      );
    if (key.serviceInstanceId !== "v3" && key.serviceInstanceId !== pins.pinnedServiceInstanceId)
      throw new HeraldConsumerClientError(
        "stale",
        "A configured Herald assertion-key pin is outside the current identity.",
      );
    if (key.ringRevision > response.ringRevision)
      throw new HeraldConsumerClientError(
        "stale",
        "A configured Herald assertion-key pin is outside the current identity.",
      );
    if (key.state === "revoked")
      throw new HeraldConsumerClientError("stale", "A configured Herald assertion key is revoked.");
    if (key.state !== "active" && key.state !== "retiring" && key.state !== "verify_only")
      throw new HeraldConsumerClientError(
        "stale",
        "A configured Herald assertion key has an unknown state.",
      );
    return key;
  });
  const currentActive = response.keys.filter(
    (key) => key.state === "active" && key.ringRevision === response.ringRevision,
  );
  if (
    currentActive.length === 0 ||
    currentActive.some((key) => !configured.some((pin) => samePin(key, pin)))
  )
    throw new HeraldConsumerClientError(
      "stale",
      "Herald's current signing key is not explicitly pinned.",
    );
  return response.keys.filter(
    (key) =>
      key.ringRevision <= response.ringRevision &&
      (key.state === "active" || key.state === "retiring" || key.state === "verify_only") &&
      configured.some((pin) => samePin(key, pin)),
  );
}

function boundedText(value: unknown, label: string, max = 4096): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new HeraldConsumerClientError("invalid", `Herald response ${label} is invalid.`);
  }
  return value;
}

function digest(value: unknown, label: string): string {
  const text = boundedText(value, label, "sha256:".length + 64);
  if (!SHA256_DIGEST.test(text)) {
    throw new HeraldConsumerClientError("invalid", `Herald response ${label} is invalid.`);
  }
  return text;
}

function workflowDigest(value: unknown, label: string): string {
  const text = boundedText(value, label, "fnv1a64:".length + 16);
  if (!WORKFLOW_DIGEST.test(text)) {
    throw new HeraldConsumerClientError("invalid", `Herald response ${label} is invalid.`);
  }
  return text;
}

function integer(value: unknown, label: string, min = 0): number {
  if (!Number.isSafeInteger(value) || Number(value) < min) {
    throw new HeraldConsumerClientError("invalid", `Herald response ${label} is invalid.`);
  }
  return Number(value);
}

function wireId(value: unknown, label: string, prefix: "msg_" | "trn_" | "fp_"): string {
  const text = boundedText(value, label, prefix.length + 64);
  if (!new RegExp(`^${prefix}[0-9a-f]{64}$`, "u").test(text)) {
    throw new HeraldConsumerClientError("invalid", `Herald response ${label} is invalid.`);
  }
  return text;
}

function canonical(value: unknown, label: string): string {
  try {
    return canonicalWorkflowJson(value);
  } catch {
    throw new HeraldConsumerClientError("invalid", `Herald response ${label} is invalid.`);
  }
}

function canonicalDigest(value: unknown, label: string): string {
  return `sha256:${createHash("sha256").update(canonical(value, label), "utf8").digest("hex")}`;
}

function canonicalEqual(left: unknown, right: unknown, label: string): boolean {
  return canonical(left, label) === canonical(right, label);
}

function exactStringRecord(value: unknown, label: string): Record<string, unknown> {
  const result = record(value, label);
  for (const key of Object.keys(result)) {
    if (key.length === 0 || key.length > 256 || key !== key.toLowerCase())
      throw new HeraldConsumerClientError("invalid", `Herald response ${label} is invalid.`);
  }
  return result;
}

function decimalInteger(value: unknown, label: string, min = 0): number {
  if (
    (typeof value !== "string" && typeof value !== "number") ||
    (typeof value === "string" && !/^(?:0|[1-9][0-9]{0,19})$/u.test(value))
  )
    throw new HeraldConsumerClientError("invalid", `Herald response ${label} is invalid.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min)
    throw new HeraldConsumerClientError("invalid", `Herald response ${label} is invalid.`);
  return parsed;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HeraldConsumerClientError("invalid", `Herald response ${label} is invalid.`);
  }
  return value as Record<string, unknown>;
}

function noUnexpectedKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  label: string,
) {
  const allowed = new Set(expected);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new HeraldConsumerClientError(
      "invalid",
      `Herald response ${label} has unexpected members.`,
    );
  }
}

function requireKeys(value: Record<string, unknown>, expected: readonly string[], label: string) {
  if (expected.some((key) => !Object.prototype.hasOwnProperty.call(value, key))) {
    throw new HeraldConsumerClientError("invalid", `Herald response ${label} is missing members.`);
  }
}

function capabilities(value: unknown, label: string): HeraldV2Capabilities {
  const item = record(value, label);
  noUnexpectedKeys(item, HERALD_V2_CAPABILITY_KEYS, label);
  if (
    Object.keys(item).length !== HERALD_V2_CAPABILITY_KEYS.length ||
    HERALD_V2_CAPABILITY_KEYS.some((key) => typeof item[key] !== "boolean")
  ) {
    throw new HeraldConsumerClientError(
      "invalid",
      `Herald response ${label} must be the exact boolean capability object.`,
    );
  }
  return item as HeraldV2Capabilities;
}

function responseError(status: number, code?: string): HeraldConsumerClientError {
  const safeCode = code && SAFE_ERROR_CODE.test(code) ? code : undefined;
  const detail = safeCode ? `, ${safeCode}` : "";
  if (status === 404 || status === 409 || status === 410) {
    return new HeraldConsumerClientError(
      "stale",
      `Herald rejected the configured queue state (HTTP ${status}${detail}).`,
      status,
      safeCode,
    );
  }
  return new HeraldConsumerClientError(
    "connection",
    `Herald transport request failed (HTTP ${status}${detail}).`,
    status,
    safeCode,
  );
}

function responseErrorCode(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const root = value as Record<string, unknown>;
  const error = root.error;
  const candidate =
    typeof error === "object" && error !== null && !Array.isArray(error)
      ? (error as Record<string, unknown>).code
      : root.code;
  return typeof candidate === "string" && SAFE_ERROR_CODE.test(candidate) ? candidate : undefined;
}

export class HeraldConsumerClient {
  private readonly base: URL;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: HeraldConsumerClientOptions) {
    if (!SAFE_ENDPOINT.test(options.endpointName)) {
      throw new HeraldConsumerClientError("invalid", "The configured Herald endpoint is invalid.");
    }
    let base: URL;
    try {
      base = new URL(options.dataUrl);
    } catch {
      throw new HeraldConsumerClientError("invalid", "The configured Herald data URL is invalid.");
    }
    if (
      base.protocol !== "https:" ||
      base.username ||
      base.password ||
      base.search ||
      base.hash ||
      (base.pathname !== "/" && base.pathname !== "")
    ) {
      throw new HeraldConsumerClientError(
        "invalid",
        "The configured Herald data URL is outside the HTTPS origin policy.",
      );
    }
    if (!options.credentialRef.trim() || options.credentialRef.length > 4096) {
      throw new HeraldConsumerClientError(
        "invalid",
        "The configured Herald credential reference is invalid.",
      );
    }
    this.base = base;
    this.fetcher = options.fetchImpl ?? fetch;
    this.timeoutMs = Math.min(Math.max(options.timeoutMs ?? 10_000, 250), 30_000);
  }

  private url(path: string): URL {
    return new URL(path, this.base);
  }

  private async jsonRequest(
    path: string,
    init: RequestInit = {},
  ): Promise<Record<string, unknown>> {
    let credentialTimer: ReturnType<typeof setTimeout> | undefined;
    const token = await Promise.race([
      Promise.resolve().then(() => this.options.resolveCredential(this.options.credentialRef)),
      new Promise<never>((_, reject) => {
        credentialTimer = setTimeout(
          () =>
            reject(
              new HeraldConsumerClientError(
                "connection",
                "Herald consumer credential resolution timed out.",
              ),
            ),
          this.timeoutMs,
        );
      }),
    ]).finally(() => {
      if (credentialTimer) clearTimeout(credentialTimer);
    });
    if (typeof token !== "string" || token.length === 0 || token.length > 16 * 1024) {
      throw new HeraldConsumerClientError(
        "connection",
        "Herald consumer credential resolution failed.",
      );
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetcher(this.url(path), {
        ...init,
        redirect: "error",
        signal: controller.signal,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          ...(init.headers ?? {}),
        },
      });
      if (response.url && new URL(response.url).origin !== this.base.origin) {
        await response.body?.cancel();
        throw new HeraldConsumerClientError(
          "connection",
          "Herald response crossed the configured origin.",
        );
      }
      if (!response.ok) {
        let code: string | undefined;
        try {
          const body = await this.readBody(response, 16 * 1024);
          code = responseErrorCode(JSON.parse(body) as unknown);
        } catch {
          await response.body?.cancel();
        }
        throw responseError(response.status, code);
      }
      const body = await this.readBody(response, MAX_RESPONSE_BYTES);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        throw new HeraldConsumerClientError("invalid", "Herald response is not valid JSON.");
      }
      return record(parsed, "envelope");
    } catch (error) {
      if (error instanceof HeraldConsumerClientError) throw error;
      throw new HeraldConsumerClientError("connection", "Herald transport request failed.");
    } finally {
      clearTimeout(timeout);
    }
  }

  private async readBody(response: Response, maxBytes: number): Promise<string> {
    if (!response.body)
      throw new HeraldConsumerClientError("connection", "Herald response had no body.");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        total += part.value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new HeraldConsumerClientError(
            "invalid",
            "Herald response exceeded the size limit.",
          );
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
  }

  private endpointPath(suffix: string): string {
    return `/v2/endpoints/${encodeURIComponent(this.options.endpointName)}/messages${suffix}`;
  }

  async inspect(): Promise<HeraldEndpointInspection> {
    const response = await this.jsonRequest(
      `/v2/endpoints/${encodeURIComponent(this.options.endpointName)}`,
    );
    noUnexpectedKeys(
      response,
      [
        "object",
        "version",
        "mode",
        "incarnation",
        "customer_id",
        "endpoint_name",
        "lifecycle",
        "revision",
        "security_revision",
        "capabilities",
        "queue_depth",
        "dlq_depth",
      ],
      "inspect envelope",
    );
    if (response.object !== "v2_endpoint" || response.version !== "v2" || response.mode !== "v2")
      throw new HeraldConsumerClientError("invalid", "Herald inspect envelope is invalid.");
    return {
      customerId: boundedText(response.customer_id, "customer_id"),
      endpointName: boundedText(response.endpoint_name, "endpoint_name"),
      incarnation: boundedText(response.incarnation, "incarnation"),
      capabilities: capabilities(response.capabilities, "capabilities"),
      lifecycle: boundedText(response.lifecycle, "lifecycle", 64),
      revision: integer(response.revision, "revision", 1),
      securityRevision: integer(response.security_revision, "security_revision", 1),
      queueDepth: integer(response.queue_depth, "queue_depth"),
      dlqDepth: integer(response.dlq_depth, "dlq_depth"),
    };
  }

  async poll(queue: HeraldQueueIdentity): Promise<HeraldPollResult> {
    const response = await this.jsonRequest(
      this.endpointPath("") + "?limit=1&visibility_timeout=120",
    );
    noUnexpectedKeys(
      response,
      [
        "object",
        "version",
        "status",
        "incarnation",
        "capabilities",
        "data",
        "queue_depth",
        "dlq_depth",
      ],
      "poll envelope",
    );
    if (response.object !== "list" || response.version !== "v2")
      throw new HeraldConsumerClientError("invalid", "Herald poll envelope is invalid.");
    capabilities(response.capabilities, "capabilities");
    const incarnation = boundedText(response.incarnation, "incarnation");
    const queueDepth = integer(response.queue_depth, "queue_depth");
    const dlqDepth = integer(response.dlq_depth, "dlq_depth");
    if (incarnation !== queue.incarnation)
      throw new HeraldConsumerClientError("stale", "Herald queue incarnation changed.");
    if (response.status === "empty") return { status: "empty", incarnation, queueDepth, dlqDepth };
    if (response.status !== "ready" || !Array.isArray(response.data) || response.data.length !== 1)
      throw new HeraldConsumerClientError("invalid", "Herald poll result is invalid.");
    const item = record(response.data[0], "message");
    noUnexpectedKeys(
      item,
      [
        "object",
        "message_id",
        "fingerprint",
        "body",
        "headers",
        "received_at",
        "deliver_count",
        "encryption",
        "key_version",
        "receipt_handle",
        "lease_expires_at_ms",
        "incarnation",
        "provenance",
        "assertion",
      ],
      "message",
    );
    const assertion = boundedText(item.assertion, "assertion", MAX_ASSERTION_BYTES);
    const receiptHandle = boundedText(item.receipt_handle, "receipt_handle", MAX_RECEIPT_BYTES);
    return {
      status: "ready",
      incarnation,
      queueDepth,
      dlqDepth,
      message: {
        messageId: boundedText(item.message_id, "message_id"),
        fingerprint: boundedText(item.fingerprint, "fingerprint"),
        bodyBase64: boundedText(item.body, "body", 2 * 1024 * 1024),
        receivedAt: integer(item.received_at, "received_at"),
        deliverCount: integer(item.deliver_count, "deliver_count", 1),
        receiptHandle,
        leaseExpiresAtMs: integer(item.lease_expires_at_ms, "lease_expires_at_ms", 1),
        incarnation: boundedText(item.incarnation, "message.incarnation"),
        assertion,
        provenance: item.provenance,
      },
    };
  }

  async assertionKeys(): Promise<HeraldAssertionKeyResponse> {
    const response = await this.jsonRequest(
      `/v2/endpoints/${encodeURIComponent(this.options.endpointName)}/assertion-keys`,
    );
    noUnexpectedKeys(
      response,
      ["object", "version", "service_instance_id", "audience", "ring_revision", "data"],
      "assertion key envelope",
    );
    if (
      response.object !== "assertion_key_list" ||
      response.version !== "v1" ||
      !Array.isArray(response.data)
    )
      throw new HeraldConsumerClientError("invalid", "Herald assertion-key envelope is invalid.");
    const keys = response.data.map((value) => {
      const item = record(value, "assertion key");
      noUnexpectedKeys(
        item,
        [
          "object",
          "version",
          "kid",
          "key_version",
          "public_key",
          "state",
          "ring_revision",
          "service_instance_id",
          "created_at",
          "revoked_at",
          "revocation_reason",
        ],
        "assertion key",
      );
      return {
        kid: boundedText(item.kid, "kid"),
        keyVersion: integer(Number(item.key_version), "key_version", 1),
        publicKey: boundedText(item.public_key, "public_key"),
        state: boundedText(item.state, "state", 32),
        ringRevision: integer(Number(item.ring_revision), "ring_revision", 1),
        serviceInstanceId: boundedText(item.service_instance_id, "key.service_instance_id"),
      } satisfies HeraldAssertionKey;
    });
    return {
      serviceInstanceId: boundedText(response.service_instance_id, "service_instance_id"),
      audience: boundedText(response.audience, "audience"),
      ringRevision: integer(Number(response.ring_revision), "ring_revision", 1),
      keys,
    };
  }

  /** Discover the public assertion ring through Herald's v3 consumer route. */
  async assertionKeysV3(): Promise<HeraldV3AssertionKeyResponse> {
    const response = await this.jsonRequest(
      `/v3/endpoints/${encodeURIComponent(this.options.endpointName)}/assertion-keys`,
    );
    noUnexpectedKeys(
      response,
      ["object", "ring_revision", "data", "service_instance_id", "audience"],
      "v3 assertion key envelope",
    );
    if (
      response.object !== "herald_assertion_keys" ||
      !Array.isArray(response.data) ||
      typeof response.service_instance_id !== "string" ||
      typeof response.ring_revision !== "string" ||
      !/^(?:0|[1-9][0-9]{0,19})$/u.test(response.ring_revision)
    )
      throw new HeraldConsumerClientError(
        "invalid",
        "Herald v3 assertion-key envelope is invalid.",
      );
    const serviceInstanceId = boundedText(response.service_instance_id, "service_instance_id");
    if (!HERALD_V3_SERVICE_INSTANCE_ID_PATTERN.test(serviceInstanceId))
      throw new HeraldConsumerClientError(
        "invalid",
        "Herald service instance identity is invalid.",
      );
    const keys = response.data.map((value) => {
      const item = record(value, "v3 assertion key");
      noUnexpectedKeys(
        item,
        ["object", "kid", "public_key", "key_version", "ring_revision", "state"],
        "v3 assertion key",
      );
      const state = boundedText(item.state, "key.state", 32);
      if (state !== "active" && state !== "retiring" && state !== "verify_only")
        throw new HeraldConsumerClientError("stale", "Herald v3 assertion key state is invalid.");
      return {
        kid: boundedText(item.kid, "kid"),
        keyVersion: decimalInteger(item.key_version, "key_version", 1),
        publicKey: boundedText(item.public_key, "public_key"),
        state,
        ringRevision: decimalInteger(item.ring_revision, "ring_revision", 1),
        // v3 consumer discovery is already endpoint-authenticated. Keep the
        // field populated so the existing verifier context remains closed.
        serviceInstanceId,
      } satisfies HeraldAssertionKey;
    });
    return {
      serviceInstanceId,
      ...(typeof response.audience === "string"
        ? { audience: boundedText(response.audience, "audience") }
        : {}),
      ringRevision: decimalInteger(response.ring_revision, "ring_revision", 1),
      keys,
    };
  }

  private async settle(
    path: string,
    message: HeraldLeasedMessage,
    body: Record<string, unknown>,
  ): Promise<HeraldSettlementResult> {
    const response = await this.jsonRequest(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ receipt_handle: message.receiptHandle, ...body }),
    });
    noUnexpectedKeys(
      response,
      [
        "object",
        "version",
        "status",
        "outcome",
        "disposition",
        "receipt_handle",
        "incarnation",
        "lease_expires_at_ms",
      ],
      "settlement envelope",
    );
    if (response.object !== "v2_settlement" && response.object !== "v2_heartbeat")
      throw new HeraldConsumerClientError("invalid", "Herald settlement envelope is invalid.");
    if (
      response.receipt_handle !== message.receiptHandle ||
      response.incarnation !== message.incarnation
    )
      throw new HeraldConsumerClientError("stale", "Herald settlement identity changed.");
    if (response.status === "stale") return { status: "stale" };
    if (response.status !== "applied" && response.status !== "already_applied")
      throw new HeraldConsumerClientError("invalid", "Herald settlement response is invalid.");
    return {
      status: "accepted",
      ...(response.lease_expires_at_ms === undefined
        ? {}
        : { leaseExpiresAtMs: integer(response.lease_expires_at_ms, "lease_expires_at_ms", 1) }),
    };
  }

  ack(message: HeraldLeasedMessage): Promise<HeraldSettlementResult> {
    return this.settle(
      this.endpointPath(`/${encodeURIComponent(message.messageId)}/ack`),
      message,
      {},
    );
  }

  nack(message: HeraldLeasedMessage): Promise<HeraldSettlementResult> {
    return this.settle(
      this.endpointPath(`/${encodeURIComponent(message.messageId)}/nack`),
      message,
      { disposition: "requeue" },
    );
  }

  heartbeat(message: HeraldLeasedMessage, extendSeconds: number): Promise<HeraldSettlementResult> {
    const extend = Math.min(Math.max(Math.floor(extendSeconds), 1), 120);
    return this.settle(
      this.endpointPath(`/${encodeURIComponent(message.messageId)}/heartbeat`),
      message,
      { extend },
    );
  }

  private v3EndpointPath(): string {
    return `/v3/endpoints/${encodeURIComponent(this.options.endpointName)}`;
  }

  async pollV3(): Promise<{
    items: readonly HeraldV3PollItem[];
    hasMore: boolean;
    queueDepth: number;
    leaseEpoch: string;
  }> {
    const response = await this.jsonRequest(`${this.v3EndpointPath()}/messages`);
    noUnexpectedKeys(
      response,
      ["object", "data", "has_more", "queue_depth", "lease_epoch"],
      "v3 poll envelope",
    );
    if (
      response.object !== "herald_poll" ||
      !Array.isArray(response.data) ||
      typeof response.has_more !== "boolean"
    )
      throw new HeraldConsumerClientError("invalid", "Herald v3 poll envelope is invalid.");
    const leaseEpoch = boundedText(response.lease_epoch, "lease_epoch", 20);
    if (!/^(?:0|[1-9][0-9]{0,19})$/u.test(leaseEpoch))
      throw new HeraldConsumerClientError("invalid", "Herald v3 lease epoch is invalid.");
    const items = response.data.map((value) => {
      const item = record(value, "v3 poll item");
      noUnexpectedKeys(
        item,
        [
          "object",
          "version",
          "q",
          "message_id",
          "transport_id",
          "fingerprint",
          "received_at",
          "received_at_ns",
          "release_digest",
          "release_id",
          "body",
          "body_sha256",
          "body_length",
          "headers",
          "headers_sha256",
          "policy_digest",
          "claims",
          "claims_digest",
          "consumer_context",
          "assertion",
          "lease",
          "retention_expires_at",
        ],
        "v3 poll item",
      );
      if (item.object !== "herald_message" || item.version !== 3)
        throw new HeraldConsumerClientError("invalid", "Herald v3 poll item identity is invalid.");

      const q = item.q === undefined ? undefined : record(item.q, "q");
      if (q) {
        noUnexpectedKeys(
          q,
          ["service_instance_id", "customer_id", "endpoint_id", "incarnation"],
          "q",
        );
        requireKeys(q, ["service_instance_id", "customer_id", "endpoint_id", "incarnation"], "q");
      }
      const messageId = wireId(item.message_id, "message_id", "msg_");
      const transportId = wireId(item.transport_id, "transport_id", "trn_");
      if (
        typeof item.body !== "string" ||
        item.body.length > Math.ceil((MAX_RESPONSE_BYTES * 4) / 3) + 4
      )
        throw new HeraldConsumerClientError("invalid", "Herald response body is invalid.");
      const body = item.body;
      const bodyBytes = Buffer.from(body, "base64url");
      if (bodyBytes.toString("base64url") !== body || bodyBytes.byteLength > 1024 * 1024)
        throw new HeraldConsumerClientError("invalid", "Herald response body is invalid.");
      const bodySha256 = digest(item.body_sha256, "body_sha256");
      const actualBodySha256 = `sha256:${createHash("sha256").update(bodyBytes).digest("hex")}`;
      if (bodySha256 !== actualBodySha256)
        throw new HeraldConsumerClientError("invalid", "Herald response body_sha256 is invalid.");
      const fingerprint =
        item.fingerprint === undefined
          ? `fp_${bodySha256.slice("sha256:".length)}`
          : boundedText(item.fingerprint, "fingerprint", 67);
      if (fingerprint !== `fp_${bodySha256.slice("sha256:".length)}`)
        throw new HeraldConsumerClientError("invalid", "Herald response fingerprint is invalid.");
      const bodyLength = integer(item.body_length, "body_length");
      if (bodyLength > 1024 * 1024 || bodyLength !== bodyBytes.byteLength)
        throw new HeraldConsumerClientError("invalid", "Herald response body_length is invalid.");

      const headers = exactStringRecord(item.headers, "headers") as Record<
        string,
        readonly string[]
      >;
      let headerBytes = 0;
      for (const [name, values] of Object.entries(headers)) {
        if (!Array.isArray(values) || values.length > 8)
          throw new HeraldConsumerClientError("invalid", "Herald response headers are invalid.");
        headerBytes += Buffer.byteLength(name, "utf8");
        for (const value of values) {
          if (typeof value !== "string" || value.length > 8192)
            throw new HeraldConsumerClientError("invalid", "Herald response headers are invalid.");
          headerBytes += Buffer.byteLength(value, "utf8");
        }
      }
      if (Object.keys(headers).length > 64 || headerBytes > 64 * 1024)
        throw new HeraldConsumerClientError("invalid", "Herald response headers are invalid.");
      const headersSha256 = digest(item.headers_sha256, "headers_sha256");
      if (headersSha256 !== canonicalDigest(headers, "headers"))
        throw new HeraldConsumerClientError(
          "invalid",
          "Herald response headers_sha256 is invalid.",
        );

      if (!Array.isArray(item.claims) || item.claims.length > 32)
        throw new HeraldConsumerClientError("invalid", "Herald v3 claims are invalid.");
      const claims = item.claims.map((claim) => {
        const result = record(claim, "claim");
        noUnexpectedKeys(result, ["id", "type", "value", "integrity", "authority"], "claim");
        boundedText(result.id, "claim.id", 256);
        if (!/^[a-z][a-z0-9_.-]{0,63}$/u.test(String(result.id)))
          throw new HeraldConsumerClientError("invalid", "Herald response claim.id is invalid.");
        const claimType = boundedText(result.type, "claim.type", 32);
        if (
          ![
            "string",
            "boolean",
            "int64",
            "uint64",
            "decimal",
            "timestamp",
            "bytes_base64url",
          ].includes(claimType)
        )
          throw new HeraldConsumerClientError("invalid", "Herald response claim.type is invalid.");
        const integrity = boundedText(result.integrity, "claim.integrity", 32);
        const authority = boundedText(result.authority, "claim.authority", 32);
        const claimValue = result.value;
        const validValue =
          (claimType === "string" && typeof claimValue === "string") ||
          (claimType === "boolean" && typeof claimValue === "boolean") ||
          (claimType === "uint64" && Number.isSafeInteger(claimValue) && Number(claimValue) >= 0) ||
          (claimType === "int64" && Number.isSafeInteger(claimValue)) ||
          (claimType === "decimal" &&
            ((typeof claimValue === "number" &&
              Number.isFinite(claimValue) &&
              Math.abs(claimValue) <= Number.MAX_SAFE_INTEGER) ||
              (typeof claimValue === "string" &&
                /^(?:0|[1-9][0-9]*(?:\.[0-9]+)?)$/u.test(claimValue)))) ||
          (claimType === "timestamp" &&
            typeof claimValue === "string" &&
            /^(?:0|[1-9][0-9]{0,19})$/u.test(claimValue)) ||
          (claimType === "bytes_base64url" &&
            typeof claimValue === "string" &&
            !claimValue.includes("=") &&
            Buffer.from(claimValue, "base64url").toString("base64url") === claimValue);
        if (!validValue)
          throw new HeraldConsumerClientError("invalid", "Herald response claim.value is invalid.");
        if (
          ![
            "authenticated_body",
            "verifier_derived",
            "transport_observed",
            "untrusted_header",
            "unsigned",
          ].includes(integrity) ||
          !["authenticated", "observed", "untrusted"].includes(authority)
        )
          throw new HeraldConsumerClientError(
            "invalid",
            "Herald response claim provenance is invalid.",
          );
        return result;
      });
      const claimsDigest = digest(item.claims_digest, "claims_digest");
      if (claimsDigest !== canonicalDigest(claims, "claims"))
        throw new HeraldConsumerClientError("invalid", "Herald response claims_digest is invalid.");

      const context = record(item.consumer_context, "consumer_context");
      noUnexpectedKeys(
        context,
        [
          "source_id",
          "source_revision",
          "release_id",
          "release_digest",
          "workflow_id",
          "workflow_version",
          "workflow_digest",
          "trigger_id",
          "binding_id",
          "binding_revision",
          "output_contract_digest",
          "semantic_definition_digest",
          "authorization_scope_id",
          "admission_fence",
        ],
        "consumer_context",
      );
      requireKeys(
        context,
        [
          "source_id",
          "source_revision",
          "release_id",
          "release_digest",
          "workflow_id",
          "workflow_version",
          "workflow_digest",
          "trigger_id",
          "binding_id",
          "binding_revision",
          "output_contract_digest",
          "semantic_definition_digest",
          "authorization_scope_id",
          "admission_fence",
        ],
        "consumer_context",
      );
      for (const key of [
        "source_id",
        "release_id",
        "workflow_id",
        "trigger_id",
        "binding_id",
        "authorization_scope_id",
      ])
        boundedText(context[key], `consumer_context.${key}`, 256);
      const contextReleaseId = boundedText(context.release_id, "consumer_context.release_id", 256);
      for (const key of ["release_digest", "output_contract_digest", "semantic_definition_digest"])
        digest(context[key], `consumer_context.${key}`);
      workflowDigest(context.workflow_digest, "consumer_context.workflow_digest");
      for (const key of ["source_revision", "workflow_version", "binding_revision"])
        integer(context[key], `consumer_context.${key}`, 1);
      integer(context.admission_fence, "consumer_context.admission_fence", 0);
      if (!/^scope_[a-z0-9_-]{1,63}$/u.test(String(context.authorization_scope_id)))
        throw new HeraldConsumerClientError(
          "invalid",
          "Herald response consumer_context.authorization_scope_id is invalid.",
        );
      const releaseDigest = digest(item.release_digest, "release_digest");
      const releaseId =
        item.release_id === undefined
          ? contextReleaseId
          : boundedText(item.release_id, "release_id", 256);
      if (contextReleaseId !== releaseId || context.release_digest !== releaseDigest)
        throw new HeraldConsumerClientError(
          "invalid",
          "Herald v3 release identity differs from context.",
        );
      const projectedPolicyDigest =
        item.policy_digest === undefined ? undefined : digest(item.policy_digest, "policy_digest");

      const projectedLease = item.lease === undefined ? undefined : record(item.lease, "lease");
      if (projectedLease) {
        noUnexpectedKeys(projectedLease, ["lease_id", "lease_epoch", "leased_until"], "lease");
        requireKeys(projectedLease, ["lease_id", "lease_epoch", "leased_until"], "lease");
      }
      const projectedRetentionExpiresAt =
        item.retention_expires_at === undefined
          ? undefined
          : integer(item.retention_expires_at, "retention_expires_at");
      const projectedReceivedAt =
        item.received_at === undefined ? undefined : integer(item.received_at, "received_at");
      const projectedReceivedAtNs =
        item.received_at_ns === undefined
          ? undefined
          : boundedText(item.received_at_ns, "received_at_ns", 20);
      if (
        projectedReceivedAtNs !== undefined &&
        !/^(?:0|[1-9][0-9]{0,19})$/u.test(projectedReceivedAtNs)
      )
        throw new HeraldConsumerClientError(
          "invalid",
          "Herald response received_at_ns is invalid.",
        );

      const assertion = record(item.assertion, "assertion");
      noUnexpectedKeys(
        assertion,
        ["object", "version", "alg", "kid", "payload", "signature"],
        "assertion",
      );
      requireKeys(
        assertion,
        ["object", "version", "alg", "kid", "payload", "signature"],
        "assertion",
      );
      const payload = record(assertion.payload, "assertion.payload");
      noUnexpectedKeys(
        payload,
        [
          "object",
          "version",
          "alg",
          "kid",
          "key_version",
          "ring_revision",
          "mode",
          "audience",
          "q",
          "policy",
          "registry_revision",
          "security_revision",
          "auth",
          "transport",
          "consumer_context",
          "claims",
          "claims_digest",
          "times",
        ],
        "assertion.payload",
      );
      requireKeys(
        payload,
        [
          "object",
          "version",
          "alg",
          "kid",
          "key_version",
          "ring_revision",
          "mode",
          "audience",
          "q",
          "policy",
          "registry_revision",
          "security_revision",
          "auth",
          "transport",
          "consumer_context",
          "claims",
          "claims_digest",
          "times",
        ],
        "assertion.payload",
      );
      if (
        assertion.object !== "herald_ingress_assertion" ||
        assertion.version !== 2 ||
        assertion.alg !== "Ed25519" ||
        payload.object !== "herald_ingress_assertion_payload" ||
        payload.version !== 2 ||
        payload.alg !== "Ed25519" ||
        assertion.kid !== payload.kid
      )
        throw new HeraldConsumerClientError("invalid", "Herald v3 assertion identity is invalid.");
      boundedText(assertion.signature, "assertion.signature", MAX_ASSERTION_BYTES);
      for (const key of [
        "kid",
        "key_version",
        "ring_revision",
        "mode",
        "audience",
        "registry_revision",
        "security_revision",
      ])
        boundedText(payload[key], `assertion.payload.${key}`, 256);
      if (payload.kid !== assertion.kid)
        throw new HeraldConsumerClientError("invalid", "Herald v3 assertion key identity differs.");
      const auth = record(payload.auth, "assertion.auth");
      noUnexpectedKeys(
        auth,
        ["scheme", "verifier_version", "key_id", "key_version"],
        "assertion.auth",
      );
      requireKeys(auth, ["scheme", "verifier_version", "key_id", "key_version"], "assertion.auth");
      for (const key of ["scheme", "verifier_version", "key_id", "key_version"])
        boundedText(auth[key], `assertion.auth.${key}`, 256);
      const payloadQ = record(payload.q, "assertion.q");
      noUnexpectedKeys(
        payloadQ,
        ["service_instance_id", "customer_id", "endpoint_id", "incarnation"],
        "assertion.q",
      );
      requireKeys(
        payloadQ,
        ["service_instance_id", "customer_id", "endpoint_id", "incarnation"],
        "assertion.q",
      );
      if (q && !canonicalEqual(payloadQ, q, "assertion.q"))
        throw new HeraldConsumerClientError(
          "invalid",
          "Herald v3 queue identity differs from assertion.",
        );
      const queue: HeraldQueueIdentity = {
        serviceInstanceId: boundedText(
          payloadQ.service_instance_id,
          "assertion.q.service_instance_id",
          256,
        ),
        customerId: boundedText(payloadQ.customer_id, "assertion.q.customer_id", 256),
        endpointName: boundedText(payloadQ.endpoint_id, "assertion.q.endpoint_id", 256),
        incarnation: boundedText(payloadQ.incarnation, "assertion.q.incarnation", 256),
      };
      const policy = record(payload.policy, "assertion.policy");
      noUnexpectedKeys(policy, ["digest", "revision"], "assertion.policy");
      requireKeys(policy, ["digest", "revision"], "assertion.policy");
      const parsedPolicyDigest = digest(policy.digest, "assertion.policy.digest");
      if (
        parsedPolicyDigest !== policy.digest ||
        (projectedPolicyDigest !== undefined && policy.digest !== projectedPolicyDigest)
      )
        throw new HeraldConsumerClientError(
          "invalid",
          "Herald v3 policy digest differs from assertion.",
        );
      integer(policy.revision, "assertion.policy.revision", 1);
      const transport = record(payload.transport, "assertion.transport");
      noUnexpectedKeys(
        transport,
        [
          "transport_id",
          "message_id",
          "body_sha256",
          "body_length",
          "headers_sha256",
          "replay_generation",
        ],
        "assertion.transport",
      );
      requireKeys(
        transport,
        [
          "transport_id",
          "message_id",
          "body_sha256",
          "body_length",
          "headers_sha256",
          "replay_generation",
        ],
        "assertion.transport",
      );
      if (
        transport.transport_id !== transportId ||
        transport.message_id !== messageId ||
        transport.body_sha256 !== bodySha256 ||
        transport.body_length !== bodyLength ||
        transport.headers_sha256 !== headersSha256
      )
        throw new HeraldConsumerClientError(
          "invalid",
          "Herald v3 transport evidence differs from assertion.",
        );
      integer(transport.body_length, "assertion.transport.body_length");
      integer(transport.replay_generation, "assertion.transport.replay_generation");
      if (
        !canonicalEqual(payload.consumer_context, context, "assertion.consumer_context") ||
        !canonicalEqual(payload.claims, claims, "assertion.claims") ||
        payload.claims_digest !== claimsDigest
      )
        throw new HeraldConsumerClientError(
          "invalid",
          "Herald v3 signed evidence differs from projection.",
        );
      const times = record(payload.times, "assertion.times");
      noUnexpectedKeys(
        times,
        [
          "received_at",
          "verified_at",
          "issued_at",
          "provider_timestamp",
          "expires_at",
          "retention_expires_at",
        ],
        "assertion.times",
      );
      requireKeys(
        times,
        [
          "received_at",
          "verified_at",
          "issued_at",
          "provider_timestamp",
          "expires_at",
          "retention_expires_at",
        ],
        "assertion.times",
      );
      const receivedAtText = boundedText(times.received_at, "assertion.times.received_at", 20);
      const verifiedAt = decimalInteger(times.verified_at, "assertion.times.verified_at");
      const issuedAt = decimalInteger(times.issued_at, "assertion.times.issued_at");
      const expiresAt = decimalInteger(times.expires_at, "assertion.times.expires_at");
      const assertionRetention = decimalInteger(
        times.retention_expires_at,
        "assertion.times.retention_expires_at",
      );
      const receivedAt =
        projectedReceivedAt ?? decimalInteger(times.received_at, "assertion.times.received_at");
      const receivedAtNs = projectedReceivedAtNs ?? `${receivedAt}000000000`;
      const retentionExpiresAt = projectedRetentionExpiresAt ?? assertionRetention;
      const parsedLease: HeraldV3Lease = projectedLease
        ? {
            leaseId: boundedText(projectedLease.lease_id, "lease_id", 256),
            leaseEpoch: boundedText(projectedLease.lease_epoch, "lease_epoch", 20),
            leasedUntil: integer(projectedLease.leased_until, "leased_until"),
          }
        : { leaseId: "lease_pending", leaseEpoch: "0", leasedUntil: 0 };
      if (!/^(?:0|[1-9][0-9]{0,19})$/u.test(parsedLease.leaseEpoch))
        throw new HeraldConsumerClientError("invalid", "Herald v3 lease epoch is invalid.");
      if (times.provider_timestamp !== null)
        decimalInteger(times.provider_timestamp, "assertion.times.provider_timestamp");
      if (
        receivedAtText !== String(receivedAt) ||
        receivedAt > verifiedAt ||
        verifiedAt > issuedAt ||
        issuedAt > expiresAt ||
        expiresAt > assertionRetention ||
        assertionRetention !== retentionExpiresAt
      )
        throw new HeraldConsumerClientError(
          "invalid",
          "Herald v3 assertion timestamps are invalid.",
        );
      return {
        object: "herald_message",
        version: 3,
        q: queue,
        messageId,
        transportId,
        fingerprint,
        receivedAt,
        receivedAtNs,
        releaseDigest,
        releaseId,
        body,
        bodySha256,
        bodyLength,
        headers,
        headersSha256,
        policyDigest: parsedPolicyDigest,
        claims,
        claimsDigest,
        consumerContext: context,
        assertion,
        lease: parsedLease,
        retentionExpiresAt,
      } satisfies HeraldV3PollItem;
    });
    return {
      items,
      hasMore: response.has_more,
      queueDepth: integer(response.queue_depth, "queue_depth"),
      leaseEpoch,
    };
  }

  /** A non-consuming v3 queue probe used by source readiness checks. */
  async inspectV3(): Promise<HeraldV3EndpointInspection> {
    const result = await this.pollV3();
    return { queueDepth: result.queueDepth, leaseEpoch: result.leaseEpoch, items: result.items };
  }

  async leaseV3(
    messageId: string,
    consumerId: string,
    operationId?: string,
  ): Promise<HeraldV3Lease> {
    if (!/^consumer_[a-z0-9_-]{1,63}$/u.test(consumerId))
      throw new HeraldConsumerClientError("invalid", "Herald v3 consumer identity is invalid.");
    const idempotencyKey = v3OperationId(operationId);
    const response = await this.jsonRequest(`/v3/messages/${encodeURIComponent(messageId)}/lease`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({
        message_id: messageId,
        consumer_id: consumerId,
        idempotency_key: idempotencyKey,
      }),
    });
    noUnexpectedKeys(
      response,
      ["object", "lease_id", "lease_epoch", "leased_until"],
      "v3 lease envelope",
    );
    if (response.object !== "herald_lease")
      throw new HeraldConsumerClientError("invalid", "Herald v3 lease envelope is invalid.");
    const leaseEpoch = boundedText(response.lease_epoch, "lease_epoch", 20);
    if (!/^(?:0|[1-9][0-9]{0,19})$/u.test(leaseEpoch))
      throw new HeraldConsumerClientError("invalid", "Herald v3 lease epoch is invalid.");
    return {
      leaseId: boundedText(response.lease_id, "lease_id", 80),
      leaseEpoch,
      leasedUntil: integer(response.leased_until, "leased_until"),
      operationId: idempotencyKey,
    };
  }

  async settleV3(
    messageId: string,
    lease: HeraldV3Lease,
    outcome: "ack" | "retry" | "quarantine",
    operationId?: string,
  ): Promise<HeraldV3Settlement> {
    const idempotencyKey = v3OperationId(operationId);
    const response = await this.jsonRequest(
      `/v3/messages/${encodeURIComponent(messageId)}/settle`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({
          message_id: messageId,
          lease_id: lease.leaseId,
          lease_epoch: lease.leaseEpoch,
          outcome,
          idempotency_key: idempotencyKey,
        }),
      },
    );
    noUnexpectedKeys(
      response,
      ["object", "message_id", "outcome", "durable"],
      "v3 settlement envelope",
    );
    if (
      response.object !== "herald_settlement" ||
      response.message_id !== messageId ||
      response.outcome !== outcome ||
      typeof response.durable !== "boolean"
    )
      throw new HeraldConsumerClientError("invalid", "Herald v3 settlement envelope is invalid.");
    return { messageId, outcome, durable: response.durable };
  }

  async heartbeatV3(
    messageId: string,
    lease: HeraldV3Lease,
    extendSeconds: number,
    operationId?: string,
  ): Promise<HeraldV3Lease> {
    const extend = Math.min(Math.max(Math.floor(extendSeconds), 0), 3600);
    const idempotencyKey = v3OperationId(operationId);
    const response = await this.jsonRequest(
      `/v3/messages/${encodeURIComponent(messageId)}/heartbeat`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({
          message_id: messageId,
          lease_id: lease.leaseId,
          lease_epoch: lease.leaseEpoch,
          extend_seconds: extend,
          idempotency_key: idempotencyKey,
        }),
      },
    );
    noUnexpectedKeys(
      response,
      ["object", "lease_id", "lease_epoch", "leased_until"],
      "v3 heartbeat envelope",
    );
    if (response.object !== "herald_heartbeat" || response.lease_id !== lease.leaseId)
      throw new HeraldConsumerClientError("stale", "Herald v3 heartbeat lease changed.");
    const leaseEpoch = boundedText(response.lease_epoch, "lease_epoch", 20);
    if (leaseEpoch !== lease.leaseEpoch || !/^(?:0|[1-9][0-9]{0,19})$/u.test(leaseEpoch))
      throw new HeraldConsumerClientError("stale", "Herald v3 heartbeat epoch changed.");
    const leasedUntil = integer(response.leased_until, "leased_until");
    if (leasedUntil < lease.leasedUntil)
      throw new HeraldConsumerClientError("stale", "Herald v3 heartbeat shortened the lease.");
    return {
      leaseId: lease.leaseId,
      leaseEpoch,
      leasedUntil,
      ...(lease.operationId ? { operationId: lease.operationId } : {}),
      heartbeatOperationId: idempotencyKey,
    };
  }
}
