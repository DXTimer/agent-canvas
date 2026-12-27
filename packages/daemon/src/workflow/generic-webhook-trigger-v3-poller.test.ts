import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { canonicalWorkflowJson, type GenericWebhookOutputContract } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import issueFixture from "../../../../docs/contracts/generic-webhook-trigger-v3/fixtures/github.issue.opened@1.json";
import livePollFixture from "../../../../docs/contracts/generic-webhook-trigger-v3/fixtures/herald.live.poll.omitted-projection@1.json";
import { HeraldConsumerClient } from "./herald-consumer-client";
import {
  admissionFrom,
  createGenericWebhookTriggerV3Poller,
  heraldV3HeartbeatExtensionSeconds,
} from "./generic-webhook-trigger-v3-poller";
import { BUILTIN_GITHUB_ISSUE_OPENED } from "./generic-webhook-trigger-v3-builtins";
import {
  createGenericWebhookRelease,
  createGenericWebhookTriggerService,
  evaluateGenericWebhookManifest,
} from "./generic-webhook-trigger-v3";

const issueBody = Buffer.from(
  JSON.stringify({
    action: "opened",
    repository: { id: 7001, archived: false },
    issue: { id: 9001, archived: false, state: "open" },
    sender: { id: 99 },
  }),
);
const issueOutputContract = issueFixture.output_contract as unknown as GenericWebhookOutputContract;

function sha256(value: unknown): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex")}`;
}

function bodySha256(body: Buffer): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(body).digest("hex")}`;
}

test("generic webhook heartbeat never asks Herald to shorten the current deadline", () => {
  expect(heraldV3HeartbeatExtensionSeconds(1_300, 1_015)).toBe(286);
  expect(1_015 + heraldV3HeartbeatExtensionSeconds(1_300, 1_015)!).toBeGreaterThan(1_300);
  expect(heraldV3HeartbeatExtensionSeconds(1_015, 1_015)).toBeUndefined();
  expect(heraldV3HeartbeatExtensionSeconds(5_000, 1_015)).toBeUndefined();
});

test("live Herald v3 projection parses into an admitted message with signed provenance", async () => {
  const client = new HeraldConsumerClient({
    dataUrl: "https://herald.example",
    endpointName: "end_fixture",
    credentialRef: "broker-ref",
    resolveCredential: () => "consumer-secret",
    fetchImpl: (async () =>
      new Response(JSON.stringify(livePollFixture.response), {
        status: 200,
      })) as unknown as typeof fetch,
  });
  const item = (await client.pollV3()).items[0]!;
  const message = admissionFrom(item, {
    leaseId: "lease_live",
    leaseEpoch: "13",
    leasedUntil: 1735689660,
  });

  expect(message.release_digest).toBe(item.consumerContext.release_digest as `sha256:${string}`);
  expect(message.consumer_context.release_id).toBe("rel_issue");
  expect(message.q.endpoint_id).toBe("end_fixture");
  expect(message.fingerprint).toBe(`fp_${message.body_sha256.slice("sha256:".length)}`);
  expect(message.claims[0]).toMatchObject({
    id: "c_action",
    integrity: "authenticated_body",
    authority: "authenticated",
  });
  expect(message.assertion.payload.consumer_context).toEqual(message.consumer_context);
  expect(message.lease).toEqual({
    lease_id: "lease_live",
    lease_epoch: "13",
    leased_until: 1735689660,
  });
});

test("poller crosses the v3 HTTP lease, admission, dispatch, and ACK boundary", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const q = {
    service_instance_id: "svc_fixture",
    customer_id: "cus_fixture",
    endpoint_id: "end_fixture",
    incarnation: "inc_fixture",
  };
  const workflowDigest = `fnv1a64:${"a".repeat(16)}` as `fnv1a64:${string}`;
  const release = createGenericWebhookRelease({
    manifest: BUILTIN_GITHUB_ISSUE_OPENED.manifest,
    policy: BUILTIN_GITHUB_ISSUE_OPENED.policy,
    output_contract: issueOutputContract,
    binding: {
      object: "canvas_workflow_binding",
      format_version: 1,
      binding_id: "bnd_fixture",
      workflow_id: "wf_fixture",
      workflow_version: 2,
      workflow_digest: workflowDigest,
      trigger_id: "trg_issue",
      source_id: "src_github",
      source_revision: 3,
      binding_revision: 1,
      authorization_scope_id: "scope_github_issue",
      state: "draft",
      created_at: "2026-09-17T00:00:00.000Z",
      input_map: BUILTIN_GITHUB_ISSUE_OPENED.manifest.extract,
    },
    workflow_digest: workflowDigest,
    author: "poller-test",
    created_at: "2026-09-17T00:00:00.000Z",
    release_id: "rel_poller_fixture",
  });
  const pollerBox: { current?: ReturnType<typeof createGenericWebhookTriggerV3Poller> } = {};
  let workflowRunId = "";
  let settlementCount = 0;
  const service = createGenericWebhookTriggerService({
    db,
    lifecycleSecret: "lifecycle-secret",
    now: () => "2026-09-17T00:00:00.000Z",
    nowEpoch: () => 10,
    dispatch: async ({ invocation_id }) => {
      workflowRunId = `run_${invocation_id}`;
      return { invocation_id, workflow_run_id: workflowRunId };
    },
    settle: async (input) => {
      settlementCount += 1;
      return pollerBox.current!.settle({
        message_id: input.message_id,
        lease_id: input.lease_id,
        lease_epoch: input.lease_epoch,
        outcome: "ack",
      });
    },
  });
  service.publish({
    manifest: BUILTIN_GITHUB_ISSUE_OPENED.manifest,
    policy: BUILTIN_GITHUB_ISSUE_OPENED.policy,
    output_contract: issueOutputContract,
    binding: {
      object: "canvas_workflow_binding",
      format_version: 1,
      binding_id: "bnd_fixture",
      workflow_id: "wf_fixture",
      workflow_version: 2,
      workflow_digest: workflowDigest,
      trigger_id: "trg_issue",
      source_id: "src_github",
      source_revision: 3,
      binding_revision: 1,
      authorization_scope_id: "scope_github_issue",
      state: "draft",
      created_at: "2026-09-17T00:00:00.000Z",
      input_map: BUILTIN_GITHUB_ISSUE_OPENED.manifest.extract,
    },
    workflow_digest: workflowDigest,
    author: "poller-test",
    created_at: "2026-09-17T00:00:00.000Z",
    release_id: release.release_id,
  });
  const evaluation = evaluateGenericWebhookManifest({
    manifest: BUILTIN_GITHUB_ISSUE_OPENED.manifest,
    policy: BUILTIN_GITHUB_ISSUE_OPENED.policy,
    body: issueBody,
    headers: {},
  });
  const bodySha = bodySha256(issueBody);
  const transportId = `trn_${createHash("sha256")
    .update(
      canonicalWorkflowJson({
        q,
        body_sha256: bodySha,
        replay_generation: 0,
        manual_nonce_or_null: null,
      }),
    )
    .digest("hex")}`;
  const messageId = `msg_${createHash("sha256")
    .update(canonicalWorkflowJson({ transport_id: transportId, body_sha256: bodySha }))
    .digest("hex")}`;
  const context = {
    source_id: release.source_id,
    source_revision: release.source_revision,
    release_id: release.release_id,
    release_digest: release.release_digest,
    workflow_id: release.workflow_id,
    workflow_version: release.workflow_version,
    workflow_digest: release.workflow_digest,
    trigger_id: release.trigger_id,
    binding_id: release.binding_id,
    binding_revision: release.binding_revision,
    output_contract_digest: release.output_contract_digest,
    semantic_definition_digest: release.semantic_definition_digest,
    authorization_scope_id: release.authorization_scope_id,
    admission_fence: 1,
  };
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicKeyBytes = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const payload = {
    object: "herald_ingress_assertion_payload",
    version: 2,
    alg: "Ed25519",
    kid: "hak_fixture",
    key_version: "1",
    ring_revision: "1",
    mode: "production",
    audience: q.endpoint_id,
    q,
    policy: { digest: BUILTIN_GITHUB_ISSUE_OPENED.manifest.transport.policy_digest, revision: 1 },
    registry_revision: "1",
    security_revision: "1",
    auth: {
      scheme: "github_hmac_sha256_v1",
      verifier_version: "1",
      key_id: "provider",
      key_version: "1",
    },
    transport: {
      transport_id: transportId,
      message_id: messageId,
      body_sha256: bodySha,
      body_length: issueBody.byteLength,
      headers_sha256: sha256({}),
      replay_generation: 0,
    },
    consumer_context: context,
    claims: evaluation.claims,
    claims_digest: sha256(evaluation.claims),
    times: {
      received_at: "1",
      verified_at: "1",
      issued_at: "1",
      provider_timestamp: null,
      expires_at: "9999",
      retention_expires_at: "9999",
    },
  };
  const assertion = {
    object: "herald_ingress_assertion",
    version: 2,
    alg: "Ed25519",
    kid: "hak_fixture",
    payload,
    signature: sign(
      null,
      Buffer.concat([
        Buffer.from("herald.ingress-assertion.v2\0"),
        Buffer.from(canonicalWorkflowJson(payload)),
      ]),
      privateKey,
    ).toString("base64url"),
  };
  const item = {
    object: "herald_message",
    version: 3,
    q,
    message_id: messageId,
    transport_id: transportId,
    fingerprint: `fp_${bodySha.slice("sha256:".length)}`,
    received_at: 1,
    received_at_ns: "1000000000",
    release_digest: release.release_digest,
    release_id: release.release_id,
    body: issueBody.toString("base64url"),
    body_sha256: bodySha,
    body_length: issueBody.byteLength,
    headers: {},
    headers_sha256: sha256({}),
    policy_digest: BUILTIN_GITHUB_ISSUE_OPENED.manifest.transport.policy_digest,
    claims: evaluation.claims,
    claims_digest: sha256(evaluation.claims),
    consumer_context: context,
    assertion,
    retention_expires_at: 9999,
  };
  db.prepare(
    `INSERT INTO workflow_herald_sources
     (id, integration_id, integration_definition_id, integration_definition_version,
      herald_service_id, customer_id, endpoint_name, endpoint_incarnation, q, repository_id,
      audience, host_id, owner_epoch, revision, authorization_binding_id,
      authorization_binding_revision, authorization_binding_digest, authorization_status,
      status, created_at, updated_at, consumer_data_url, consumer_credential_ref,
      pinned_service_instance_id, pinned_audience, pinned_ring_revision,
      pinned_assertion_keys_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "source-1",
    "integration-1",
    "definition-1",
    1,
    q.service_instance_id,
    q.customer_id,
    q.endpoint_id,
    q.incarnation,
    canonicalWorkflowJson(q),
    "7001",
    q.endpoint_id,
    "host-1",
    1,
    3,
    "auth-binding-1",
    1,
    "sha256:" + "a".repeat(64),
    "active",
    "active",
    "2026-09-17T00:00:00.000Z",
    "2026-09-17T00:00:00.000Z",
    "https://herald.example",
    "consumer-ref",
    q.service_instance_id,
    q.endpoint_id,
    1,
    JSON.stringify([
      { kid: "hak_fixture", keyVersion: 1, publicKey: publicKeyBytes.toString("base64url") },
    ]),
  );
  let settlementRequest: Record<string, unknown> | undefined;
  const fetchImpl = (async (input, init) => {
    const url = String(input);
    if (url.endsWith("/messages"))
      return new Response(
        JSON.stringify({
          object: "herald_poll",
          data: [item],
          has_more: false,
          queue_depth: 1,
          lease_epoch: "1",
        }),
        { status: 200 },
      );
    if (url.endsWith("/lease"))
      return new Response(
        JSON.stringify({
          object: "herald_lease",
          lease_id: "lease_fixture",
          lease_epoch: "2",
          leased_until: 1000,
        }),
        { status: 200 },
      );
    settlementRequest = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        object: "herald_settlement",
        message_id: messageId,
        outcome: settlementRequest.outcome,
        durable: true,
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  const poller = createGenericWebhookTriggerV3Poller({
    db,
    service,
    localHostId: "host-1",
    lifecycleSecret: "lifecycle-secret",
    resolveCredential: () => "consumer-secret",
    fetchImpl,
    now: () => 10,
  });
  pollerBox.current = poller;
  expect(await poller.runOnce()).toBe(1);
  expect(workflowRunId).toMatch(/^run_/u);
  expect(settlementCount).toBe(1);
  expect(settlementRequest).toMatchObject({
    message_id: messageId,
    lease_id: "lease_fixture",
    lease_epoch: "2",
    outcome: "ack",
  });
  expect(
    db.prepare("SELECT state FROM canvas_trigger_inbox WHERE message_id = ?").get(messageId),
  ).toEqual({ state: "admitted" });
  expect(
    db
      .prepare("SELECT state FROM canvas_trigger_dispatch_deliveries WHERE message_id = ?")
      .get(messageId),
  ).toEqual({ state: "acked" });
  expect(
    db
      .prepare("SELECT COUNT(*) AS count FROM canvas_trigger_consumer_leases WHERE message_id = ?")
      .get(messageId),
  ).toEqual({ count: 0 });
  poller.stop();
  db.close();
});
