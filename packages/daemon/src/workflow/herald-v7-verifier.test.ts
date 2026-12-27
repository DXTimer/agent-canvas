import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { expect, test } from "bun:test";
import { verifyHeraldV7Message, HeraldVerificationError } from "./herald-v7-verifier";

const sortedJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${sortedJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
};

const sha = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const b64url = (value: Uint8Array) => Buffer.from(value).toString("base64url");

function fixture(queueRetentionSeconds = 3) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPublicKey = spki.subarray(-32);
  const kid = `hak_${sha(rawPublicKey)}`;
  const body = Buffer.from("hello");
  const messageId = "a".repeat(64);
  const requiredHeaders = { "x-hub-signature-256": `sha256=${"1".repeat(64)}` };
  const provenance = {
    object: "github_ingress_provenance",
    version: "v2",
    q: {
      service_instance_id: "service-1",
      customer_id: "customer-1",
      endpoint_name: "issues",
      incarnation: "inc-1",
    },
    message_id: messageId,
    provider: "github",
    profile: "github-hmac-sha256-v1",
    verifier_version: "herald-github-verifier-v1",
    event_contract: "github.issue.opened.v1",
    policy_revision: "1",
    registry_revision: "1",
    security_revision: "1",
    matched_provider_key_id: "github-key",
    matched_provider_key_version: "1",
    valid_result: "accepted",
    repository_id: "123",
    issue_id: "456",
    issue_number: "7",
    action: "opened",
    semantic_id: "2".repeat(64),
    raw_replay_id: "3".repeat(64),
    body_sha256: sha(body),
    body_length: String(body.length),
    required_headers: requiredHeaders,
    required_headers_jcs_sha256: sha(sortedJson(requiredHeaders)),
    received_at: "100",
    verified_at: "101",
    issued_at: "102",
    queue_expires_at: String(100 + queueRetentionSeconds),
    cryptographic_freshness: false,
    freshness_policy: { mode: "provider-delivery-not-fresh", max_age_seconds: "0" },
    authenticated_provider_delivery_id: null,
    unsigned_metadata: { delivery: "untrusted" },
  };
  const payload = {
    object: "herald_ingress_assertion_payload",
    version: "v2",
    alg: "Ed25519",
    kid,
    key_version: "1",
    signing_ring_revision: "1",
    audience: "audience-1",
    issued_at: "102",
    provenance,
  };
  const payloadBytes = Buffer.from(sortedJson(payload));
  const signed = Buffer.concat([Buffer.from("herald.ingress-assertion.v1\u0000"), payloadBytes]);
  const assertion = JSON.stringify({
    object: "herald_ingress_assertion",
    version: "v1",
    alg: "Ed25519",
    kid,
    payload: b64url(payloadBytes),
    signature: b64url(sign(null, signed, privateKey)),
    assertion_id: sha(signed),
  });
  return {
    message: {
      messageId: `msg_${messageId}`,
      fingerprint: `fp_${sha(body)}`,
      bodyBase64: body.toString("base64"),
      receivedAt: 100,
      deliverCount: 1,
      receiptHandle: "r".repeat(64),
      leaseExpiresAtMs: 200_000,
      incarnation: "inc-1",
      assertion,
    },
    context: {
      serviceInstanceId: "service-1",
      customerId: "customer-1",
      endpointName: "issues",
      incarnation: "inc-1",
      audience: "audience-1",
      ringRevision: 1,
      keys: [
        {
          kid,
          keyVersion: 1,
          publicKey: b64url(rawPublicKey),
          state: "active",
          ringRevision: 1,
          serviceInstanceId: "service-1",
        },
      ],
      nowMs: 200_000,
    },
  };
}

test("verifies a Herald v7 assertion with exact Q, canonical payload, key pin, and signed provenance", () => {
  const value = fixture();
  const verified = verifyHeraldV7Message(value.message, value.context);
  expect(verified.fields).toEqual({
    action: "opened",
    repositoryId: "123",
    issueId: "456",
    issueNumber: 7,
  });
  expect(verified.rawBodyDigest).toBe(
    `sha256:${"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"}`,
  );
});

test("wrong Q fails closed without treating signed metadata as a locator", () => {
  const value = fixture();
  const changedContext = { ...value.context, customerId: "customer-2" };
  expect(() => verifyHeraldV7Message(value.message, changedContext)).toThrow(
    HeraldVerificationError,
  );
});

test("a near-retention message signed by a historical verify_only key survives rotation", () => {
  const value = fixture(31 * 24 * 60 * 60 - 1);
  const { publicKey } = generateKeyPairSync("ed25519");
  const rawPublicKey = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const currentKey = {
    kid: `hak_${sha(rawPublicKey)}`,
    keyVersion: 2,
    publicKey: b64url(rawPublicKey),
    state: "active",
    ringRevision: 2,
    serviceInstanceId: "service-1",
  };
  const historicalKey = { ...value.context.keys[0]!, state: "verify_only" };
  expect(
    verifyHeraldV7Message(value.message, {
      ...value.context,
      ringRevision: 2,
      keys: [historicalKey, currentKey],
    }),
  ).toMatchObject({ messageId: value.message.messageId });
});
