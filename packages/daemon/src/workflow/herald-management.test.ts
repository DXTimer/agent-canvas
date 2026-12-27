import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import apiRoutesFixture from "../../../../docs/contracts/generic-webhook-trigger-v3/fixtures/api.routes@1.json";
import issueFixture from "../../../../docs/contracts/generic-webhook-trigger-v3/fixtures/github.issue.opened@1.json";
import type { GenericWebhookOutputContract } from "@agent-canvas/shared";
import { BUILTIN_GITHUB_ISSUE_OPENED } from "./generic-webhook-trigger-v3-builtins";
import { createGenericWebhookTriggerService } from "./generic-webhook-trigger-v3";
import type { WorkflowExecutableDocument, WorkflowHeraldSource } from "@agent-canvas/shared";
import { canonicalWorkflowJson, workflowExecutableDigest } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { installWorkflowHeraldSource } from "./herald-trigger-admission";
import { createWorkflowHeraldManagementService } from "./herald-management";
import {
  createWorkflowHeraldTriggerWorker,
  type HeraldTriggerWorkerDatabase,
} from "./herald-trigger-worker";
import { HeraldConsumerClient } from "./herald-consumer-client";
import type {
  HeraldAssertionKeyResponse,
  HeraldConsumerClient as HeraldConsumerClientType,
  HeraldEndpointInspection,
} from "./herald-consumer-client";

const NOW = "2026-09-15T10:00:00.000Z";
const key = { kid: `hak_${"a".repeat(64)}`, keyVersion: 1, publicKey: "A".repeat(43) };
const rotatedKey = { kid: `hak_${"b".repeat(64)}`, keyVersion: 2, publicKey: "B".repeat(43) };
const queue = {
  serviceInstanceId: "a".repeat(64),
  customerId: "customer-1",
  endpointName: "issues",
  incarnation: "inc-1",
};

const heraldV2Capabilities = {
  inspect: true,
  poll: true,
  ack: true,
  nack: true,
  heartbeat: true,
  batch_ack: true,
  dlq_inspect: true,
  dlq_replay: false,
  dlq_purge: false,
  activation: false,
  cli: false,
  mcp: false,
  ws: false,
};

function digest(value: string) {
  return `sha256:${createHash("sha256").update(value).digest("hex")}` as `sha256:${string}`;
}

const sourceHeraldV3PollItem = apiRoutesFixture.valid.find((item) => item.route_id === "poll")
  ?.response?.data?.[0];
if (!sourceHeraldV3PollItem) throw new Error("The Herald v3 poll fixture item is missing.");

function heraldV3PollItemWithPolicy(
  policyDigest: string,
  sourceRevision = 2,
): Record<string, unknown> {
  const item = JSON.parse(JSON.stringify(sourceHeraldV3PollItem)) as Record<string, unknown>;
  item.policy_digest = policyDigest;
  item.q = {
    service_instance_id: queue.serviceInstanceId,
    customer_id: queue.customerId,
    endpoint_id: queue.endpointName,
    incarnation: queue.incarnation,
  };
  const context = item.consumer_context as Record<string, unknown>;
  context.source_id = "source-1";
  context.source_revision = sourceRevision;
  context.workflow_digest = "fnv1a64:75ee6e03a4952203";
  const assertion = item.assertion as Record<string, unknown>;
  const payload = assertion.payload as Record<string, unknown>;
  payload.q = item.q;
  payload.audience = queue.endpointName;
  payload.consumer_context = context;
  (payload.policy as Record<string, unknown>).digest = policyDigest;
  return item;
}

function document(integrationId = "github-codex-accept-e"): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 2,
    title: "Issue workflow",
    triggers: [
      {
        id: "issue-opened",
        kind: "external_event",
        eventContract: { capabilityId: "github.issue.opened", version: 1 },
        integrationId,
        predicates: [],
        inputBindings: [
          { fieldId: "action", inputId: "action" },
          { fieldId: "repositoryId", inputId: "repositoryId" },
          { fieldId: "issueId", inputId: "issueId" },
          { fieldId: "issueNumber", inputId: "issueNumber" },
        ],
        runtimePolicy: {
          profile: { id: "profile-1", version: 1 },
          context: { kind: "fixed", contextId: "context-1" },
        },
        correlation: { kind: "event" },
        lateDelivery: { maxAgeMs: 60_000 },
      },
    ],
    inputs: [
      { id: "action", title: "Action", schema: { type: "string" }, required: true },
      { id: "repositoryId", title: "Repository", schema: { type: "string" }, required: true },
      { id: "issueId", title: "Issue", schema: { type: "string" }, required: true },
      { id: "issueNumber", title: "Number", schema: { type: "integer" }, required: true },
    ],
    outputs: [],
    steps: [
      {
        id: "triage",
        kind: "agent",
        title: "Triage",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
        objective: "Triage the issue.",
        execution: {
          profileId: "profile-1",
          context: { kind: "run_default" },
          capabilityReferences: [],
          skillReferences: [],
          mcpReferences: [],
          authority: { mode: "read_only" },
          limits: {},
          resultContract: { acceptance: "capture_only" },
        },
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

function pullRequestDocument(integrationId = "github-codex-accept-e"): WorkflowExecutableDocument {
  const base = document(integrationId);
  const baseTrigger = base.triggers.find((candidate) => candidate.kind === "external_event");
  if (!baseTrigger || baseTrigger.kind !== "external_event")
    throw new Error("Missing base trigger");
  return {
    ...base,
    title: "Pull request workflow",
    triggers: [
      {
        ...baseTrigger,
        id: "pull-request-opened",
        kind: "external_event" as const,
        eventContract: { capabilityId: "github.pull_request.lifecycle", version: 2 },
        predicates: [
          { fieldId: "action", operator: "equals", value: "opened" },
          { fieldId: "state", operator: "equals", value: "open" },
        ],
        inputBindings: [
          { fieldId: "action", inputId: "action" },
          { fieldId: "repositoryId", inputId: "repositoryId" },
          { fieldId: "pullRequestId", inputId: "pullRequestId" },
          { fieldId: "state", inputId: "state" },
        ],
      },
    ],
    inputs: [
      { id: "action", title: "Action", schema: { type: "string" }, required: true },
      { id: "repositoryId", title: "Repository", schema: { type: "string" }, required: true },
      { id: "pullRequestId", title: "Pull request", schema: { type: "string" }, required: true },
      { id: "state", title: "State", schema: { type: "string" }, required: true },
    ],
  };
}

function insertWorkflow(
  db: Database,
  workflowId: string,
  workflow: WorkflowExecutableDocument = document(),
) {
  const json = canonicalWorkflowJson(workflow);
  db.prepare(
    "INSERT INTO workflow_records (id, title, active_version, created_by_json, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)",
  ).run(workflowId, workflow.title, "{}", NOW, NOW);
  db.prepare(
    "INSERT INTO workflow_versions (workflow_id, version, schema_version, digest, source_draft_revision, executable_json, activated_by_json, activated_at) VALUES (?, 1, 2, ?, 1, ?, ?, ?)",
  ).run(workflowId, workflowExecutableDigest(workflow), json, "{}", NOW);
}

function setup() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const source: WorkflowHeraldSource = {
    id: "source-1",
    integrationId: "github-codex-accept-e",
    integrationDefinitionId: "herald",
    integrationDefinitionVersion: 7,
    queue,
    audience: "issues",
    repositoryId: "123",
    ownerHostId: "host-1",
    ownerEpoch: 1,
    sourceRevision: 1,
    authorizationBindingId: "auth-1",
    authorizationBindingRevision: 1,
    authorizationBindingDigest: digest("auth"),
    authorizationStatus: "active",
    status: "disabled",
    consumer: {
      dataUrl: "https://herald.example",
      credentialRef: "keychain:herald",
      pinnedServiceInstanceId: queue.serviceInstanceId,
      pinnedAudience: "issues",
      pinnedRingRevision: 1,
      pinnedAssertionKeys: [key],
    },
  };
  installWorkflowHeraldSource(db, source, NOW);
  db.prepare(
    `INSERT INTO provider_instances
     (id, kind, host_id, label, transport, config, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run("provider-1", "codex", "host-1", "Provider", "codex-app-server", "{}", 1, NOW, NOW);
  db.prepare(
    `INSERT INTO workflow_execution_profiles
     (id, version, title, provider_instance_id, provider_transport, provider_config_digest,
      runtime_adapter, runtime_mode, model, digest, created_by_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "profile-1",
    1,
    "Profile",
    "provider-1",
    "codex-app-server",
    "a".repeat(64),
    "codex-app-server",
    "approval-required",
    "model",
    "profile-digest",
    "{}",
    NOW,
  );
  db.prepare(
    `INSERT INTO filesystem_contexts
     (id, host_id, path, type, label, repo_json, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run("context-1", "host-1", "/workspace", "repo_main", "Workspace", "{}", NOW, NOW);
  const checks: Array<{ url: string }> = [];
  const client = {
    inspect: async () => {
      checks.push({ url: "inspect" });
      return {
        ...queue,
        capabilities: heraldV2Capabilities,
        lifecycle: "active",
        revision: 1,
        securityRevision: 1,
        queueDepth: 0,
        dlqDepth: 0,
      };
    },
    assertionKeys: async () => {
      checks.push({ url: "assertion-keys" });
      return {
        serviceInstanceId: queue.serviceInstanceId,
        audience: "issues",
        ringRevision: 1,
        keys: [
          { ...key, state: "active", ringRevision: 1, serviceInstanceId: queue.serviceInstanceId },
        ],
      };
    },
  } as unknown as HeraldConsumerClientType;
  return {
    db,
    source,
    checks,
    client,
    service: createWorkflowHeraldManagementService({
      db,
      localHostId: "host-1",
      resolveCredential: () => "secret",
      credentialReferenceAvailable: (value) => value === "keychain:herald",
      assertLocalWritable: () => undefined,
      now: () => NOW,
      createClient: () => client,
    }),
  };
}

function bootstrapSetup() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  return {
    db,
    service: createWorkflowHeraldManagementService({
      db,
      localHostId: "host-1",
      resolveCredential: () => "secret",
      credentialReferenceAvailable: (value) => value === "keychain:herald",
      assertLocalWritable: () => undefined,
      now: () => NOW,
    }),
  };
}

test("generic source reception preserves the published binding and still fences configuration edits", async () => {
  const { db, service } = setup();
  const generic = createGenericWebhookTriggerService({ db, lifecycleSecret: "fixture-lifecycle" });
  const manifest = {
    ...BUILTIN_GITHUB_ISSUE_OPENED.manifest,
    source: { source_id: "source-1", source_revision: 1 },
  };
  const release = generic.publish({
    manifest,
    policy: BUILTIN_GITHUB_ISSUE_OPENED.policy,
    output_contract: issueFixture.output_contract as GenericWebhookOutputContract,
    binding: {
      object: "canvas_workflow_binding",
      format_version: 1,
      binding_id: "bnd_generic",
      workflow_id: "workflow-generic",
      workflow_version: 1,
      workflow_digest: "fnv1a64:aaaaaaaaaaaaaaaa",
      trigger_id: manifest.trigger_id,
      source_id: "source-1",
      source_revision: 1,
      binding_revision: 1,
      authorization_scope_id: manifest.authorization_scope_id,
      state: "active",
      created_at: NOW,
      input_map: manifest.extract,
    },
    workflow_digest: "fnv1a64:aaaaaaaaaaaaaaaa",
    author: "test",
    created_at: NOW,
    release_id: "rel_generic",
  });
  await service.check("source-1");
  const enabled = service.setStatus("source-1", {
    expectedSourceRevision: 1,
    status: "active",
  }).source;
  expect(enabled).toMatchObject({
    sourceRevision: 2,
    connection: "passed",
    readiness: "ready",
    reception: "enabled",
    route: { bindingId: "bnd_generic", workflowId: "workflow-generic" },
  });
  // Activation rechecks readiness inside the transaction installing its runtime.
  db.exec("CREATE TEMP TABLE activation_probe (id INTEGER)");
  db.exec("BEGIN IMMEDIATE");
  db.exec("INSERT INTO activation_probe VALUES (1)");
  expect(service.read("source-1").source.readiness).toBe("ready");
  expect(db.inTransaction).toBe(true);
  expect(db.query("SELECT id FROM activation_probe").all()).toEqual([{ id: 1 }]);
  db.exec("ROLLBACK");
  expect(db.query("SELECT id FROM activation_probe").all()).toEqual([]);
  db.exec("PRAGMA query_only=ON");
  expect(service.read("source-1").source.readiness).toBe("not_ready");
  expect(db.inTransaction).toBe(false);
  db.exec("PRAGMA query_only=OFF");
  expect(() =>
    service.setStatus("source-1", { expectedSourceRevision: 1, status: "disabled" }),
  ).toThrow("changed");
  service.setStatus("source-1", { expectedSourceRevision: 2, status: "disabled" });
  expect(
    service.setStatus("source-1", { expectedSourceRevision: 3, status: "active" }).source.readiness,
  ).toBe("ready");
  service.setStatus("source-1", { expectedSourceRevision: 4, status: "disabled" });
  service.updateConfig("source-1", {
    expectedSourceRevision: 5,
    dataUrl: "https://herald.changed.example",
    credentialRefSelector: "keychain:herald",
    pinnedServiceInstanceId: queue.serviceInstanceId,
    pinnedAudience: "issues",
    pinnedRingRevision: 1,
    pinnedAssertionKeys: [key],
  });
  expect(service.read("source-1").source.connection).toBe("unchecked");
  expect(() =>
    service.setStatus("source-1", { expectedSourceRevision: 6, status: "active" }),
  ).toThrow("current connection check");
  expect(generic.store.getRelease(release.release_id)?.source_revision).toBe(1);
  db.close();
});

test("Herald connection checks cannot overwrite a newer source revision", async () => {
  const { db, service } = setup();
  let releaseInspection!: (value: HeraldEndpointInspection) => void;
  const inspection = new Promise<HeraldEndpointInspection>((resolve) => {
    releaseInspection = resolve;
  });
  const delayedClient = {
    inspect: () => inspection,
    assertionKeys: async (): Promise<HeraldAssertionKeyResponse> => ({
      serviceInstanceId: queue.serviceInstanceId,
      audience: "issues",
      ringRevision: 1,
      keys: [
        { ...key, state: "active", ringRevision: 1, serviceInstanceId: queue.serviceInstanceId },
      ],
    }),
  } as unknown as HeraldConsumerClientType;
  const delayedService = createWorkflowHeraldManagementService({
    db,
    localHostId: "host-1",
    resolveCredential: () => "secret",
    credentialReferenceAvailable: (value) => value === "keychain:herald",
    assertLocalWritable: () => undefined,
    now: () => NOW,
    createClient: () => delayedClient,
  });
  const pendingCheck = delayedService.check("source-1");
  service.updateConfig("source-1", {
    expectedSourceRevision: 1,
    dataUrl: "https://herald-next.example",
    credentialRefSelector: "keychain:herald",
    pinnedServiceInstanceId: queue.serviceInstanceId,
    pinnedAudience: "issues",
    pinnedRingRevision: 1,
    pinnedAssertionKeys: [key],
  });
  releaseInspection({
    ...queue,
    capabilities: heraldV2Capabilities,
    lifecycle: "active",
    revision: 1,
    securityRevision: 1,
    queueDepth: 0,
    dlqDepth: 0,
  });
  const checked = await pendingCheck;
  expect(checked.source.sourceRevision).toBe(2);
  expect(checked.source.check).toBeUndefined();
});

test("Herald management lists redacted source state and connection check never polls", async () => {
  const { service, checks } = setup();
  const before = service.list();
  expect(before.sources[0]).toMatchObject({
    label: "Unbound Herald source",
    configuration: "configured",
    connection: "unchecked",
    readiness: "unknown",
  });
  expect(JSON.stringify(before)).not.toContain("keychain:herald");
  const checked = await service.check("source-1");
  expect(checked.source.check?.state).toBe("passed");
  expect(checked.source.check?.queueDepth).toBe(0);
  expect(checks.map((item) => item.url)).toEqual(["inspect", "assertion-keys"]);
  expect(JSON.stringify(checked)).not.toContain("secret");
});

test("Herald v3-only readiness uses authenticated discovery and permits activation", async () => {
  const { db } = setup();
  const calls: string[] = [];
  const v3Client = new HeraldConsumerClient({
    dataUrl: "https://herald.v3.test",
    endpointName: queue.endpointName,
    credentialRef: "keychain:herald",
    resolveCredential: () => "consumer-secret",
    fetchImpl: (async (input: URL | RequestInfo) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path.includes("/v2/")) throw new Error("legacy Herald route was requested");
      if (path.endsWith("/assertion-keys"))
        return new Response(
          JSON.stringify({
            object: "herald_assertion_keys",
            service_instance_id: queue.serviceInstanceId,
            ring_revision: "1",
            data: [
              {
                object: "herald_assertion_key",
                kid: key.kid,
                public_key: key.publicKey,
                key_version: "1",
                ring_revision: "1",
                state: "active",
              },
            ],
          }),
          { status: 200 },
        );
      return new Response(
        JSON.stringify({
          object: "herald_poll",
          data: [],
          has_more: false,
          queue_depth: 0,
          lease_epoch: "1",
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch,
  });
  const service = createWorkflowHeraldManagementService({
    db,
    localHostId: "host-1",
    resolveCredential: () => "consumer-secret",
    credentialReferenceAvailable: (value) => value === "keychain:herald",
    assertLocalWritable: () => undefined,
    now: () => NOW,
    createClient: () => v3Client,
  });
  service.updateConfig("source-1", {
    expectedSourceRevision: 1,
    dataUrl: "https://herald.v3.test",
    credentialRefSelector: "keychain:herald",
    pinnedServiceInstanceId: queue.serviceInstanceId,
    pinnedAudience: queue.endpointName,
    pinnedRingRevision: 1,
    pinnedAssertionKeys: [key],
  });
  const checked = await service.check("source-1");
  expect(checked.source.check?.state).toBe("passed");
  expect(calls).toEqual(["/v3/endpoints/issues/assertion-keys", "/v3/endpoints/issues/messages"]);
  expect(JSON.stringify(checked)).not.toContain("consumer-secret");

  insertWorkflow(db, "workflow-v3");
  service.bind("source-1", {
    expectedSourceRevision: 2,
    workflowId: "workflow-v3",
    workflowVersion: 1,
    triggerId: "issue-opened",
    inputMapping: [
      { fieldId: "action", inputId: "action" },
      { fieldId: "repositoryId", inputId: "repositoryId" },
      { fieldId: "issueId", inputId: "issueId" },
      { fieldId: "issueNumber", inputId: "issueNumber" },
    ],
  });
  expect(
    service.setStatus("source-1", { expectedSourceRevision: 2, status: "active" }).source.status,
  ).toBe("active");
});

test("Herald v3-only readiness fences queued policy, key, and ring drift", async () => {
  const { db } = setup();
  const policyDigest = digest("policy-v3");
  const otherPolicyDigest = digest("policy-other");
  let remotePolicyDigest = otherPolicyDigest;
  let remoteKeyState = "active";
  let remoteRingRevision = "1";
  let remoteServiceInstanceId = queue.serviceInstanceId;
  const v3Client = new HeraldConsumerClient({
    dataUrl: "https://herald.v3.test",
    endpointName: queue.endpointName,
    credentialRef: "keychain:herald",
    resolveCredential: () => "consumer-secret",
    fetchImpl: (async (input: URL | RequestInfo) => {
      const path = new URL(String(input)).pathname;
      if (path.includes("/v2/")) throw new Error("HERALD_V2_ENABLED=false");
      if (path.endsWith("/assertion-keys"))
        return new Response(
          JSON.stringify({
            object: "herald_assertion_keys",
            service_instance_id: remoteServiceInstanceId,
            ring_revision: remoteRingRevision,
            data: [
              {
                object: "herald_assertion_key",
                kid: key.kid,
                public_key: key.publicKey,
                key_version: "1",
                ring_revision: "1",
                state: remoteKeyState,
              },
            ],
          }),
          { status: 200 },
        );
      return new Response(
        JSON.stringify({
          object: "herald_poll",
          data: [
            heraldV3PollItemWithPolicy(
              remotePolicyDigest,
              remotePolicyDigest === otherPolicyDigest ? 3 : 2,
            ),
          ],
          has_more: false,
          queue_depth: 1,
          lease_epoch: "1",
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch,
  });
  const service = createWorkflowHeraldManagementService({
    db,
    localHostId: "host-1",
    resolveCredential: () => "consumer-secret",
    credentialReferenceAvailable: (value) => value === "keychain:herald",
    assertLocalWritable: () => undefined,
    now: () => NOW,
    createClient: () => v3Client,
  });
  service.updateConfig("source-1", {
    expectedSourceRevision: 1,
    dataUrl: "https://herald.v3.test",
    credentialRefSelector: "keychain:herald",
    pinnedServiceInstanceId: queue.serviceInstanceId,
    pinnedAudience: queue.endpointName,
    pinnedRingRevision: 1,
    pinnedAssertionKeys: [key],
  });
  expect((await service.check("source-1")).source.check?.state).toBe("stale");
  remotePolicyDigest = policyDigest;
  remoteKeyState = "revoked";
  expect((await service.check("source-1")).source.check?.state).toBe("stale");
  remoteKeyState = "active";
  remoteRingRevision = "2";
  expect((await service.check("source-1")).source.check?.state).toBe("stale");
  remoteRingRevision = "1";
  expect((await service.check("source-1")).source.check?.state).toBe("passed");
  remoteServiceInstanceId = "b".repeat(64);
  expect((await service.check("source-1")).source.check?.state).toBe("stale");
  remoteServiceInstanceId = queue.serviceInstanceId;
  expect((await service.check("source-1")).source.check?.state).toBe("passed");
  expect(JSON.stringify(await service.read("source-1"))).not.toContain("consumer-secret");
});

test("Herald rotation keeps historical verify_only pins while fencing current-key drift", async () => {
  const { service, client } = setup();
  const mutableClient = client as unknown as {
    assertionKeys: () => Promise<HeraldAssertionKeyResponse>;
  };
  const historical = {
    ...key,
    state: "verify_only",
    ringRevision: 1,
    serviceInstanceId: queue.serviceInstanceId,
  };
  const current = {
    ...rotatedKey,
    state: "active",
    ringRevision: 2,
    serviceInstanceId: queue.serviceInstanceId,
  };
  await service.check("source-1");
  const updated = service.updateConfig("source-1", {
    expectedSourceRevision: 1,
    dataUrl: "https://herald.example",
    credentialRefSelector: "keychain:herald",
    pinnedServiceInstanceId: queue.serviceInstanceId,
    pinnedAudience: "issues",
    pinnedRingRevision: 2,
    pinnedAssertionKeys: [key, rotatedKey],
  });
  expect(updated.source.sourceRevision).toBe(2);
  mutableClient.assertionKeys = async () => ({
    serviceInstanceId: queue.serviceInstanceId,
    audience: "issues",
    ringRevision: 2,
    keys: [historical, current],
  });
  const rotated = await service.check("source-1");
  expect(rotated.source.check?.state).toBe("passed");

  const missingCurrent = service.updateConfig("source-1", {
    expectedSourceRevision: 2,
    dataUrl: "https://herald.example",
    credentialRefSelector: "keychain:herald",
    pinnedServiceInstanceId: queue.serviceInstanceId,
    pinnedAudience: "issues",
    pinnedRingRevision: 2,
    pinnedAssertionKeys: [key],
  });
  expect(missingCurrent.source.sourceRevision).toBe(3);
  const blocked = await service.check("source-1");
  expect(blocked.source.check?.state).toBe("stale");

  const restored = service.updateConfig("source-1", {
    expectedSourceRevision: 3,
    dataUrl: "https://herald.example",
    credentialRefSelector: "keychain:herald",
    pinnedServiceInstanceId: queue.serviceInstanceId,
    pinnedAudience: "issues",
    pinnedRingRevision: 2,
    pinnedAssertionKeys: [key, rotatedKey],
  });
  expect(restored.source.sourceRevision).toBe(4);
  mutableClient.assertionKeys = async () => ({
    serviceInstanceId: queue.serviceInstanceId,
    audience: "issues",
    ringRevision: 2,
    keys: [{ ...historical, state: "revoked" }, current],
  });
  const revoked = await service.check("source-1");
  expect(revoked.source.check?.state).toBe("stale");
});

test("Herald management fences disabled configuration and activated binding", async () => {
  const { db, service } = setup();
  expect(() =>
    service.updateConfig("source-1", {
      expectedSourceRevision: 1,
      dataUrl: "https://herald.example",
      credentialRefSelector: "wrong-ref",
      pinnedServiceInstanceId: queue.serviceInstanceId,
      pinnedAudience: "issues",
      pinnedRingRevision: 1,
      pinnedAssertionKeys: [key],
    }),
  ).toThrow("unavailable");

  insertWorkflow(db, "workflow-1");
  await service.check("source-1");
  expect(() =>
    service.bind("source-1", {
      expectedSourceRevision: 1,
      workflowId: "workflow-1",
      workflowVersion: 1,
      triggerId: "issue-opened",
      inputMapping: [
        { fieldId: "action", inputId: "action" },
        { fieldId: "repositoryId", inputId: "repositoryId" },
        { fieldId: "issueId", inputId: "issueId" },
        { fieldId: "issueNumber", inputId: "action" },
      ],
    }),
  ).toThrow("typed");
  expect(() =>
    service.bind("source-1", {
      expectedSourceRevision: 1,
      workflowId: "workflow-1",
      workflowVersion: 1,
      triggerId: "issue-opened",
      inputMapping: [
        { fieldId: "action", inputId: "action" },
        { fieldId: "repositoryId", inputId: "repositoryId" },
        { fieldId: "issueId", inputId: "issueId" },
        { fieldId: "issueNumber", inputId: "issueNumber" },
      ],
    }),
  ).not.toThrow();
  const first = service.read("source-1").source.route;
  expect(first?.workflowVersion).toBe(1);
  const rebound = service.bind("source-1", {
    expectedSourceRevision: 1,
    workflowId: "workflow-1",
    workflowVersion: 1,
    triggerId: "issue-opened",
    inputMapping: [
      { fieldId: "action", inputId: "action" },
      { fieldId: "repositoryId", inputId: "repositoryId" },
      { fieldId: "issueId", inputId: "issueId" },
      { fieldId: "issueNumber", inputId: "issueNumber" },
    ],
  });
  expect(rebound.bindingId).not.toBe(first?.bindingId);
  expect(
    db
      .prepare("SELECT binding_revision FROM workflow_herald_route_bindings WHERE id = ?")
      .get(rebound.bindingId),
  ).toMatchObject({ binding_revision: 2 });
  expect(
    db
      .prepare(
        "SELECT COUNT(*) AS count FROM workflow_herald_route_bindings WHERE status = 'active'",
      )
      .get(),
  ).toMatchObject({ count: 1 });
  db.exec(
    "CREATE TRIGGER force_herald_bind_failure BEFORE INSERT ON workflow_herald_route_bindings BEGIN SELECT RAISE(ABORT, 'forced bind failure'); END",
  );
  expect(() =>
    service.bind("source-1", {
      expectedSourceRevision: 1,
      workflowId: "workflow-1",
      workflowVersion: 1,
      triggerId: "issue-opened",
      inputMapping: [
        { fieldId: "action", inputId: "action" },
        { fieldId: "repositoryId", inputId: "repositoryId" },
        { fieldId: "issueId", inputId: "issueId" },
        { fieldId: "issueNumber", inputId: "issueNumber" },
      ],
    }),
  ).toThrow("forced bind failure");
  db.exec("DROP TRIGGER force_herald_bind_failure");
  expect(service.read("source-1").source.route?.bindingId).toBe(rebound.bindingId);
  insertWorkflow(db, "workflow-2", document("different-integration"));
  expect(() =>
    service.bind("source-1", {
      expectedSourceRevision: 1,
      workflowId: "workflow-2",
      workflowVersion: 1,
      triggerId: "issue-opened",
      inputMapping: [
        { fieldId: "action", inputId: "action" },
        { fieldId: "repositoryId", inputId: "repositoryId" },
        { fieldId: "issueId", inputId: "issueId" },
        { fieldId: "issueNumber", inputId: "issueNumber" },
      ],
    }),
  ).toThrow("does not match");
});

test("Herald binding accepts an activated generic trigger contract and preserves predicates", async () => {
  const { db, service } = setup();
  insertWorkflow(db, "workflow-pr", pullRequestDocument());
  await service.check("source-1");
  const result = service.bind("source-1", {
    expectedSourceRevision: 1,
    workflowId: "workflow-pr",
    workflowVersion: 1,
    triggerId: "pull-request-opened",
    inputMapping: [
      { fieldId: "action", inputId: "action" },
      { fieldId: "repositoryId", inputId: "repositoryId" },
      { fieldId: "pullRequestId", inputId: "pullRequestId" },
      { fieldId: "state", inputId: "state" },
    ],
  });
  expect(result.source.route).toMatchObject({
    workflowId: "workflow-pr",
    workflowVersion: 1,
    triggerId: "pull-request-opened",
  });
  const route = db
    .prepare(
      "SELECT event_capability_id, event_contract_version, trigger_json FROM workflow_herald_route_bindings WHERE id = ?",
    )
    .get(result.bindingId) as {
    event_capability_id: string;
    event_contract_version: number;
    trigger_json: string;
  };
  expect(route).toMatchObject({
    event_capability_id: "github.pull_request.lifecycle",
    event_contract_version: 2,
  });
  expect(JSON.parse(route.trigger_json)).toMatchObject({
    predicates: [
      { fieldId: "action", operator: "equals", value: "opened" },
      { fieldId: "state", operator: "equals", value: "open" },
    ],
  });
});

test("Herald generic binding rejects an unavailable version and a stale source revision", async () => {
  const { service } = setup();
  expect(() =>
    service.bind("source-1", {
      expectedSourceRevision: 1,
      workflowId: "missing-workflow",
      workflowVersion: 1,
      triggerId: "pull-request-opened",
      inputMapping: [],
    }),
  ).toThrow("active");
  service.updateConfig("source-1", {
    expectedSourceRevision: 1,
    dataUrl: "https://herald.example",
    credentialRefSelector: "keychain:herald",
    pinnedServiceInstanceId: queue.serviceInstanceId,
    pinnedAudience: "issues",
    pinnedRingRevision: 1,
    pinnedAssertionKeys: [key],
  });
  expect(() =>
    service.bind("source-1", {
      expectedSourceRevision: 1,
      workflowId: "missing-workflow",
      workflowVersion: 1,
      triggerId: "pull-request-opened",
      inputMapping: [],
    }),
  ).toThrow("changed");
});

test("Herald reception enable succeeds before the worker claims its first lease", async () => {
  const { db, service } = setup();
  insertWorkflow(db, "workflow-1");
  await service.check("source-1");
  service.bind("source-1", {
    expectedSourceRevision: 1,
    workflowId: "workflow-1",
    workflowVersion: 1,
    triggerId: "issue-opened",
    inputMapping: [
      { fieldId: "action", inputId: "action" },
      { fieldId: "repositoryId", inputId: "repositoryId" },
      { fieldId: "issueId", inputId: "issueId" },
      { fieldId: "issueNumber", inputId: "issueNumber" },
    ],
  });

  const polls = { value: 0 };
  const worker = createWorkflowHeraldTriggerWorker({
    db: db as unknown as HeraldTriggerWorkerDatabase,
    localHostId: "host-1",
    owner: "worker-1",
    now: () => NOW,
    nowMs: () => Date.parse(NOW),
    resolveCredential: () => "secret",
    createClient: () =>
      ({
        poll: async () => {
          polls.value += 1;
          return { status: "empty", incarnation: "inc-1", queueDepth: 0, dlqDepth: 0 } as const;
        },
      }) as unknown as HeraldConsumerClientType,
  });
  const disabledRow = db
    .prepare("SELECT * FROM workflow_herald_sources WHERE id = ?")
    .get("source-1") as never;
  expect(await worker.runSource(disabledRow)).toBe("idle");
  expect(polls.value).toBe(0);
  expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_herald_poller_leases").get()).toEqual({
    count: 0,
  });

  expect(
    service.setStatus("source-1", { expectedSourceRevision: 1, status: "active" }).source.status,
  ).toBe("active");
  const activeRow = db
    .prepare("SELECT * FROM workflow_herald_sources WHERE id = ?")
    .get("source-1") as never;
  expect(await worker.runSource(activeRow)).toBe("idle");
  expect(polls.value).toBe(1);
  expect(
    db
      .prepare(
        "SELECT host_id, owner_epoch, generation, lease_owner, status FROM workflow_herald_poller_leases WHERE source_id = ?",
      )
      .get("source-1"),
  ).toMatchObject({
    host_id: "host-1",
    owner_epoch: 1,
    generation: 1,
    lease_owner: "worker-1",
    status: "active",
  });
});

test("Herald reception enable fails closed for conflicting poller leases", async () => {
  for (const lease of [
    {
      label: "newer",
      hostId: "host-1",
      ownerEpoch: 2,
      expiresAt: "2026-09-15T11:00:00.000Z",
    },
    {
      label: "foreign",
      hostId: "host-2",
      ownerEpoch: 1,
      expiresAt: "2026-09-15T11:00:00.000Z",
    },
    {
      label: "live local",
      hostId: "host-1",
      ownerEpoch: 1,
      expiresAt: "2026-09-15T11:00:00.000Z",
    },
  ]) {
    const { db, service } = setup();
    try {
      insertWorkflow(db, `workflow-${lease.label}`);
      await service.check("source-1");
      service.bind("source-1", {
        expectedSourceRevision: 1,
        workflowId: `workflow-${lease.label}`,
        workflowVersion: 1,
        triggerId: "issue-opened",
        inputMapping: [
          { fieldId: "action", inputId: "action" },
          { fieldId: "repositoryId", inputId: "repositoryId" },
          { fieldId: "issueId", inputId: "issueId" },
          { fieldId: "issueNumber", inputId: "issueNumber" },
        ],
      });
      db.prepare(
        `INSERT INTO workflow_herald_poller_leases
         (q, source_id, host_id, owner_epoch, generation, owner_fence, lease_owner, lease_expires_at, status, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, 'active', ?)`,
      ).run(
        canonicalWorkflowJson(queue),
        "source-1",
        lease.hostId,
        lease.ownerEpoch,
        `${lease.label}-fence`,
        `${lease.label}-owner`,
        lease.expiresAt,
        NOW,
      );
      expect(() =>
        service.setStatus("source-1", { expectedSourceRevision: 1, status: "active" }),
      ).toThrow("current connection check");
      expect(
        (
          db.prepare("SELECT status FROM workflow_herald_sources WHERE id = ?").get("source-1") as {
            status: string;
          }
        ).status,
      ).toBe("disabled");
    } finally {
      db.close();
    }
  }
});

test("local Herald bootstrap is idempotent, disabled by default, and authority-derived", () => {
  const { db, service } = bootstrapSetup();
  const request = {
    integrationId: "github-codex-accept-e",
    queue,
    repositoryId: "123",
    dataUrl: "https://herald.example",
    credentialRefSelector: "keychain:herald",
    pinnedServiceInstanceId: queue.serviceInstanceId,
    pinnedAudience: "issues",
    pinnedRingRevision: 1,
    pinnedAssertionKeys: [key],
  };
  const first = service.bootstrap(request);
  const second = service.bootstrap(request);
  const normalized = service.bootstrap({
    ...request,
    integrationId: " github-codex-accept-e ",
  });
  expect(first.source.id).toBe(second.source.id);
  expect(normalized.source.id).toBe(first.source.id);
  expect(first.source.status).toBe("disabled");
  expect(first.source.sourceRevision).toBe(1);
  expect(first.source.config).not.toHaveProperty("credentialRefSelector");
  expect(first.source.authorization.status).toBe("active");
  expect(
    db
      .prepare(
        "SELECT id, integration_id, integration_definition_id, integration_definition_version, host_id, owner_epoch, authorization_binding_id, authorization_binding_revision, status FROM workflow_herald_sources",
      )
      .get(),
  ).toMatchObject({
    id: first.source.id,
    integration_id: "github-codex-accept-e",
    integration_definition_id: "herald",
    integration_definition_version: 7,
    host_id: "host-1",
    owner_epoch: 1,
    authorization_binding_id: first.source.authorization.bindingId,
    authorization_binding_revision: 1,
    status: "disabled",
  });
  expect(() => service.bootstrap({ ...request, repositoryId: "999" })).toThrow(
    "different operator intent",
  );
  expect(() => service.bootstrap({ ...request, integrationId: "github-other-instance" })).toThrow(
    "different operator intent",
  );
  expect(() =>
    service.bootstrap({
      ...request,
      queue: { ...request.queue, incarnation: "inc-2" },
    }),
  ).toThrow("different operator intent");
  expect(() => service.bootstrap({ ...request, integrationId: "invalid id" })).toThrow(
    "integration id is invalid",
  );
  expect(() =>
    service.bootstrap({
      ...request,
      pinnedServiceInstanceId: "a".repeat(62),
      queue: { ...request.queue, serviceInstanceId: "a".repeat(62) },
    }),
  ).toThrow("exact 64-character pinned queue identity");
  expect(() =>
    service.updateConfig("herald-unknown", {
      expectedSourceRevision: 1,
      dataUrl: request.dataUrl,
      credentialRefSelector: request.credentialRefSelector,
      pinnedServiceInstanceId: "a".repeat(62),
      pinnedAudience: request.pinnedAudience,
      pinnedRingRevision: request.pinnedRingRevision,
      pinnedAssertionKeys: request.pinnedAssertionKeys,
    }),
  ).toThrow("64-character lowercase hexadecimal");
  expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_herald_sources").get()).toEqual({
    count: 1,
  });
  db.close();
});
