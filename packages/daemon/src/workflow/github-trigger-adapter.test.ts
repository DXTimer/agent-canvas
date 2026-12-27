import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type {
  AcceptWorkflowExternalEventResult,
  AuthenticatedWorkflowExternalEvent,
  GitHubPullRequestRecord,
} from "@agent-canvas/shared";
import type { GitHubPullRequestLifecycleClient } from "../pull-requests/github-client";
import { migrateIntegrationAndHumanControlTables } from "../db/schema-migrations";
import {
  createStoredGitHubWorkflowTriggerBindingResolver,
  GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT_V2,
  GITHUB_TRIGGER_AUTHORIZATION_PROFILE,
  GITHUB_TRIGGER_CAPABILITY,
  GITHUB_TRIGGER_READ_SCOPE,
  createGitHubWorkflowTriggerAdapter,
  type GitHubWorkflowTriggerAudit,
  type GitHubWorkflowTriggerIngressBinding,
} from "./github-trigger-adapter";
import { githubWorkflowTriggerIngressAuthority } from "./github-trigger-ingress-identity";

const WEBHOOK_HEAD_SHA = "d".repeat(40);
const POLL_HEAD_SHA = "c".repeat(40);

const binding: GitHubWorkflowTriggerIngressBinding = {
  integrationId: "github-repo-1",
  bindingId: "binding-1",
  githubHost: "github.com",
  repositoryId: "100",
  repositoryFullName: "DXTimer/agent-canvas",
  ingressAuthority: githubWorkflowTriggerIngressAuthority({
    integrationId: "github-repo-1",
    definitionId: "github",
    definitionVersion: 1,
    bindingId: "binding-1",
    hostId: "host-1",
    authorizationProfileId: GITHUB_TRIGGER_AUTHORIZATION_PROFILE,
    capabilities: [GITHUB_TRIGGER_CAPABILITY],
    scopes: [GITHUB_TRIGGER_READ_SCOPE],
    repositorySubject: {
      githubHost: "github.com",
      repositoryId: "100",
      repositoryFullName: "DXTimer/agent-canvas",
    },
  }),
  token: "provider-token",
  webhookSecret: "webhook-secret-at-least-sixteen-bytes",
};

function pullRequest(overrides: Partial<GitHubPullRequestRecord> = {}): GitHubPullRequestRecord {
  return {
    id: "PR_node",
    nodeId: "PR_node",
    githubHost: "github.com",
    repositoryId: "100",
    repositoryNodeId: "R_node",
    repositoryFullName: "DXTimer/agent-canvas",
    number: 42,
    url: "https://github.com/DXTimer/agent-canvas/pull/42",
    title: "Mutable title from polling",
    state: "open",
    isDraft: false,
    headRef: "mutable-head",
    headSha: POLL_HEAD_SHA,
    baseRef: "main",
    createdAt: "2026-09-09T00:00:00.000Z",
    updatedAt: "2026-09-09T00:10:00.000Z",
    lastSyncedAt: "2026-09-09T00:11:00.000Z",
    ...overrides,
  };
}

function client(
  overrides: Partial<GitHubPullRequestLifecycleClient> = {},
): GitHubPullRequestLifecycleClient {
  return {
    getPullRequest: async () => pullRequest(),
    findPullRequestsByHead: async () => [pullRequest()],
    listPullRequestsPage: async () => ({ items: [pullRequest()] }),
    listPullRequestLifecycleEventsPage: async () => ({ items: [] }),
    ...overrides,
  };
}

function webhookBody(
  action: string,
  updatedAt = "2026-09-09T00:10:00.000Z",
  state: "open" | "closed" = "open",
) {
  return Buffer.from(
    JSON.stringify({
      action,
      number: 42,
      repository: { id: 100, full_name: "DXTimer/agent-canvas" },
      pull_request: {
        number: 42,
        node_id: "PR_node",
        state,
        title: "Mutable title from webhook",
        created_at: "2026-09-09T00:00:00.000Z",
        updated_at: updatedAt,
        head: { ref: "different-head", sha: WEBHOOK_HEAD_SHA },
        base: { repo: { id: 100, full_name: "DXTimer/agent-canvas" } },
      },
    }),
  );
}

function acceptedResult(
  event: AuthenticatedWorkflowExternalEvent,
): AcceptWorkflowExternalEventResult {
  return {
    receipt: {
      id: `receipt:${event.factId}`,
      contract: event.contract,
      integrationId: event.integrationId,
      factId: event.factId,
      factDigest: event.payloadDigest,
      fields: event.fields,
      actor: event.actor,
      observedAt: event.observedAt,
      acceptedAt: event.observedAt,
    },
    delivery: {
      integrationId: event.integrationId,
      deliveryId: event.deliveryId,
      receiptId: `receipt:${event.factId}`,
      transport: event.transport,
      payloadDigest: event.payloadDigest,
      receivedAt: event.observedAt,
    },
    dispatches: [],
    duplicateFact: false,
    duplicateDelivery: false,
  };
}

function signed(rawBody: Buffer) {
  return `sha256=${createHmac("sha256", binding.webhookSecret).update(rawBody).digest("hex")}`;
}

function harness(providerClient = client()) {
  const events: AuthenticatedWorkflowExternalEvent[] = [];
  const batches: AuthenticatedWorkflowExternalEvent[][] = [];
  const audits: GitHubWorkflowTriggerAudit[] = [];
  const adapter = createGitHubWorkflowTriggerAdapter({
    resolveBinding: (integrationId) => {
      expect(integrationId).toBe(binding.integrationId);
      return binding;
    },
    clientFor: (resolved) => {
      expect(resolved).toBe(binding);
      return providerClient;
    },
    acceptAuthenticatedEvents: (batch) => {
      const copied = [...batch];
      batches.push(copied);
      events.push(...copied);
      return { results: copied.map(acceptedResult), matchedWaitIds: [] };
    },
    recordAudit: (event) => audits.push(event),
  });
  return { adapter, events, batches, audits };
}

describe("GitHub workflow trigger adapter", () => {
  test("publishes a v2 schema supported by the workflow trigger registry", () => {
    expect(GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT_V2.fields.at(-1)).toEqual({
      id: "observedHeadSha",
      schema: { type: "string" },
    });
  });

  test("authenticates exact webhook bytes and converges opened facts across transports", async () => {
    const state = harness();
    const rawBody = webhookBody("opened");
    await state.adapter.receiveWebhook({
      integrationId: binding.integrationId,
      eventName: "pull_request",
      deliveryId: "provider-delivery-1",
      signature: signed(rawBody),
      rawBody,
    });
    expect(await state.adapter.reconcile({ integrationId: binding.integrationId })).toEqual({
      accepted: 1,
      ignoredCurrentState: 0,
      complete: true,
    });

    expect(state.batches.map((batch) => batch.map((event) => event.contract.version))).toEqual([
      [1, 2],
      [1, 2],
    ]);
    const v1Events = state.events.filter((event) => event.contract.version === 1);
    expect(v1Events).toHaveLength(2);
    expect(v1Events[0]!.factId).toBe(v1Events[1]!.factId);
    expect(v1Events[0]!.fields).toEqual(v1Events[1]!.fields);
    expect(v1Events[0]!.fields).toEqual({
      action: "opened",
      githubHost: "github.com",
      repositoryId: "100",
      repositoryFullName: "DXTimer/agent-canvas",
      pullRequestId: "github-pr:PR_node",
      pullRequestNumber: 42,
      lifecycleEventId: "created:2026-09-09T00:00:00.000Z",
      lifecycleOccurredAt: "2026-09-09T00:00:00.000Z",
    });
    const v2Events = state.events.filter((event) => event.contract.version === 2);
    expect(v2Events.map((event) => event.fields.observedHeadSha)).toEqual([
      WEBHOOK_HEAD_SHA,
      POLL_HEAD_SHA,
    ]);
    expect(v2Events[0]!.factId).not.toBe(v2Events[1]!.factId);
    expect(v1Events[0]!.deliveryId).toBe("provider-delivery-1");
    expect(v2Events[0]!.deliveryId).toMatch(/^github-webhook-v2:[0-9a-f]+$/u);
    expect(v2Events[0]!.deliveryId).not.toBe(v1Events[0]!.deliveryId);
    expect(v2Events[1]!.deliveryId).not.toBe(v1Events[1]!.deliveryId);
    expect(v2Events[1]!.payloadDigest).not.toBe(v1Events[1]!.payloadDigest);
    expect(state.events.every((event) => event.ingressAuthority === binding.ingressAuthority)).toBe(
      true,
    );
    expect(v1Events.map((event) => event.transport)).toEqual(["webhook", "poll"]);
  });

  test("refuses a bad signature before attempting to parse the provider body", async () => {
    const state = harness();
    const rawBody = Buffer.from([0xff, 0xfe, 0xfd]);
    await expect(
      state.adapter.receiveWebhook({
        integrationId: binding.integrationId,
        eventName: "pull_request",
        deliveryId: "provider-delivery-2",
        signature: signed(Buffer.from("different exact bytes")),
        rawBody,
      }),
    ).rejects.toMatchObject({ code: "signature_invalid", status: 401 });
    expect(state.events).toHaveLength(0);
  });

  test("authenticates and acknowledges unrelated pull-request actions without a fact", async () => {
    const state = harness();
    const parsed = JSON.parse(
      webhookBody("closed", "2026-09-09T00:20:00.000Z", "closed").toString("utf8"),
    );
    delete parsed.pull_request.head;
    const rawBody = Buffer.from(JSON.stringify(parsed));
    await expect(
      state.adapter.receiveWebhook({
        integrationId: binding.integrationId,
        eventName: "pull_request",
        deliveryId: "provider-delivery-ignored",
        signature: signed(rawBody),
        rawBody,
      }),
    ).resolves.toEqual({ accepted: false });
    expect(state.events).toHaveLength(0);
  });

  test("uses the provider issue-event id for one reopened fact across webhook and poll", async () => {
    const providerClient = client({
      listPullRequestLifecycleEventsPage: async () => ({
        items: [
          {
            id: "900",
            nodeId: "PRE_node",
            event: "reopened",
            createdAt: "2026-09-09T00:10:00.000Z",
          },
        ],
      }),
    });
    const state = harness(providerClient);
    const rawBody = webhookBody("reopened");
    await state.adapter.receiveWebhook({
      integrationId: binding.integrationId,
      eventName: "pull_request",
      deliveryId: "provider-delivery-3",
      signature: signed(rawBody),
      rawBody,
    });
    await state.adapter.reconcile({ integrationId: binding.integrationId });

    const reopened = state.events.filter(
      (event) => event.contract.version === 1 && event.fields.action === "reopened",
    );
    expect(reopened).toHaveLength(2);
    expect(reopened[0]!.factId).toBe(reopened[1]!.factId);
    expect(reopened[0]!.fields).toEqual(reopened[1]!.fields);
    expect(reopened[0]!.fields.lifecycleEventId).toBe("event:900");
  });

  test("fails closed when a reopened webhook timestamp is ambiguous", async () => {
    const state = harness(
      client({
        listPullRequestLifecycleEventsPage: async () => ({
          items: ["901", "902"].map((id) => ({
            id,
            event: "reopened" as const,
            createdAt: "2026-09-09T00:10:00.000Z",
          })),
        }),
      }),
    );
    const rawBody = webhookBody("reopened");
    await expect(
      state.adapter.receiveWebhook({
        integrationId: binding.integrationId,
        eventName: "pull_request",
        deliveryId: "provider-delivery-4",
        signature: signed(rawBody),
        rawBody,
      }),
    ).rejects.toMatchObject({ code: "lifecycle_ambiguous", status: 409 });
    expect(state.events).toHaveLength(0);
  });

  test("turns unavailable reopened history into a retryable provider response", async () => {
    const state = harness(
      client({
        listPullRequestLifecycleEventsPage: async () => {
          throw new Error("provider credential detail must not escape");
        },
      }),
    );
    const rawBody = webhookBody("reopened");
    await expect(
      state.adapter.receiveWebhook({
        integrationId: binding.integrationId,
        eventName: "pull_request",
        deliveryId: "provider-delivery-5",
        signature: signed(rawBody),
        rawBody,
      }),
    ).rejects.toMatchObject({ code: "lifecycle_unavailable", status: 503 });
  });

  test("returns a resumable cursor without re-emitting the opened fact", async () => {
    const lifecyclePages: number[] = [];
    const state = harness(
      client({
        listPullRequestLifecycleEventsPage: async ({ page }) => {
          lifecyclePages.push(page);
          return page === 1
            ? {
                items: [
                  {
                    id: "903",
                    event: "reopened" as const,
                    createdAt: "2026-09-09T00:10:00.000Z",
                  },
                ],
                nextPage: 2,
              }
            : { items: [] };
        },
      }),
    );
    const first = await state.adapter.reconcile({
      integrationId: binding.integrationId,
      maxProviderPages: 2,
    });
    expect(first).toEqual({
      accepted: 2,
      ignoredCurrentState: 0,
      complete: false,
      nextCursor: {
        pullRequestPage: 1,
        pullRequestIndex: 0,
        lifecyclePage: 2,
        phase: "lifecycle",
      },
    });
    expect(
      await state.adapter.reconcile({
        integrationId: binding.integrationId,
        maxProviderPages: 2,
        cursor: first.nextCursor,
      }),
    ).toEqual({ accepted: 0, ignoredCurrentState: 0, complete: true });
    expect(lifecyclePages).toEqual([1, 2]);
    expect(
      state.events.filter(
        (event) => event.contract.version === 1 && event.fields.action === "opened",
      ),
    ).toHaveLength(1);
  });

  test("audits a currently closed pull request instead of starting it", async () => {
    const state = harness(
      client({
        listPullRequestsPage: async () => ({ items: [pullRequest({ state: "closed" })] }),
      }),
    );
    expect(await state.adapter.reconcile({ integrationId: binding.integrationId })).toEqual({
      accepted: 0,
      ignoredCurrentState: 1,
      complete: true,
    });
    expect(state.events).toHaveLength(0);
    expect(state.audits).toEqual([
      {
        outcome: "ignored_current_state",
        integrationId: binding.integrationId,
        repositoryId: binding.repositoryId,
        pullRequestId: "PR_node",
        currentState: "closed",
      },
    ]);
  });

  test("does not use the legacy singleton acceptance path for a versioned observation", async () => {
    let singletonCalls = 0;
    const adapter = createGitHubWorkflowTriggerAdapter({
      resolveBinding: () => binding,
      acceptAuthenticatedEvent: (event) => {
        singletonCalls += 1;
        return acceptedResult(event);
      },
      recordAudit: () => {},
    });
    const rawBody = webhookBody("opened");
    await expect(
      adapter.receiveWebhook({
        integrationId: binding.integrationId,
        eventName: "pull_request",
        deliveryId: "provider-delivery-no-batch",
        signature: signed(rawBody),
        rawBody,
      }),
    ).rejects.toMatchObject({ code: "binding_unavailable", status: 503 });
    expect(singletonCalls).toBe(0);
  });

  test("does not produce a reconciliation cursor when atomic acceptance fails", async () => {
    let batchCalls = 0;
    const adapter = createGitHubWorkflowTriggerAdapter({
      resolveBinding: () => binding,
      clientFor: () => client(),
      acceptAuthenticatedEvents: () => {
        batchCalls += 1;
        throw new Error("atomic batch refused");
      },
      recordAudit: () => {},
    });
    await expect(
      adapter.reconcile({ integrationId: binding.integrationId, maxProviderPages: 2 }),
    ).rejects.toThrow("atomic batch refused");
    expect(batchCalls).toBe(1);
  });

  test("rejects an unauthoritative head revision before batch acceptance", async () => {
    const state = harness();
    const parsed = JSON.parse(webhookBody("opened").toString("utf8"));
    parsed.pull_request.head.sha = "mutable-branch-name";
    const rawBody = Buffer.from(JSON.stringify(parsed));
    await expect(
      state.adapter.receiveWebhook({
        integrationId: binding.integrationId,
        eventName: "pull_request",
        deliveryId: "provider-delivery-invalid-head",
        signature: signed(rawBody),
        rawBody,
      }),
    ).rejects.toMatchObject({ code: "payload_invalid", status: 400 });
    expect(state.batches).toHaveLength(0);
  });
});

describe("stored GitHub workflow-trigger binding", () => {
  function storedBinding() {
    const db = new Database(":memory:");
    migrateIntegrationAndHumanControlTables(db);
    const timestamp = "2026-09-09T00:00:00.000Z";
    const repository = {
      githubHost: "github.com",
      repositoryId: "100",
      repositoryFullName: "DXTimer/agent-canvas",
    };
    db.prepare(
      `INSERT INTO integration_instances (
         id, definition_id, definition_version, label, host_id,
         non_secret_config_json, legacy_resource_refs_json, status, created_at, updated_at
       ) VALUES (?, 'github', 1, 'Repository', 'host-1', ?, '[]', 'configured', ?, ?)`,
    ).run(binding.integrationId, JSON.stringify(repository), timestamp, timestamp);
    db.prepare(
      `INSERT INTO integration_authorization_bindings (
         id, integration_instance_id, requirement_id, authorization_profile_id,
         host_id, state, capabilities_json, scopes_json, subject_json, secret_ref,
         issued_at, created_at, updated_at
       ) VALUES (?, ?, 'requirement-1', ?, 'host-1', 'active', ?, ?, ?, 'broker:secret',
         ?, ?, ?)`,
    ).run(
      binding.bindingId,
      binding.integrationId,
      GITHUB_TRIGGER_AUTHORIZATION_PROFILE,
      JSON.stringify([GITHUB_TRIGGER_CAPABILITY]),
      JSON.stringify([GITHUB_TRIGGER_READ_SCOPE]),
      JSON.stringify(repository),
      timestamp,
      timestamp,
      timestamp,
    );
    let secretReads = 0;
    const resolve = createStoredGitHubWorkflowTriggerBindingResolver({
      db,
      hostId: "host-1",
      now: () => "2026-09-09T01:00:00.000Z",
      readBindingSecret: () => {
        secretReads += 1;
        return { token: binding.token, webhookSecret: binding.webhookSecret };
      },
    });
    return { db, resolve, secretReads: () => secretReads };
  }

  test("resolves exactly one active scoped local credential without ambient fallback", async () => {
    const state = storedBinding();
    expect(await state.resolve(binding.integrationId)).toEqual(binding);
    expect(state.secretReads()).toBe(1);
    state.db.close();
  });

  test("fails closed before reading a secret when repository metadata drifts", async () => {
    const state = storedBinding();
    state.db
      .prepare("UPDATE integration_authorization_bindings SET subject_json = ? WHERE id = ?")
      .run(
        JSON.stringify({
          githubHost: "github.com",
          repositoryId: "101",
          repositoryFullName: "ExampleOrg/other",
        }),
        binding.bindingId,
      );
    await expect(state.resolve(binding.integrationId)).rejects.toThrow(
      "GitHub binding subject does not match its configured repository",
    );
    expect(state.secretReads()).toBe(0);
    state.db.close();
  });

  test("rejects expired bindings and does not fall back to an environment token", async () => {
    const state = storedBinding();
    state.db
      .prepare("UPDATE integration_authorization_bindings SET expires_at = ? WHERE id = ?")
      .run("2026-09-09T00:30:00.000Z", binding.bindingId);
    await expect(state.resolve(binding.integrationId)).rejects.toThrow(
      "Exactly one active local GitHub workflow-trigger binding is required",
    );
    expect(state.secretReads()).toBe(0);
    state.db.close();
  });
});
