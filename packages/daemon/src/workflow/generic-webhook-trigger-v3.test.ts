import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { canonicalWorkflowJson } from "@agent-canvas/shared";
import type {
  GenericWebhookAdmissionMessage,
  GenericWebhookBinding,
  GenericWebhookConsumerContext,
  GenericWebhookLifecycleDecision,
  GenericWebhookManifest,
  GenericWebhookOutputContract,
  GenericWebhookPolicy,
  GenericWebhookRelease,
  GenericWebhookReleaseLifecycle,
} from "@agent-canvas/shared";
import issueFixture from "../../../../docs/contracts/generic-webhook-trigger-v3/fixtures/github.issue.opened@1.json";
import lifecycleVectors from "../../../../docs/contracts/generic-webhook-trigger-v3/vectors/lifecycle-vectors.json";
import identityVectors from "../../../../docs/contracts/generic-webhook-trigger-v3/vectors/identity-vectors.json";
import { initializeDaemonDatabase } from "../db/schema";
import {
  BUILTIN_GITHUB_ISSUE_OPENED,
  BUILTIN_GITHUB_PULL_REQUEST_OPENED,
} from "./generic-webhook-trigger-v3-builtins";
import {
  createGenericWebhookRelease,
  createGenericWebhookTriggerService,
  decideGenericWebhookLifecycle,
  evaluateGenericWebhookManifest,
  genericWebhookDispatchId,
  genericWebhookSemanticFactId,
  prepareGenericWebhookWorkflowInputs,
  semanticDefinitionDigest,
  signGenericWebhookLifecycle,
  validateGenericWebhookManifestPolicyCompatibility,
  validateGenericWebhookWorkflowInputCompatibility,
  verifyGenericWebhookLifecycle,
  verifyGenericWebhookAssertion,
} from "./generic-webhook-trigger-v3";
import { handleGenericWebhookTriggerV3HttpRoute } from "./generic-webhook-trigger-v3-http-routes";

const issueBody = () =>
  Buffer.from(
    JSON.stringify({
      action: "opened",
      repository: { id: 7001, archived: false },
      issue: { id: 9001, archived: false, state: "open" },
      sender: { id: 99 },
    }),
  );

const issueInputMap = BUILTIN_GITHUB_ISSUE_OPENED.manifest.extract;
const issueOutputContract = issueFixture.output_contract as unknown as GenericWebhookOutputContract;

test("policy validation rejects claim identifiers that the real Herald consumer cannot admit", () => {
  const policy = {
    ...BUILTIN_GITHUB_ISSUE_OPENED.policy,
    selectors: BUILTIN_GITHUB_ISSUE_OPENED.policy.selectors.map((selector, index) =>
      index === 0 ? { ...selector, id: "c_mergedAt" } : selector,
    ),
  };
  expect(() =>
    evaluateGenericWebhookManifest({
      policy,
      manifest: BUILTIN_GITHUB_ISSUE_OPENED.manifest,
      body: issueBody(),
    }),
  ).toThrow("canonical lowercase claim id");
});

test("numeric webhook claims use an explicit exact decimal workflow boundary", () => {
  const binding = {
    input_map: [
      { input_id: "repository_id", claim_id: "c_repo_id", type: "uint64" as const },
      { input_id: "action", claim_id: "c_action", type: "string" as const },
    ],
  };
  const stringInputs = [
    { id: "repository_id", schema: { type: "string" } },
    { id: "action", schema: { type: "string" } },
  ];
  expect(() =>
    validateGenericWebhookWorkflowInputCompatibility({
      binding,
      workflowInputs: stringInputs,
    }),
  ).not.toThrow();
  expect(
    prepareGenericWebhookWorkflowInputs({
      binding,
      workflowInputs: stringInputs,
      inputs: { repository_id: 1371035477, action: "opened" },
    }),
  ).toEqual({ repository_id: "1371035477", action: "opened" });
  expect(
    prepareGenericWebhookWorkflowInputs({
      binding,
      workflowInputs: stringInputs,
      inputs: { repository_id: "18446744073709551615", action: "opened" },
    }),
  ).toEqual({ repository_id: "18446744073709551615", action: "opened" });
  expect(() =>
    validateGenericWebhookWorkflowInputCompatibility({
      binding,
      workflowInputs: [{ id: "repository_id", schema: { type: "integer" } }, stringInputs[1]!],
    }),
  ).toThrow("cannot satisfy workflow schema type integer");
  expect(() =>
    validateGenericWebhookWorkflowInputCompatibility({
      binding: {
        input_map: [{ input_id: "repository_id", claim_id: "c_repo_id", type: "boolean" as const }],
      },
      workflowInputs: [{ id: "repository_id", schema: { type: "string" } }],
    }),
  ).toThrow("cannot satisfy workflow schema type string");
});

test("release publication checks the activated workflow input schema before persistence", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const service = createGenericWebhookTriggerService({
    db,
    validateWorkflowInputs: ({ binding }) =>
      validateGenericWebhookWorkflowInputCompatibility({
        binding,
        workflowInputs: [
          { id: "repository_id", schema: { type: "integer" } },
          { id: "issue_id", schema: { type: "integer" } },
          { id: "action", schema: { type: "string" } },
        ],
      }),
  });
  expect(() =>
    service.publish({
      manifest: BUILTIN_GITHUB_ISSUE_OPENED.manifest,
      policy: BUILTIN_GITHUB_ISSUE_OPENED.policy,
      output_contract: issueOutputContract,
      binding: {
        workflow_id: "wf_support",
        workflow_version: 2,
        authorization_scope_id: BUILTIN_GITHUB_ISSUE_OPENED.manifest.authorization_scope_id,
        input_map: issueInputMap,
      },
      workflow_digest: `fnv1a64:${"a".repeat(16)}`,
      author: "test",
      created_at: "2026-09-16T00:00:00.000Z",
      release_id: "rel_schema_mismatch",
    } as never),
  ).toThrow("cannot satisfy workflow schema type integer");
  expect(db.prepare("SELECT COUNT(*) AS count FROM canvas_trigger_releases").get()).toEqual({
    count: 0,
  });
  db.close();
});

test("manifest publication rejects claim ids or types absent from the policy projection", () => {
  const policy = BUILTIN_GITHUB_ISSUE_OPENED.policy;
  const matchingManifest = BUILTIN_GITHUB_ISSUE_OPENED.manifest;
  expect(() =>
    validateGenericWebhookManifestPolicyCompatibility(matchingManifest, policy),
  ).not.toThrow();

  const mismatchedManifest = {
    ...matchingManifest,
    selectors: matchingManifest.selectors.map((selector, index) =>
      index === 0 ? { ...selector, claim_id: "c_repository_id" } : selector,
    ),
    extract: matchingManifest.extract.map((extraction, index) =>
      index === 0 ? { ...extraction, claim_id: "c_repository_id" } : extraction,
    ),
    checks: matchingManifest.checks.map((check, index) =>
      index === 0 ? { ...check, claim_id: "c_repository_id" } : check,
    ),
    semantic_identity: {
      ...matchingManifest.semantic_identity,
      parts: matchingManifest.semantic_identity.parts.map((part, index) =>
        index === 0 ? "c_repository_id" : part,
      ),
    },
  };
  expect(() =>
    validateGenericWebhookManifestPolicyCompatibility(mismatchedManifest, policy),
  ).toThrow("Manifest claim c_repository_id is not provided by the policy with the same type");

  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const service = createGenericWebhookTriggerService({ db });
  expect(() =>
    service.check(
      mismatchedManifest,
      policy,
      issueOutputContract,
      mismatchedManifest.semantic_identity,
    ),
  ).toThrow("Manifest claim c_repository_id is not provided by the policy with the same type");
  expect(() =>
    service.publish({
      manifest: mismatchedManifest,
      policy,
      output_contract: issueOutputContract,
      binding: {} as never,
      workflow_digest: `fnv1a64:${"a".repeat(16)}`,
      author: "test",
      created_at: "2026-09-16T00:00:00.000Z",
      release_id: "rel_policy_mismatch",
    } as never),
  ).toThrow("Manifest claim c_repository_id is not provided by the policy with the same type");
  expect(db.prepare("SELECT COUNT(*) AS count FROM canvas_trigger_releases").get()).toEqual({
    count: 0,
  });
  db.close();
});

test("the frozen GitHub issue fixture is evaluated by the bounded generic engine", () => {
  const result = evaluateGenericWebhookManifest({
    manifest: BUILTIN_GITHUB_ISSUE_OPENED.manifest,
    policy: BUILTIN_GITHUB_ISSUE_OPENED.policy,
    body: issueBody(),
  });
  expect(result.matched).toBe(true);
  expect(result.inputs).toMatchObject({ repository_id: 7001, issue_id: 9001, action: "opened" });
  expect(result.output).toMatchObject({ repository_id: 7001, issue_id: 9001 });
  expect(result.semantic_definition_digest).toBe(
    semanticDefinitionDigest(BUILTIN_GITHUB_ISSUE_OPENED.manifest),
  );
  expect(result.semantic_fact_id).toMatch(/^fact_[0-9a-f]{64}$/u);
  expect(result.dispatch_id).toMatch(/^dsp_[0-9a-f]{64}$/u);
});

test("the built-in PR trigger is declarative and does not require an adapter registration", () => {
  const result = evaluateGenericWebhookManifest({
    manifest: BUILTIN_GITHUB_PULL_REQUEST_OPENED.manifest,
    policy: BUILTIN_GITHUB_PULL_REQUEST_OPENED.policy,
    body: Buffer.from(
      JSON.stringify({
        action: "opened",
        repository: { id: 7001 },
        pull_request: { id: 9101, state: "open" },
        sender: { id: 99 },
      }),
    ),
  });
  expect(result.matched).toBe(true);
  expect(result.inputs.pull_request_id).toBe(9101);
});

test("duplicate keys, wrong types, and failed declarative checks fail closed", () => {
  expect(() =>
    evaluateGenericWebhookManifest({
      manifest: BUILTIN_GITHUB_ISSUE_OPENED.manifest,
      policy: BUILTIN_GITHUB_ISSUE_OPENED.policy,
      body: Buffer.from('{"action":"opened","action":"opened"}'),
    }),
  ).toThrow(/Duplicate JSON object key/u);
  const wrongRepository = Buffer.from(
    JSON.stringify({
      action: "opened",
      repository: { id: 7002, archived: false },
      issue: { id: 9001, archived: false, state: "open" },
      sender: { id: 99 },
    }),
  );
  const result = evaluateGenericWebhookManifest({
    manifest: BUILTIN_GITHUB_ISSUE_OPENED.manifest,
    policy: BUILTIN_GITHUB_ISSUE_OPENED.policy,
    body: wrongRepository,
  });
  expect(result.matched).toBe(false);
  expect(result.failures).toContain("c_repo_id");
});

test("header and verifier selectors use their explicit contract fields", () => {
  const policy = {
    ...structuredClone(BUILTIN_GITHUB_ISSUE_OPENED.policy),
    selectors: [
      {
        id: "c_scheme",
        source: "verifier",
        verifier_field: "scheme",
        type: "string",
        required: true,
        integrity: "verifier_derived",
        authority: "authenticated",
      },
      {
        id: "c_event",
        source: "header",
        header: "x-event",
        type: "string",
        required: true,
        integrity: "untrusted_header",
        authority: "observed",
      },
    ],
    checks: [],
  } as GenericWebhookPolicy;
  const manifest = {
    ...structuredClone(BUILTIN_GITHUB_ISSUE_OPENED.manifest),
    transport: {
      ...BUILTIN_GITHUB_ISSUE_OPENED.manifest.transport,
      policy_digest: `sha256:${createHash("sha256").update(canonicalWorkflowJson(policy)).digest("hex")}`,
    },
    selectors: [
      { claim_id: "c_scheme", input_id: "scheme", type: "string" },
      { claim_id: "c_event", input_id: "event", type: "string" },
    ],
    extract: [
      { claim_id: "c_scheme", input_id: "scheme", type: "string" },
      { claim_id: "c_event", input_id: "event", type: "string" },
    ],
    output_contract: {
      id: "test.output",
      version: 1,
      digest: `sha256:${"a".repeat(64)}`,
      fields: [
        { id: "scheme", type: "string" },
        { id: "event", type: "string" },
      ],
    },
    checks: [],
    semantic_identity: {
      ...BUILTIN_GITHUB_ISSUE_OPENED.manifest.semantic_identity,
      parts: ["c_scheme"],
      constraints: { all: [] },
    },
  } as GenericWebhookManifest;
  const result = evaluateGenericWebhookManifest({
    manifest,
    policy,
    body: Buffer.from("{}"),
    headers: { "x-event": ["opened"] },
    verifierClaims: { scheme: "github_hmac_sha256_v1" },
  });
  expect(result.matched).toBe(true);
  expect(result.inputs).toEqual({ scheme: "github_hmac_sha256_v1", event: "opened" });
  expect(result.claims.map((claim) => claim.value)).toEqual(["github_hmac_sha256_v1", "opened"]);
});

test("authoring check validates companion artifacts and reports named-object digests", () => {
  const frozen = issueFixture as unknown as {
    manifest: GenericWebhookManifest;
    policy: GenericWebhookPolicy;
    output_contract: GenericWebhookManifest["output_contract"] & {
      object: "canvas_output_contract";
    };
    release: GenericWebhookRelease;
  };
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const service = createGenericWebhookTriggerService({ db });
  const valid = service.check(
    frozen.manifest,
    frozen.policy,
    frozen.output_contract,
    frozen.manifest.semantic_identity,
  );
  expect(valid.manifest_digest).toBe(frozen.release.manifest_digest);
  expect(valid.output_contract_digest).toBe(frozen.output_contract.digest);
  expect(valid.semantic_definition_digest).toBe(frozen.release.semantic_definition_digest);
  expect(() =>
    service.check(
      frozen.manifest,
      frozen.policy,
      { ...frozen.output_contract, digest: `sha256:${"0".repeat(64)}` },
      frozen.manifest.semantic_identity,
    ),
  ).toThrow(/output contract digest/u);
  expect(() =>
    service.check(
      frozen.manifest,
      frozen.policy,
      { ...frozen.output_contract, fields: [] },
      frozen.manifest.semantic_identity,
    ),
  ).toThrow(/Output contract/u);
  expect(() =>
    service.check(
      frozen.manifest,
      frozen.policy,
      { ...frozen.output_contract, unexpected: true } as never,
      frozen.manifest.semantic_identity,
    ),
  ).toThrow(/unknown field/u);
  expect(() =>
    service.check(frozen.manifest, frozen.policy, frozen.output_contract, {
      ...frozen.manifest.semantic_identity,
      namespace: "forged",
    }),
  ).toThrow(/Semantic definition/u);
  db.close();
});

test("the frozen release, lifecycle MAC, identity, and lifecycle vectors match exactly", () => {
  const frozen = issueFixture as unknown as {
    manifest: GenericWebhookManifest;
    policy: GenericWebhookPolicy;
    output_contract: GenericWebhookOutputContract;
    binding: GenericWebhookBinding;
    release: GenericWebhookRelease;
    lifecycle: GenericWebhookReleaseLifecycle;
    non_production_test_secret: string;
  };
  const release = createGenericWebhookRelease({
    manifest: frozen.manifest,
    policy: frozen.policy,
    output_contract: frozen.output_contract,
    binding: (({ release_id: _releaseId, release_digest: _releaseDigest, ...binding }) => binding)(
      frozen.binding,
    ),
    workflow_digest: frozen.release.workflow_digest,
    author: frozen.release.author,
    created_at: frozen.release.created_at,
    release_id: frozen.release.release_id,
  });
  expect(release).toEqual(frozen.release);
  verifyGenericWebhookLifecycle(frozen.lifecycle, frozen.non_production_test_secret);
  for (const vector of (identityVectors as { cases: Array<Record<string, unknown>> }).cases) {
    const fact = genericWebhookSemanticFactId(
      vector.semantic_definition_digest as `sha256:${string}`,
      vector.values as readonly unknown[],
    );
    expect(fact).toBe(vector.semantic_fact_id as `fact_${string}`);
    expect(
      genericWebhookDispatchId(
        fact,
        vector.authorization_scope_id as `scope_${string}`,
        vector.replay_generation as number,
      ),
    ).toBe(vector.dispatch_id as `dsp_${string}`);
  }
  for (const vector of (lifecycleVectors as { cases: Array<Record<string, unknown>> }).cases) {
    const releaseDigest =
      (vector.arrival_release as string | undefined) ?? `sha256:${"a".repeat(64)}`;
    const context: GenericWebhookConsumerContext = {
      source_id: "src",
      source_revision: 1,
      release_id: "rel",
      release_digest: releaseDigest as `sha256:${string}`,
      workflow_id: "wf",
      workflow_version: 1,
      workflow_digest: `fnv1a64:${"a".repeat(16)}`,
      trigger_id: "trg",
      binding_id: "bnd",
      binding_revision: 1,
      output_contract_digest: `sha256:${"a".repeat(64)}`,
      semantic_definition_digest: `sha256:${"a".repeat(64)}`,
      authorization_scope_id: "scope_test",
      admission_fence: vector.arrival_fence as number,
    };
    const decision = decideGenericWebhookLifecycle({
      lifecycle: {
        object: "canvas_release_lifecycle",
        format_version: 1,
        release_id: "rel",
        release_digest: releaseDigest as `sha256:${string}`,
        state: vector.state as "published" | "retired" | "quarantined",
        admission_fence: vector.arrival_fence as number,
        authorization_revision: vector.authorization_revision as number,
        retirement_cutoff: vector.retirement_cutoff as number,
        revoke_at: (vector.revoke_at as string | undefined) ?? null,
        invalidate_prior: (vector.invalidate_prior as boolean | undefined) ?? false,
        authority: {
          id: "lca_test",
          revision: 1,
          key_id: "lak_test",
          scheme: "hmac-sha256",
          signature: "0".repeat(64),
        },
      },
      context,
      phase: vector.phase as "new_ingress" | "pre_enqueue" | "retained_consumption" | "settlement",
      authorityAuthenticated: true,
      retentionValid: true,
      currentAuthorizationRevision: vector.current_authorization_revision as number,
      arrivalRelease: vector.arrival_release as string | undefined,
      queuedRelease: vector.queued_release as string | undefined,
      issuedAt: vector.issued_at as number,
      consumptionAuthorized: vector.consumption_authorized as boolean | undefined,
      evaluationTime: vector.evaluation_time as number,
      retentionExpiresAt: vector.retention_expires_at as number,
    });
    expect(decision).toBe(vector.expected as GenericWebhookLifecycleDecision);
  }
});

test("the frozen assertion rejects every catalogued materialized-message mutation", () => {
  const base = issueFixture.expected.message as unknown as {
    body: string;
    consumer_context: GenericWebhookConsumerContext;
    [key: string]: unknown;
  };
  const message = () =>
    ({
      ...structuredClone(base),
      body: Buffer.from(base.body, "base64url"),
    }) as unknown as GenericWebhookAdmissionMessage;
  const publicKey = Buffer.from(
    "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
    "hex",
  ).toString("base64url");
  const verify = (candidate: GenericWebhookAdmissionMessage) =>
    verifyGenericWebhookAssertion({
      message: candidate,
      expectedContext: base.consumer_context,
      expectedQueue: issueFixture.q,
      expectedAudience: issueFixture.q.endpoint_id,
      publicKey,
      expectedKey: issueFixture.assertion_key,
      now: issueFixture.evaluation_times.admission,
    });
  verify(message());
  const mutations: Array<[string, (candidate: GenericWebhookAdmissionMessage) => void]> = [
    ["body", (candidate) => (candidate.body = Buffer.from("{}"))],
    ["q.incarnation", (candidate) => (candidate.q.incarnation = "inc_other")],
    [
      "assertion.transport.body_sha256",
      (candidate) =>
        ((candidate.assertion.payload.transport as Record<string, unknown>).body_sha256 =
          "sha256:" + "0".repeat(64)),
    ],
    ["assertion.signature", (candidate) => (candidate.assertion.signature = "0".repeat(86))],
    ["assertion.claims", (candidate) => ((candidate.assertion.payload.claims as unknown[]) = [])],
    [
      "message.release_digest",
      (candidate) => (candidate.release_digest = `sha256:${"0".repeat(64)}`),
    ],
    ["assertion.kid", (candidate) => (candidate.assertion.kid = "hak_other")],
    [
      "assertion.key_version",
      (candidate) => ((candidate.assertion.payload.key_version as unknown) = "99"),
    ],
    [
      "assertion.ring_revision",
      (candidate) => ((candidate.assertion.payload.ring_revision as unknown) = "99"),
    ],
    ["message.received_at", (candidate) => (candidate.received_at = 2)],
    ["message.retention_expires_at", (candidate) => (candidate.retention_expires_at = 1)],
    [
      "consumer_context.workflow_id",
      (candidate) =>
        ((candidate.consumer_context as { workflow_id: string }).workflow_id = "wf_other"),
    ],
  ];
  for (const [name, mutate] of mutations) {
    const candidate = message();
    mutate(candidate);
    expect(() => verify(candidate), name).toThrow();
  }
  const queueMismatch = message();
  queueMismatch.q.incarnation = "inc_other";
  expect(() => verify(queueMismatch)).toThrow(
    "Message Q field incarnation is not the signed queue identity.",
  );
});

test("publishing persists the complete release bundle with its initial lifecycle", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const service = createGenericWebhookTriggerService({
    db,
    now: () => "2026-09-16T00:00:00.000Z",
    lifecycleSecret: "lifecycle-secret",
  });
  const release = createGenericWebhookRelease({
    manifest: BUILTIN_GITHUB_ISSUE_OPENED.manifest,
    policy: BUILTIN_GITHUB_ISSUE_OPENED.policy,
    output_contract: issueOutputContract,
    binding: {
      object: "canvas_workflow_binding",
      format_version: 1,
      binding_id: "bnd_issue",
      workflow_id: "wf_support",
      workflow_version: 2,
      workflow_digest: `fnv1a64:${"a".repeat(16)}`,
      trigger_id: "trg_issue",
      source_id: "src_github",
      source_revision: 3,
      binding_revision: 1,
      authorization_scope_id: "scope_github_issue",
      state: "draft",
      created_at: "2026-09-16T00:00:00.000Z",
      input_map: issueInputMap,
    },
    workflow_digest: `fnv1a64:${"a".repeat(16)}`,
    author: "test",
    created_at: "2026-09-16T00:00:00.000Z",
    release_id: "rel_issue",
  });
  expect(
    service.publish({
      manifest: BUILTIN_GITHUB_ISSUE_OPENED.manifest,
      policy: BUILTIN_GITHUB_ISSUE_OPENED.policy,
      output_contract: issueOutputContract,
      binding: {
        object: "canvas_workflow_binding",
        format_version: 1,
        binding_id: "bnd_issue",
        workflow_id: "wf_support",
        workflow_version: 2,
        workflow_digest: `fnv1a64:${"a".repeat(16)}`,
        trigger_id: "trg_issue",
        source_id: "src_github",
        source_revision: 3,
        binding_revision: 1,
        authorization_scope_id: "scope_github_issue",
        state: "draft",
        created_at: "2026-09-16T00:00:00.000Z",
        input_map: issueInputMap,
      },
      workflow_digest: `fnv1a64:${"a".repeat(16)}`,
      author: "test",
      created_at: "2026-09-16T00:00:00.000Z",
      release_id: "rel_issue",
    }),
  ).toEqual(release);
  const initialLifecycle = service.store.getLifecycle(release.release_digest);
  expect(initialLifecycle).toMatchObject({
    release_id: release.release_id,
    release_digest: release.release_digest,
    state: "published",
    admission_fence: 1,
    authorization_revision: 1,
  });
  verifyGenericWebhookLifecycle(initialLifecycle!, "lifecycle-secret");
  const advancedLifecycle = service.advancePublishedLifecycle({
    release_id: release.release_id,
    authorization_revision: 3,
  });
  expect(advancedLifecycle).toMatchObject({
    state: "published",
    admission_fence: 3,
    authorization_revision: 3,
    authority: { revision: 2 },
  });
  verifyGenericWebhookLifecycle(advancedLifecycle, "lifecycle-secret");
  expect(
    service.advancePublishedLifecycle({
      release_id: release.release_id,
      authorization_revision: 3,
    }),
  ).toEqual(advancedLifecycle);
  expect(() =>
    service.advancePublishedLifecycle({
      release_id: release.release_id,
      authorization_revision: 2,
    }),
  ).toThrow(/cannot move backward/u);
  expect(service.store.getArtifacts(release.release_digest)).toMatchObject({
    release,
    manifest: BUILTIN_GITHUB_ISSUE_OPENED.manifest,
    output_contract: issueOutputContract,
  });
  db.prepare("UPDATE canvas_trigger_output_contracts SET output_contract_json = ?").run(
    canonicalWorkflowJson({
      ...issueOutputContract,
      digest: `sha256:${"0".repeat(64)}`,
    }),
  );
  expect(service.store.getArtifacts(release.release_digest)).toBeUndefined();
  expect(() =>
    db.prepare("UPDATE canvas_trigger_releases SET trigger_id = 'changed'").run(),
  ).toThrow(/immutable/u);
  const lifecycle = signGenericWebhookLifecycle(
    {
      object: "canvas_release_lifecycle",
      format_version: 1,
      release_id: release.release_id,
      release_digest: release.release_digest,
      state: "retired",
      admission_fence: 3,
      authorization_revision: 3,
      retirement_cutoff: 4,
      invalidate_prior: false,
      authority: {
        id: "lca_issue",
        revision: 3,
        key_id: "lak_issue",
        scheme: "hmac-sha256",
      },
    },
    "lifecycle-secret",
  );
  verifyGenericWebhookLifecycle(lifecycle, "lifecycle-secret");
  service.store.publishLifecycle(lifecycle, "lifecycle-secret");
  const rollback = signGenericWebhookLifecycle(
    {
      ...lifecycle,
      authority: { ...lifecycle.authority, revision: lifecycle.authority.revision + 1 },
      authorization_revision: lifecycle.authorization_revision - 1,
    },
    "lifecycle-secret",
  );
  expect(() => service.store.publishLifecycle(rollback, "lifecycle-secret")).toThrow(
    /cannot move backward/u,
  );
  expect(
    decideGenericWebhookLifecycle({
      lifecycle: service.store.getLifecycle(release.release_digest),
      context: { ...releaseToContext(release), admission_fence: 3 },
      phase: "retained_consumption",
      authorityAuthenticated: true,
      retentionValid: true,
      currentAuthorizationRevision: 3,
      arrivalRelease: release.release_digest,
      queuedRelease: release.release_digest,
      issuedAt: 1,
      evaluationTime: 1,
      retentionExpiresAt: 100,
    }),
  ).toBe("consume_admitted_backlog");
  db.close();
});

test("HTTP publish completes the binding identity before persistence and readback", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const service = createGenericWebhookTriggerService({
    db,
    now: () => "2026-09-16T00:00:00.000Z",
    lifecycleSecret: "lifecycle-secret",
  });
  const request = {
    manifest: BUILTIN_GITHUB_ISSUE_OPENED.manifest,
    policy: BUILTIN_GITHUB_ISSUE_OPENED.policy,
    output_contract: issueOutputContract,
    binding: {
      object: "canvas_workflow_binding",
      format_version: 1,
      binding_id: "bnd_http",
      workflow_id: "wf_support",
      workflow_version: 2,
      binding_revision: 1,
      authorization_scope_id: "scope_github_issue",
      state: "draft",
      created_at: "2026-09-16T00:00:00.000Z",
      input_map: issueInputMap,
    },
    workflow_digest: `fnv1a64:${"a".repeat(16)}`,
    author: "http-test",
    created_at: "2026-09-16T00:00:00.000Z",
    release_id: "rel_http",
  };
  const mismatched = structuredClone(request);
  (mismatched.binding as Record<string, unknown>).trigger_id = "trg_other";
  expect(() => service.publish(mismatched as never)).toThrow(
    "Binding trigger_id does not match the release.",
  );
  const malformed = structuredClone(request) as typeof request & {
    binding: Record<string, unknown>;
  };
  malformed.binding.unexpected = true;
  expect(() => service.publish(malformed as never)).toThrow(
    "Binding artifact has an unexpected or missing member.",
  );
  const customInputIds = [
    "repositoryId",
    "issueId",
    "action",
    "repositoryArchived",
    "actionAgain",
    "issueState",
  ];
  const mismatchedOutput = {
    ...request,
    manifest: {
      ...request.manifest,
      extract: request.manifest.extract.map((entry, index) => ({
        ...entry,
        input_id: customInputIds[index]!,
      })),
    },
    binding: {
      ...request.binding,
      input_map: request.binding.input_map.map((entry, index) => ({
        ...entry,
        input_id: customInputIds[index]!,
      })),
    },
  };
  expect(() =>
    service.check(mismatchedOutput.manifest, undefined, request.output_contract),
  ).toThrow("Output contract does not match manifest extraction.");
  expect(() => service.publish(mismatchedOutput as never)).toThrow(
    "Output contract does not match the binding input map.",
  );
  const encoded = Buffer.from(JSON.stringify(request));
  const httpRequest = Object.assign(Readable.from([encoded]), {
    method: "POST",
    headers: { host: "127.0.0.1:4127", "content-length": String(encoded.byteLength) },
  }) as unknown as IncomingMessage;
  let statusCode = 0;
  let body = "";
  const httpResponse = {
    writeHead(status: number) {
      statusCode = status;
    },
    end(chunk?: string) {
      body = chunk ?? "";
    },
  } as unknown as ServerResponse;

  expect(
    await handleGenericWebhookTriggerV3HttpRoute({
      request: httpRequest,
      response: httpResponse,
      url: new URL("http://127.0.0.1:4127/v3/canvas/triggers/publish"),
      service,
    }),
  ).toBe(true);
  expect(statusCode).toBe(201);
  const release = JSON.parse(body) as GenericWebhookRelease;
  const artifacts = service.store.getArtifacts(release.release_digest);
  expect(artifacts).toMatchObject({
    release,
    binding: {
      trigger_id: BUILTIN_GITHUB_ISSUE_OPENED.manifest.trigger_id,
      source_id: BUILTIN_GITHUB_ISSUE_OPENED.manifest.source.source_id,
      source_revision: BUILTIN_GITHUB_ISSUE_OPENED.manifest.source.source_revision,
      workflow_digest: request.workflow_digest,
      release_id: release.release_id,
      release_digest: release.release_digest,
    },
  });
  expect(service.store.getLifecycle(release.release_digest)?.state).toBe("published");

  const advanceBody = Buffer.from(
    JSON.stringify({ release_id: release.release_id, authorization_revision: 3 }),
  );
  statusCode = 0;
  body = "";
  expect(
    await handleGenericWebhookTriggerV3HttpRoute({
      request: Object.assign(Readable.from([advanceBody]), {
        method: "POST",
        headers: { host: "127.0.0.1:4127", "content-length": String(advanceBody.byteLength) },
      }) as unknown as IncomingMessage,
      response: httpResponse,
      url: new URL("http://127.0.0.1:4127/v3/canvas/triggers/lifecycle/advance"),
      service,
    }),
  ).toBe(true);
  expect(statusCode).toBe(200);
  expect(JSON.parse(body).lifecycle).toMatchObject({
    state: "published",
    authorization_revision: 3,
    admission_fence: 3,
  });

  db.exec("DROP TRIGGER canvas_trigger_bindings_immutable");
  db.prepare("UPDATE canvas_trigger_bindings SET binding_json = ? WHERE release_digest = ?").run(
    canonicalWorkflowJson({
      ...artifacts!.binding,
      workflow_digest: `fnv1a64:${"b".repeat(16)}`,
    }),
    release.release_digest,
  );
  expect(service.store.getArtifacts(release.release_digest)).toBeUndefined();
  db.prepare("UPDATE canvas_trigger_bindings SET binding_json = ? WHERE release_digest = ?").run(
    canonicalWorkflowJson({ ...artifacts!.binding, unexpected: true }),
    release.release_digest,
  );
  expect(service.store.getArtifacts(release.release_digest)).toBeUndefined();
  db.close();
});

test("a queued pre-retirement message is admitted after retirement and ACK recovery never redispatches", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const dispatched: string[] = [];
  let settlementAttempts = 0;
  let trustedNow = 1;
  let completionWriteLost = true;
  let reconciliations = 0;
  let releaseDispatch!: () => void;
  let signalDispatchStarted!: () => void;
  const dispatchGate = new Promise<void>((resolve) => {
    releaseDispatch = resolve;
  });
  const dispatchStarted = new Promise<void>((resolve) => {
    signalDispatchStarted = resolve;
  });
  const service = createGenericWebhookTriggerService({
    db,
    now: () => "2026-09-16T00:00:00.000Z",
    nowEpoch: () => trustedNow,
    lifecycleSecret: "lifecycle-secret",
    dispatch: async ({ dispatch_id, invocation_id }) => {
      dispatched.push(dispatch_id);
      if (dispatched.length === 1) {
        signalDispatchStarted();
        await dispatchGate;
      }
      return { invocation_id, workflow_run_id: "run_signed" };
    },
    reconcileDispatch: async ({ invocation_id }) => {
      reconciliations += 1;
      return { completed: true, invocation_id, workflow_run_id: "run_signed" };
    },
    settle: async () => {
      settlementAttempts += 1;
      if (settlementAttempts === 1) throw new Error("ACK transport interrupted");
      return { durable: true };
    },
  });
  const originalUpdateDispatch = service.store.updateDispatch;
  service.store.updateDispatch = (input) => {
    if (completionWriteLost && input.dispatch_completed_at) {
      completionWriteLost = false;
      throw new Error("simulated lost completion write");
    }
    return originalUpdateDispatch(input);
  };
  const release = createGenericWebhookRelease({
    manifest: BUILTIN_GITHUB_ISSUE_OPENED.manifest,
    policy: BUILTIN_GITHUB_ISSUE_OPENED.policy,
    output_contract: issueOutputContract,
    binding: {
      object: "canvas_workflow_binding",
      format_version: 1,
      binding_id: "bnd_signed",
      workflow_id: "wf_support",
      workflow_version: 4,
      workflow_digest: `fnv1a64:${"b".repeat(16)}`,
      trigger_id: "trg_issue",
      source_id: "src_github",
      source_revision: 3,
      binding_revision: 1,
      authorization_scope_id: "scope_github_issue",
      state: "draft",
      created_at: "2026-09-16T00:00:00.000Z",
      input_map: issueInputMap,
    },
    workflow_digest: `fnv1a64:${"b".repeat(16)}`,
    author: "test",
    created_at: "2026-09-16T00:00:00.000Z",
    release_id: "rel_signed",
  });
  const context = { ...releaseToContext(release), admission_fence: 1 };
  const body = issueBody();
  const headers = {} as const;
  const claims = [
    {
      id: "c_repo_id",
      type: "uint64" as const,
      value: 7001,
      integrity: "authenticated_body" as const,
      authority: "authenticated" as const,
    },
    {
      id: "c_issue_id",
      type: "uint64" as const,
      value: 9001,
      integrity: "authenticated_body" as const,
      authority: "authenticated" as const,
    },
    {
      id: "c_repo_archived",
      type: "boolean" as const,
      value: false,
      integrity: "authenticated_body" as const,
      authority: "authenticated" as const,
    },
    {
      id: "c_action",
      type: "string" as const,
      value: "opened",
      integrity: "authenticated_body" as const,
      authority: "authenticated" as const,
    },
    {
      id: "c_sender_id",
      type: "uint64" as const,
      value: 99,
      integrity: "authenticated_body" as const,
      authority: "authenticated" as const,
    },
    {
      id: "c_issue_archived",
      type: "boolean" as const,
      value: false,
      integrity: "authenticated_body" as const,
      authority: "authenticated" as const,
    },
    {
      id: "c_issue_state",
      type: "string" as const,
      value: "open",
      integrity: "authenticated_body" as const,
      authority: "authenticated" as const,
    },
  ];
  claims.sort(
    (left, right) =>
      BUILTIN_GITHUB_ISSUE_OPENED.policy.selectors.findIndex(
        (selector) => selector.id === left.id,
      ) -
      BUILTIN_GITHUB_ISSUE_OPENED.policy.selectors.findIndex(
        (selector) => selector.id === right.id,
      ),
  );
  const hash = (value: unknown) =>
    `sha256:${createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex")}`;
  const bodySha = `sha256:${createHash("sha256").update(body).digest("hex")}` as `sha256:${string}`;
  const q = {
    service_instance_id: "svc_fixture",
    customer_id: "cus_fixture",
    endpoint_id: "end_fixture",
    incarnation: "inc_fixture",
  };
  const transportId =
    "trn_" +
    createHash("sha256")
      .update(
        canonicalWorkflowJson({
          q,
          body_sha256: bodySha,
          replay_generation: 0,
          manual_nonce_or_null: null,
        }),
      )
      .digest("hex");
  const transport = {
    transport_id: transportId,
    message_id:
      "msg_" +
      createHash("sha256")
        .update(canonicalWorkflowJson({ transport_id: transportId, body_sha256: bodySha }))
        .digest("hex"),
    body_sha256: bodySha,
    body_length: body.length,
    headers_sha256: hash(headers),
    replay_generation: 0,
  };
  const payload = {
    object: "herald_ingress_assertion_payload",
    version: 2,
    alg: "Ed25519",
    kid: "hak_fixture",
    key_version: "1",
    ring_revision: "1",
    mode: "production",
    audience: "fixture",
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
    transport,
    consumer_context: context,
    claims,
    claims_digest: hash(claims),
    times: {
      received_at: "1",
      verified_at: "1",
      issued_at: "1",
      provider_timestamp: null,
      expires_at: "9999999999",
      retention_expires_at: "9999999999",
    },
  };
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicKeyBytes = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const signature = sign(
    null,
    Buffer.concat([
      Buffer.from("herald.ingress-assertion.v2\0"),
      Buffer.from(canonicalWorkflowJson(payload)),
    ]),
    privateKey,
  ).toString("base64url");
  const message = {
    object: "herald_message" as const,
    version: 3 as const,
    q,
    message_id: transport.message_id as `msg_${string}`,
    transport_id: transport.transport_id as `trn_${string}`,
    fingerprint: `fp_${bodySha.slice("sha256:".length)}` as `fp_${string}`,
    received_at: 1,
    received_at_ns: "1000000000",
    body,
    body_sha256: bodySha,
    body_length: body.length,
    headers,
    headers_sha256: hash(headers) as `sha256:${string}`,
    release_digest: release.release_digest,
    consumer_context: context,
    claims,
    claims_digest: hash(claims) as `sha256:${string}`,
    assertion: {
      object: "herald_ingress_assertion" as const,
      version: 2 as const,
      alg: "Ed25519" as const,
      kid: "hak_fixture",
      payload,
      signature,
    },
    lease: { lease_id: "lease", lease_epoch: "1", leased_until: 100 },
    retention_expires_at: 9_999_999_999,
    policy_digest: BUILTIN_GITHUB_ISSUE_OPENED.manifest.transport.policy_digest,
  };
  service.publish({
    manifest: BUILTIN_GITHUB_ISSUE_OPENED.manifest,
    policy: BUILTIN_GITHUB_ISSUE_OPENED.policy,
    output_contract: issueOutputContract,
    binding: {
      object: "canvas_workflow_binding",
      format_version: 1,
      binding_id: "bnd_signed",
      workflow_id: "wf_support",
      workflow_version: 4,
      workflow_digest: `fnv1a64:${"b".repeat(16)}`,
      trigger_id: "trg_issue",
      source_id: "src_github",
      source_revision: 3,
      binding_revision: 1,
      authorization_scope_id: "scope_github_issue",
      state: "draft",
      created_at: "2026-09-16T00:00:00.000Z",
      input_map: issueInputMap,
    },
    workflow_digest: `fnv1a64:${"b".repeat(16)}`,
    author: "test",
    created_at: "2026-09-16T00:00:00.000Z",
    release_id: "rel_signed",
  });
  const lifecycle = signGenericWebhookLifecycle(
    {
      object: "canvas_release_lifecycle",
      format_version: 1,
      release_id: release.release_id,
      release_digest: release.release_digest,
      state: "retired",
      admission_fence: 2,
      authorization_revision: 2,
      retirement_cutoff: 2,
      invalidate_prior: false,
      authority: {
        id: "lca_signed",
        revision: 2,
        key_id: "lak_signed",
        scheme: "hmac-sha256",
      },
    },
    "lifecycle-secret",
  );
  service.store.publishLifecycle(lifecycle, "lifecycle-secret");
  const first = service.admit({
    message,
    expectedQueue: q,
    expectedAudience: "fixture",
    publicKey: publicKeyBytes.toString("base64url"),
    lifecycleSecret: "lifecycle-secret",
    currentAuthorizationRevision: 1,
    now: 1,
  });
  expect(first.outcome).toBe("admitted");
  service.store.renewDeliveryLease({
    message_id: message.message_id,
    lease_id: "lease",
    lease_owner: "svc_fixture",
    lease_epoch: "1",
    leased_until: 200,
  });
  expect(
    db
      .prepare("SELECT leased_until FROM canvas_trigger_dispatch_deliveries WHERE message_id = ?")
      .get(message.message_id),
  ).toEqual({ leased_until: 200 });
  trustedNow = 200;
  expect(() =>
    service.store.settle({
      message_id: message.message_id,
      dispatch_id: first.evaluation!.dispatch_id!,
      lease_id: "lease",
      lease_owner: "svc_fixture",
      lease_epoch: "1",
      leased_until: 200,
      state: "acked",
    }),
  ).toThrow(/current delivery lease fence/u);
  trustedNow = 1;
  const firstProcess = service.processAvailable();
  await dispatchStarted;
  trustedNow = 62;
  expect(await service.processAvailable()).toBe(0);
  releaseDispatch();
  expect(await firstProcess).toBe(0);
  expect(dispatched).toHaveLength(1);
  expect(settlementAttempts).toBe(0);
  const dispatchId = first.evaluation?.dispatch_id;
  expect(dispatchId).toBeDefined();
  if (!dispatchId) throw new Error("The admitted message did not receive a dispatch id.");
  expect(
    db.prepare("SELECT state FROM canvas_trigger_dispatches WHERE dispatch_id = ?").get(dispatchId),
  ).toEqual({ state: "uncertain" });
  expect(() =>
    service.store.settle({
      message_id: message.message_id,
      dispatch_id: dispatchId,
      lease_id: "lease",
      lease_owner: "wrong_owner",
      lease_epoch: "1",
      leased_until: 200,
      state: "acked",
    }),
  ).toThrow(/current delivery lease fence/u);
  const noReconciler = createGenericWebhookTriggerService({
    db,
    now: () => "2026-09-16T00:00:00.000Z",
    nowEpoch: () => trustedNow,
    lifecycleSecret: "lifecycle-secret",
    dispatch: async ({ invocation_id }) => {
      dispatched.push("unexpected");
      return { invocation_id, workflow_run_id: "run_unexpected" };
    },
  });
  expect(await noReconciler.processAvailable()).toBe(0);
  expect(dispatched).toHaveLength(1);
  const wrongReconciler = createGenericWebhookTriggerService({
    db,
    now: () => "2026-09-16T00:00:00.000Z",
    nowEpoch: () => trustedNow,
    lifecycleSecret: "lifecycle-secret",
    reconcileDispatch: async () => ({
      completed: true as const,
      invocation_id: "inv_unrelated",
      workflow_run_id: "run_unrelated",
    }),
    settle: async () => ({ durable: true }),
  });
  expect(await wrongReconciler.processAvailable()).toBe(0);
  expect(dispatched).toHaveLength(1);
  expect(settlementAttempts).toBe(0);
  expect(
    db
      .prepare("SELECT state, diagnostic FROM canvas_trigger_dispatches WHERE dispatch_id = ?")
      .get(dispatchId),
  ).toMatchObject({
    state: "uncertain",
    diagnostic: expect.stringMatching(/simulated lost completion write.*invocation identity/u),
  });
  expect(await service.processAvailable()).toBe(0);
  expect(dispatched).toHaveLength(1);
  expect(reconciliations).toBe(1);
  expect(settlementAttempts).toBe(1);
  expect(await service.processAvailable()).toBe(1);
  expect(dispatched).toHaveLength(1);
  expect(settlementAttempts).toBe(2);
  expect(
    db.prepare("SELECT state FROM canvas_trigger_dispatches WHERE dispatch_id = ?").get(dispatchId),
  ).toEqual({ state: "settled" });
  const release2 = createGenericWebhookRelease({
    manifest: BUILTIN_GITHUB_ISSUE_OPENED.manifest,
    policy: BUILTIN_GITHUB_ISSUE_OPENED.policy,
    output_contract: issueOutputContract,
    binding: {
      object: "canvas_workflow_binding",
      format_version: 1,
      binding_id: "bnd_signed_v5",
      workflow_id: "wf_support",
      workflow_version: 5,
      workflow_digest: `fnv1a64:${"c".repeat(16)}`,
      trigger_id: "trg_issue",
      source_id: "src_github",
      source_revision: 3,
      binding_revision: 2,
      authorization_scope_id: "scope_github_issue",
      state: "draft",
      created_at: "2026-09-16T00:00:00.000Z",
      input_map: issueInputMap,
    },
    workflow_digest: `fnv1a64:${"c".repeat(16)}`,
    author: "test",
    created_at: "2026-09-16T00:00:00.000Z",
    release_id: "rel_signed_v5",
  });
  service.publish({
    manifest: BUILTIN_GITHUB_ISSUE_OPENED.manifest,
    policy: BUILTIN_GITHUB_ISSUE_OPENED.policy,
    output_contract: issueOutputContract,
    binding: {
      object: "canvas_workflow_binding",
      format_version: 1,
      binding_id: "bnd_signed_v5",
      workflow_id: "wf_support",
      workflow_version: 5,
      workflow_digest: `fnv1a64:${"c".repeat(16)}`,
      trigger_id: "trg_issue",
      source_id: "src_github",
      source_revision: 3,
      binding_revision: 2,
      authorization_scope_id: "scope_github_issue",
      state: "draft",
      created_at: "2026-09-16T00:00:00.000Z",
      input_map: issueInputMap,
    },
    workflow_digest: `fnv1a64:${"c".repeat(16)}`,
    author: "test",
    created_at: "2026-09-16T00:00:00.000Z",
    release_id: "rel_signed_v5",
  });
  expect(service.store.getLifecycle(release2.release_digest)).toMatchObject({
    state: "published",
    admission_fence: 1,
    authorization_revision: 1,
  });
  expect(() => service.store.getReleaseByManifestDigest(release.manifest_digest)).toThrow(
    /multiple persisted releases/u,
  );
  const laterDelivery = {
    ...structuredClone(message),
    message_id: "msg_release_v5_delivery" as `msg_${string}`,
    transport_id: "trn_release_v5_delivery" as `trn_${string}`,
    release_digest: release2.release_digest,
    consumer_context: { ...releaseToContext(release2), admission_fence: 1 },
    lease: { lease_id: "lease_v5", lease_epoch: "4", leased_until: 100 },
  } as GenericWebhookAdmissionMessage;
  service.store.admit(
    laterDelivery,
    { semantic_fact_id: first.evaluation!.semantic_fact_id!, dispatch_id: dispatchId },
    {
      authorization_scope_id: release2.authorization_scope_id,
      lease_id: laterDelivery.lease.lease_id,
      lease_owner: laterDelivery.q.service_instance_id,
      lease_epoch: laterDelivery.lease.lease_epoch,
      leased_until: laterDelivery.lease.leased_until,
      settlement_intent: { message_id: laterDelivery.message_id, outcome: "ack" },
    },
  );
  service.store.publishLifecycle(
    signGenericWebhookLifecycle(
      {
        object: "canvas_release_lifecycle",
        format_version: 1,
        release_id: release2.release_id,
        release_digest: release2.release_digest,
        state: "published",
        admission_fence: 1,
        authorization_revision: 2,
        retirement_cutoff: 999,
        revoke_at: "1",
        invalidate_prior: false,
        authority: {
          id: "lca_signed_v5",
          revision: 2,
          key_id: "lak_signed",
          scheme: "hmac-sha256",
        },
      },
      "lifecycle-secret",
    ),
    "lifecycle-secret",
  );
  expect(await service.processAvailable()).toBe(0);
  expect(dispatched).toHaveLength(1);
  expect(settlementAttempts).toBe(2);
  expect(() =>
    service.store.settle({
      message_id: message.message_id,
      dispatch_id: dispatchId,
      lease_id: "lease",
      lease_owner: "svc_fixture",
      lease_epoch: "0",
      leased_until: 100,
      state: "retry",
    }),
  ).toThrow(/lease epoch moved backward/u);
  const q2 = { ...q, service_instance_id: "svc_fixture_2" };
  const transportId2 =
    "trn_" +
    createHash("sha256")
      .update(
        canonicalWorkflowJson({
          q: q2,
          body_sha256: bodySha,
          replay_generation: 0,
          manual_nonce_or_null: null,
        }),
      )
      .digest("hex");
  const transport2 = {
    ...transport,
    transport_id: transportId2,
    message_id:
      "msg_" +
      createHash("sha256")
        .update(canonicalWorkflowJson({ transport_id: transportId2, body_sha256: bodySha }))
        .digest("hex"),
  };
  const payload2 = {
    ...payload,
    q: q2,
    transport: transport2,
  };
  const signature2 = sign(
    null,
    Buffer.concat([
      Buffer.from("herald.ingress-assertion.v2\0"),
      Buffer.from(canonicalWorkflowJson(payload2)),
    ]),
    privateKey,
  ).toString("base64url");
  const secondMessage = {
    ...structuredClone(message),
    q: q2,
    message_id: transport2.message_id as `msg_${string}`,
    transport_id: transport2.transport_id as `trn_${string}`,
    assertion: {
      ...message.assertion,
      payload: payload2,
      signature: signature2,
    },
    lease: { lease_id: "lease_2", lease_epoch: "2", leased_until: 100 },
  } as GenericWebhookAdmissionMessage;
  const attached = service.admit({
    message: secondMessage,
    expectedQueue: q2,
    expectedAudience: "fixture",
    publicKey: publicKeyBytes.toString("base64url"),
    lifecycleSecret: "lifecycle-secret",
    currentAuthorizationRevision: 1,
    now: 1,
  });
  expect(attached.outcome).toBe("admitted");
  expect(await service.processAvailable()).toBe(1);
  expect(dispatched).toHaveLength(1);
  expect(settlementAttempts).toBe(3);
  const redelivery = {
    ...secondMessage,
    lease: { lease_id: "lease_3", lease_epoch: "3", leased_until: 100 },
  };
  expect(
    service.admit({
      message: redelivery,
      expectedQueue: q2,
      expectedAudience: "fixture",
      publicKey: publicKeyBytes.toString("base64url"),
      lifecycleSecret: "lifecycle-secret",
      currentAuthorizationRevision: 1,
      now: 1,
    }).outcome,
  ).toBe("duplicate");
  expect(await service.processAvailable()).toBe(1);
  expect(dispatched).toHaveLength(1);
  expect(settlementAttempts).toBe(4);
  expect(service.status().dispatches).toBe(1);
  expect(service.inspect(release.release_id)?.dispatches).toHaveLength(1);
  expect(service.inspect(release.release_id)?.dispatches[0]?.state).toBe("settled");
  db.close();
});

function releaseToContext(release: ReturnType<typeof createGenericWebhookRelease>) {
  return {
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
  };
}
