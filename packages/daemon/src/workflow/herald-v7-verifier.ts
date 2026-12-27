import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import type {
  HeraldGitHubIssueOpenedFields,
  HeraldGitHubIssueOpenedProvenance,
  HeraldV7AssertionIdentity,
  HeraldQueueIdentity,
} from "@agent-canvas/shared";

const DOMAIN = Buffer.from("herald.ingress-assertion.v1\u0000", "utf8");
const MAX_PAYLOAD_BYTES = 16 * 1024;
const MAX_WIRE_BYTES = 32 * 1024;
const MAX_BODY_BYTES = 1024 * 1024;
const WIRE_MESSAGE_ID = /^msg_[0-9a-f]{64}$/u;
const WIRE_FINGERPRINT = /^fp_[0-9a-f]{64}$/u;
const HEX64 = /^[0-9a-f]{64}$/u;
const KEY_ID = /^hak_[0-9a-f]{64}$/u;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/u;
const MAX_RETENTION_SECONDS = 31 * 24 * 60 * 60;
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export type HeraldVerificationFailureCode =
  | "malformed"
  | "non_canonical"
  | "unknown_key"
  | "revoked_key"
  | "invalid_signature"
  | "wrong_origin"
  | "wrong_q"
  | "wrong_audience"
  | "stale_ring"
  | "future_assertion";

export class HeraldVerificationError extends Error {
  constructor(
    readonly code: HeraldVerificationFailureCode,
    message: string,
  ) {
    super(message);
    this.name = "HeraldVerificationError";
  }
}

export type HeraldLeasedMessage = {
  messageId: string;
  fingerprint: string;
  bodyBase64: string;
  receivedAt: number;
  deliverCount: number;
  receiptHandle: string;
  leaseExpiresAtMs: number;
  incarnation: string;
  assertion: string;
  provenance?: unknown;
};

export type HeraldAssertionKey = {
  kid: string;
  keyVersion: number;
  publicKey: string;
  state: string;
  ringRevision: number;
  serviceInstanceId: string;
};

export type HeraldVerificationContext = {
  serviceInstanceId: string;
  customerId: string;
  endpointName: string;
  incarnation: string;
  audience: string;
  ringRevision: number;
  keys: readonly HeraldAssertionKey[];
  nowMs?: number;
};

export type VerifiedHeraldIssueOpened = {
  rawBody: Uint8Array;
  rawBodyDigest: `sha256:${string}`;
  assertion: HeraldV7AssertionIdentity;
  provenance: HeraldGitHubIssueOpenedProvenance;
  fields: HeraldGitHubIssueOpenedFields;
  messageId: string;
  observedAt: string;
};

function fail(code: HeraldVerificationFailureCode, message: string): never {
  throw new HeraldVerificationError(code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactObject(value: unknown, expected: readonly string[], label: string) {
  if (!isRecord(value)) fail("malformed", `${label} must be an object.`);
  const keys = Reflect.ownKeys(value);
  const allowed = new Set(expected);
  if (
    keys.length !== expected.length ||
    keys.some((key) => typeof key !== "string" || !allowed.has(key))
  ) {
    fail("malformed", `${label} has an undeclared or missing member.`);
  }
  return value;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) {
    fail("malformed", `${label} must be bounded text.`);
  }
  return value;
}

function decimal(value: unknown, label: string): number {
  const raw = text(value, label);
  if (!DECIMAL.test(raw)) fail("malformed", `${label} must be canonical decimal text.`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) fail("malformed", `${label} is outside the safe range.`);
  return parsed;
}

function decodeBase64Url(value: unknown, maxBytes: number, label: string): Uint8Array {
  if (typeof value !== "string" || value.length > Math.ceil((maxBytes * 4) / 3) + 4) {
    fail("malformed", `${label} is oversized.`);
  }
  const raw = value;
  if (raw.includes("=") || !/^[A-Za-z0-9_-]*$/u.test(raw)) {
    fail("malformed", `${label} is not unpadded base64url.`);
  }
  let decoded: Buffer;
  try {
    decoded = Buffer.from(raw, "base64url");
  } catch {
    fail("malformed", `${label} is not valid base64url.`);
  }
  if (decoded.byteLength > maxBytes || decoded.toString("base64url") !== raw) {
    fail("malformed", `${label} is non-canonical or oversized.`);
  }
  return decoded;
}

function parseStrictJson(raw: string, label: string): unknown {
  let index = 0;
  const whitespace = () => {
    while (/\s/u.test(raw[index] ?? "")) index += 1;
  };
  const parseString = (): string => {
    const start = index;
    if (raw[index] !== '"') fail("malformed", `${label} has an invalid string.`);
    index += 1;
    while (index < raw.length) {
      const character = raw[index];
      if (character === "\\") {
        index += 2;
        continue;
      }
      if (character === '"') {
        index += 1;
        try {
          return JSON.parse(raw.slice(start, index)) as string;
        } catch {
          fail("malformed", `${label} has an invalid string escape.`);
        }
      }
      if ((character?.charCodeAt(0) ?? 0) < 0x20)
        fail("malformed", `${label} has a control character.`);
      index += 1;
    }
    fail("malformed", `${label} has an unterminated string.`);
  };
  const parseValue = (): unknown => {
    whitespace();
    const character = raw[index];
    if (character === '"') return parseString();
    if (character === "{") {
      index += 1;
      const object: Record<string, unknown> = {};
      const keys = new Set<string>();
      whitespace();
      if (raw[index] === "}") {
        index += 1;
        return object;
      }
      while (index < raw.length) {
        whitespace();
        const key = parseString();
        if (!keys.add(key)) fail("malformed", `${label} repeats member ${key}.`);
        whitespace();
        if (raw[index++] !== ":") fail("malformed", `${label} misses a colon.`);
        object[key] = parseValue();
        whitespace();
        if (raw[index] === "}") {
          index += 1;
          return object;
        }
        if (raw[index++] !== ",") fail("malformed", `${label} misses an object separator.`);
      }
      fail("malformed", `${label} has an unterminated object.`);
    }
    if (character === "[") {
      index += 1;
      const array: unknown[] = [];
      whitespace();
      if (raw[index] === "]") {
        index += 1;
        return array;
      }
      while (index < raw.length) {
        array.push(parseValue());
        whitespace();
        if (raw[index] === "]") {
          index += 1;
          return array;
        }
        if (raw[index++] !== ",") fail("malformed", `${label} misses an array separator.`);
      }
      fail("malformed", `${label} has an unterminated array.`);
    }
    if (raw.startsWith("true", index)) {
      index += 4;
      return true;
    }
    if (raw.startsWith("false", index)) {
      index += 5;
      return false;
    }
    if (raw.startsWith("null", index)) {
      index += 4;
      return null;
    }
    const number = raw
      .slice(index)
      .match(/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/u)?.[0];
    if (number) {
      index += number.length;
      const parsed = Number(number);
      if (!Number.isFinite(parsed)) fail("malformed", `${label} contains a non-finite number.`);
      return parsed;
    }
    fail("malformed", `${label} contains an invalid value.`);
  };
  const value = parseValue();
  whitespace();
  if (index !== raw.length) fail("malformed", `${label} has trailing bytes.`);
  return value;
}

function jcs(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("malformed", "JCS cannot encode a non-finite number.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(jcs).join(",")}]`;
  if (!isRecord(value)) fail("malformed", "JCS cannot encode this value.");
  return `{${Object.keys(value)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map((key) => `${JSON.stringify(key)}:${jcs(value[key])}`)
    .join(",")}}`;
}

function sha256(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function parsePublicKey(value: string): ReturnType<typeof createPublicKey> {
  const bytes = decodeBase64Url(value, 32, "public_key");
  return createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(bytes)]),
    format: "der",
    type: "spki",
  });
}

function queueFrom(value: unknown): HeraldQueueIdentity {
  const q = exactObject(
    value,
    ["service_instance_id", "customer_id", "endpoint_name", "incarnation"],
    "provenance.q",
  );
  return {
    serviceInstanceId: text(q.service_instance_id, "q.service_instance_id"),
    customerId: text(q.customer_id, "q.customer_id"),
    endpointName: text(q.endpoint_name, "q.endpoint_name"),
    incarnation: text(q.incarnation, "q.incarnation"),
  };
}

export function verifyHeraldV7Message(
  message: HeraldLeasedMessage,
  context: HeraldVerificationContext,
): VerifiedHeraldIssueOpened {
  if (!WIRE_MESSAGE_ID.test(message.messageId) || !WIRE_FINGERPRINT.test(message.fingerprint)) {
    fail("malformed", "Herald message identity is not canonical.");
  }
  if (
    typeof message.assertion !== "string" ||
    typeof message.bodyBase64 !== "string" ||
    typeof message.incarnation !== "string"
  ) {
    fail("malformed", "Herald leased message fields are invalid.");
  }
  if (message.incarnation !== context.incarnation)
    fail("wrong_origin", "Herald incarnation differs from the pinned Q.");
  if (
    !Number.isSafeInteger(message.receivedAt) ||
    message.receivedAt < 0 ||
    !Number.isSafeInteger(message.deliverCount) ||
    message.deliverCount < 1
  ) {
    fail("malformed", "Herald message metadata is invalid.");
  }
  const bodyRaw = message.bodyBase64;
  if (
    typeof bodyRaw !== "string" ||
    bodyRaw.length === 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/u.test(bodyRaw)
  ) {
    fail("malformed", "Herald message body is not canonical base64.");
  }
  let rawBody: Uint8Array;
  try {
    rawBody = Buffer.from(bodyRaw, "base64");
  } catch {
    fail("malformed", "Herald message body is not valid base64.");
  }
  if (rawBody.byteLength > MAX_BODY_BYTES || Buffer.from(rawBody).toString("base64") !== bodyRaw) {
    fail("malformed", "Herald message body is non-canonical or oversized.");
  }
  const bodyDigest = sha256(rawBody);
  if (bodyDigest !== message.fingerprint.slice(3))
    fail("malformed", "Herald fingerprint does not match the body.");
  const assertionRaw = Buffer.from(message.assertion, "utf8");
  if (assertionRaw.byteLength === 0 || assertionRaw.byteLength > MAX_WIRE_BYTES)
    fail("malformed", "Herald assertion is oversized.");
  const outer = exactObject(
    parseStrictJson(message.assertion, "Herald assertion"),
    ["object", "version", "alg", "kid", "payload", "signature", "assertion_id"],
    "assertion",
  );
  if (
    text(outer.object, "assertion.object") !== "herald_ingress_assertion" ||
    text(outer.version, "assertion.version") !== "v1" ||
    text(outer.alg, "assertion.alg") !== "Ed25519"
  ) {
    fail("malformed", "Herald assertion descriptor is invalid.");
  }
  const kid = text(outer.kid, "assertion.kid");
  if (!KEY_ID.test(kid)) fail("malformed", "Herald assertion kid is invalid.");
  const payloadBytes = decodeBase64Url(outer.payload, MAX_PAYLOAD_BYTES, "assertion.payload");
  const payloadRaw = Buffer.from(payloadBytes).toString("utf8");
  const payload = parseStrictJson(payloadRaw, "assertion.payload");
  if (jcs(payload) !== payloadRaw)
    fail("non_canonical", "Herald assertion payload is not RFC8785 canonical.");
  const payloadObject = exactObject(
    payload,
    [
      "object",
      "version",
      "alg",
      "kid",
      "key_version",
      "signing_ring_revision",
      "audience",
      "issued_at",
      "provenance",
    ],
    "assertion payload",
  );
  if (
    text(payloadObject.object, "payload.object") !== "herald_ingress_assertion_payload" ||
    text(payloadObject.version, "payload.version") !== "v2" ||
    text(payloadObject.alg, "payload.alg") !== "Ed25519" ||
    text(payloadObject.kid, "payload.kid") !== kid
  ) {
    fail("malformed", "Herald assertion payload descriptor is invalid.");
  }
  const keyVersion = decimal(payloadObject.key_version, "payload.key_version");
  const ringRevision = decimal(
    payloadObject.signing_ring_revision,
    "payload.signing_ring_revision",
  );
  const issuedAt = decimal(payloadObject.issued_at, "payload.issued_at");
  if (text(payloadObject.audience, "payload.audience") !== context.audience)
    fail("wrong_audience", "Herald assertion audience differs from the pinned audience.");
  if (ringRevision > context.ringRevision)
    fail("stale_ring", "Herald assertion ring is newer than the pinned ring.");
  const key = context.keys.find((candidate) => candidate.kid === kid);
  if (!key) fail("unknown_key", "Herald assertion kid is not pinned.");
  if (key.state === "revoked") fail("revoked_key", "Herald assertion kid is revoked.");
  if (key.state !== "active" && key.state !== "verify_only")
    fail("unknown_key", "Herald assertion key state is not verifiable.");
  if (
    key.keyVersion !== keyVersion ||
    key.serviceInstanceId !== context.serviceInstanceId ||
    key.ringRevision > context.ringRevision
  )
    fail("unknown_key", "Herald assertion key metadata does not match the pin.");
  const publicKeyBytes = decodeBase64Url(key.publicKey, 32, "public_key");
  if (kid !== `hak_${sha256(publicKeyBytes)}`)
    fail("unknown_key", "Herald assertion kid is not bound to the pinned public key.");
  const provenanceObject = exactObject(
    payloadObject.provenance,
    [
      "object",
      "version",
      "q",
      "message_id",
      "provider",
      "profile",
      "verifier_version",
      "event_contract",
      "policy_revision",
      "registry_revision",
      "security_revision",
      "matched_provider_key_id",
      "matched_provider_key_version",
      "valid_result",
      "repository_id",
      "issue_id",
      "issue_number",
      "action",
      "semantic_id",
      "raw_replay_id",
      "body_sha256",
      "body_length",
      "required_headers",
      "required_headers_jcs_sha256",
      "received_at",
      "verified_at",
      "issued_at",
      "queue_expires_at",
      "cryptographic_freshness",
      "freshness_policy",
      "authenticated_provider_delivery_id",
      "unsigned_metadata",
    ],
    "provenance",
  );
  const q = queueFrom(provenanceObject.q);
  if (
    q.serviceInstanceId !== context.serviceInstanceId ||
    q.customerId !== context.customerId ||
    q.endpointName !== context.endpointName ||
    q.incarnation !== context.incarnation
  )
    fail("wrong_q", "Herald assertion Q differs from the pinned Q.");
  if (text(provenanceObject.message_id, "provenance.message_id") !== message.messageId.slice(4))
    fail("malformed", "Herald message id is not bound to provenance.");
  if (
    text(provenanceObject.provider, "provenance.provider") !== "github" ||
    text(provenanceObject.profile, "provenance.profile") !== "github-hmac-sha256-v1" ||
    text(provenanceObject.verifier_version, "provenance.verifier_version") !==
      "herald-github-verifier-v1" ||
    text(provenanceObject.event_contract, "provenance.event_contract") !==
      "github.issue.opened.v1" ||
    text(provenanceObject.valid_result, "provenance.valid_result") !== "accepted" ||
    text(provenanceObject.action, "provenance.action") !== "opened"
  )
    fail("malformed", "Herald provenance contract is not the curated GitHub issue contract.");
  for (const field of [
    "policy_revision",
    "registry_revision",
    "security_revision",
    "matched_provider_key_version",
    "body_length",
    "received_at",
    "verified_at",
    "issued_at",
    "queue_expires_at",
  ])
    decimal(provenanceObject[field], `provenance.${field}`);
  const receivedAt = decimal(provenanceObject.received_at, "provenance.received_at");
  const verifiedAt = decimal(provenanceObject.verified_at, "provenance.verified_at");
  const provenanceIssuedAt = decimal(provenanceObject.issued_at, "provenance.issued_at");
  const queueExpiresAt = decimal(provenanceObject.queue_expires_at, "provenance.queue_expires_at");
  const nowSeconds = Math.floor((context.nowMs ?? Date.now()) / 1000);
  if (
    receivedAt !== message.receivedAt ||
    receivedAt > verifiedAt ||
    verifiedAt > provenanceIssuedAt ||
    provenanceIssuedAt > queueExpiresAt ||
    provenanceIssuedAt !== issuedAt ||
    queueExpiresAt - receivedAt > MAX_RETENTION_SECONDS ||
    issuedAt > nowSeconds + 300
  )
    fail(
      issuedAt > nowSeconds + 300 ? "future_assertion" : "malformed",
      "Herald provenance timestamps are invalid.",
    );
  if (
    text(provenanceObject.body_sha256, "provenance.body_sha256") !== bodyDigest ||
    decimal(provenanceObject.body_length, "provenance.body_length") !== rawBody.byteLength ||
    !HEX64.test(text(provenanceObject.semantic_id, "provenance.semantic_id")) ||
    !HEX64.test(text(provenanceObject.raw_replay_id, "provenance.raw_replay_id"))
  )
    fail("malformed", "Herald provenance body or identity evidence is invalid.");
  const requiredHeaders = exactObject(
    provenanceObject.required_headers,
    ["x-hub-signature-256"],
    "provenance.required_headers",
  );
  const signatureHeader = text(
    requiredHeaders["x-hub-signature-256"],
    "required_headers.x-hub-signature-256",
  );
  if (
    !/^sha256=[0-9a-f]{64}$/u.test(signatureHeader) ||
    text(provenanceObject.required_headers_jcs_sha256, "provenance.required_headers_jcs_sha256") !==
      sha256(jcs(requiredHeaders))
  )
    fail("malformed", "Herald required-header evidence is invalid.");
  const freshness = exactObject(
    provenanceObject.freshness_policy,
    ["mode", "max_age_seconds"],
    "provenance.freshness_policy",
  );
  if (
    text(freshness.mode, "freshness_policy.mode") !== "provider-delivery-not-fresh" ||
    text(freshness.max_age_seconds, "freshness_policy.max_age_seconds") !== "0" ||
    provenanceObject.cryptographic_freshness !== false ||
    provenanceObject.authenticated_provider_delivery_id !== null ||
    !isRecord(provenanceObject.unsigned_metadata)
  )
    fail("malformed", "Herald freshness policy is invalid.");
  const signature = decodeBase64Url(outer.signature, 64, "assertion.signature");
  if (signature.byteLength !== 64)
    fail("invalid_signature", "Herald assertion signature length is invalid.");
  const signed = Buffer.concat([DOMAIN, payloadBytes]);
  if (text(outer.assertion_id, "assertion.assertion_id") !== sha256(signed))
    fail("invalid_signature", "Herald assertion id is invalid.");
  try {
    if (!verifySignature(null, signed, parsePublicKey(key.publicKey), Buffer.from(signature)))
      fail("invalid_signature", "Herald assertion signature is invalid.");
  } catch (error) {
    if (error instanceof HeraldVerificationError) throw error;
    fail("invalid_signature", "Herald assertion signature is invalid.");
  }
  const fields: HeraldGitHubIssueOpenedFields = {
    action: "opened",
    repositoryId: text(provenanceObject.repository_id, "provenance.repository_id"),
    issueId: text(provenanceObject.issue_id, "provenance.issue_id"),
    issueNumber: decimal(provenanceObject.issue_number, "provenance.issue_number"),
  };
  if (
    !/^[0-9]{1,30}$/u.test(fields.repositoryId) ||
    !/^[0-9]{1,30}$/u.test(fields.issueId) ||
    fields.issueNumber < 1
  )
    fail("malformed", "Herald GitHub issue claims are invalid.");
  const provenance: HeraldGitHubIssueOpenedProvenance = {
    object: "github_ingress_provenance",
    version: "v2",
    q,
    messageId: text(provenanceObject.message_id, "provenance.message_id"),
    provider: "github",
    profile: "github-hmac-sha256-v1",
    verifierVersion: "herald-github-verifier-v1",
    eventContract: "github.issue.opened.v1",
    policyRevision: text(provenanceObject.policy_revision, "provenance.policy_revision"),
    registryRevision: text(provenanceObject.registry_revision, "provenance.registry_revision"),
    securityRevision: text(provenanceObject.security_revision, "provenance.security_revision"),
    matchedProviderKeyId: text(
      provenanceObject.matched_provider_key_id,
      "provenance.matched_provider_key_id",
    ),
    matchedProviderKeyVersion: text(
      provenanceObject.matched_provider_key_version,
      "provenance.matched_provider_key_version",
    ),
    validResult: "accepted",
    repositoryId: fields.repositoryId,
    issueId: fields.issueId,
    issueNumber: String(fields.issueNumber),
    action: "opened",
    semanticId: text(provenanceObject.semantic_id, "provenance.semantic_id"),
    rawReplayId: text(provenanceObject.raw_replay_id, "provenance.raw_replay_id"),
    bodySha256: bodyDigest,
    bodyLength: String(rawBody.byteLength),
    requiredHeaders: { "x-hub-signature-256": signatureHeader },
    requiredHeadersJcsSha256: text(
      provenanceObject.required_headers_jcs_sha256,
      "provenance.required_headers_jcs_sha256",
    ),
    receivedAt: String(receivedAt),
    verifiedAt: String(verifiedAt),
    issuedAt: String(issuedAt),
    queueExpiresAt: String(queueExpiresAt),
    cryptographicFreshness: false,
    freshnessPolicy: { mode: "provider-delivery-not-fresh", maxAgeSeconds: "0" },
    authenticatedProviderDeliveryId: null,
    unsignedMetadata: provenanceObject.unsigned_metadata as Record<string, unknown>,
  };
  return {
    rawBody,
    rawBodyDigest: `sha256:${bodyDigest}`,
    assertion: {
      object: "herald_ingress_assertion",
      version: "v1",
      algorithm: "Ed25519",
      assertionId: text(outer.assertion_id, "assertion.assertion_id"),
      kid,
      keyVersion,
      signingRingRevision: ringRevision,
      audience: text(payloadObject.audience, "payload.audience"),
      issuedAt,
      raw: assertionRaw,
      digest: `sha256:${sha256(assertionRaw)}`,
    },
    provenance,
    fields,
    messageId: message.messageId,
    observedAt: new Date(receivedAt * 1000).toISOString(),
  };
}
