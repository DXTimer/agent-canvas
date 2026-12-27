import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  canonicalWorkflowJson,
  type AcceptWorkflowExternalEventResult,
  type AuthenticatedWorkflowExternalEvent,
  type WorkflowExternalEventContract,
  type WorkflowExternalEventIngressAuthority,
} from "@agent-canvas/shared";
import type { GitHubPullRequestRecord } from "@agent-canvas/shared";
import {
  createOctokitPullRequestClient,
  type GitHubPage,
  type GitHubPullRequestLifecycleClient,
  type GitHubPullRequestLifecycleEvent,
} from "../pull-requests/github-client";
import { stableId } from "../system/ids";
import { githubWorkflowTriggerIngressAuthority } from "./github-trigger-ingress-identity";

export const GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT = {
  capabilityId: "github.pull_request.lifecycle",
  version: 1,
  fields: [
    { id: "action", schema: { type: "string", enum: ["opened", "reopened"] } },
    { id: "githubHost", schema: { type: "string" } },
    { id: "repositoryId", schema: { type: "string" } },
    { id: "repositoryFullName", schema: { type: "string" } },
    { id: "pullRequestId", schema: { type: "string" } },
    { id: "pullRequestNumber", schema: { type: "integer" } },
    { id: "lifecycleEventId", schema: { type: "string" } },
    { id: "lifecycleOccurredAt", schema: { type: "string" } },
  ],
  subjectKeyField: "pullRequestId",
  repositorySubject: { repositoryIdField: "repositoryId" },
} as const satisfies WorkflowExternalEventContract;

export const GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT_V2 = {
  ...GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT,
  version: 2,
  fields: [
    ...GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT.fields,
    {
      id: "observedHeadSha",
      schema: { type: "string" },
    },
  ],
} as const satisfies WorkflowExternalEventContract;

export const GITHUB_TRIGGER_CAPABILITY = "pull_request_lifecycle_events";
export const GITHUB_TRIGGER_READ_SCOPE = "pull_requests:read";
export const GITHUB_TRIGGER_AUTHORIZATION_PROFILE = "webhook-and-pull-request-read";

export type GitHubWorkflowTriggerBinding = {
  integrationId: string;
  bindingId: string;
  githubHost: string;
  repositoryId: string;
  repositoryFullName: string;
  /** Present only on bindings resolved through the exact stored ingress identity. */
  ingressAuthority?: WorkflowExternalEventIngressAuthority;
  token: string;
  webhookSecret: string;
};

export type GitHubWorkflowTriggerIngressBinding = GitHubWorkflowTriggerBinding & {
  ingressAuthority: WorkflowExternalEventIngressAuthority;
};

export type GitHubWorkflowTriggerAudit = {
  outcome: "ignored_current_state" | "backfill_incomplete";
  integrationId: string;
  repositoryId: string;
  pullRequestId?: string;
  currentState?: GitHubPullRequestRecord["state"];
  cursor?: GitHubWorkflowTriggerReconcileCursor;
};

export type GitHubWorkflowTriggerReconcileCursor = {
  pullRequestPage: number;
  pullRequestIndex: number;
  lifecyclePage: number;
  phase: "pull_request" | "lifecycle";
};

export type GitHubWorkflowTriggerErrorCode =
  | "binding_unavailable"
  | "binding_invalid"
  | "signature_invalid"
  | "delivery_invalid"
  | "event_unsupported"
  | "payload_invalid"
  | "repository_forbidden"
  | "lifecycle_unavailable"
  | "lifecycle_ambiguous";

export class GitHubWorkflowTriggerError extends Error {
  constructor(
    readonly code: GitHubWorkflowTriggerErrorCode,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GitHubWorkflowTriggerError";
  }
}

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
};

type BindingDatabase = { prepare(sql: string): Statement };

type BindingResolverOptions = {
  db: BindingDatabase;
  hostId: string;
  now: () => string;
  readBindingSecret(bindingId: string): Record<string, string> | Promise<Record<string, string>>;
};

const HOST =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))+$/u;
const REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;
const DELIVERY = /^[A-Za-z0-9._:-]{1,200}$/u;
const SIGNATURE = /^sha256=([0-9a-f]{64})$/u;
const PROVIDER_ID = /^\d{1,30}$/u;
const MAX_PROVIDER_PAGES = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function parseStringArray(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new GitHubWorkflowTriggerError("binding_invalid", 503, `${name} is malformed.`);
  }
  return value;
}

function parseRepositoryIdentity(value: unknown, name: string) {
  if (!isRecord(value) || !exactKeys(value, ["githubHost", "repositoryId", "repositoryFullName"])) {
    throw new GitHubWorkflowTriggerError(
      "binding_invalid",
      503,
      `${name} must contain exactly the configured GitHub repository identity.`,
    );
  }
  const githubHost = value.githubHost;
  const repositoryId = value.repositoryId;
  const repositoryFullName = value.repositoryFullName;
  if (
    typeof githubHost !== "string" ||
    githubHost !== githubHost.toLowerCase() ||
    !HOST.test(githubHost) ||
    typeof repositoryId !== "string" ||
    !/^\d{1,30}$/u.test(repositoryId) ||
    typeof repositoryFullName !== "string" ||
    !REPOSITORY.test(repositoryFullName)
  ) {
    throw new GitHubWorkflowTriggerError(
      "binding_invalid",
      503,
      `${name} contains an invalid GitHub repository identity.`,
    );
  }
  return { githubHost, repositoryId, repositoryFullName };
}

/** Resolve only a configured, active, host-owned binding; never an ambient token. */
export function createStoredGitHubWorkflowTriggerBindingResolver({
  db,
  hostId,
  now,
  readBindingSecret,
}: BindingResolverOptions) {
  return async (integrationId: string): Promise<GitHubWorkflowTriggerIngressBinding> => {
    const rows = db
      .prepare(
        `SELECT i.id AS integration_id, i.definition_id, i.definition_version,
                i.host_id AS instance_host_id,
                i.non_secret_config_json, b.id AS binding_id, b.host_id AS binding_host_id,
                b.authorization_profile_id, b.capabilities_json, b.scopes_json, b.subject_json
         FROM integration_instances i
         JOIN integration_authorization_bindings b ON b.integration_instance_id = i.id
         WHERE i.id = ? AND i.definition_id = 'github' AND i.status = 'configured'
           AND b.state = 'active' AND (b.expires_at IS NULL OR b.expires_at > ?)
         ORDER BY b.updated_at DESC`,
      )
      .all(integrationId, now()) as Array<Record<string, unknown>>;
    let eligible: Array<Record<string, unknown>>;
    try {
      eligible = rows.filter(
        (row) =>
          String(row.instance_host_id) === hostId &&
          String(row.binding_host_id) === hostId &&
          String(row.authorization_profile_id) === GITHUB_TRIGGER_AUTHORIZATION_PROFILE &&
          parseStringArray(
            JSON.parse(String(row.capabilities_json)),
            "GitHub binding capabilities",
          ).includes(GITHUB_TRIGGER_CAPABILITY) &&
          parseStringArray(JSON.parse(String(row.scopes_json)), "GitHub binding scopes").includes(
            GITHUB_TRIGGER_READ_SCOPE,
          ),
      );
    } catch (error) {
      if (error instanceof GitHubWorkflowTriggerError) throw error;
      throw new GitHubWorkflowTriggerError(
        "binding_invalid",
        503,
        "GitHub workflow-trigger binding authorization metadata is malformed.",
      );
    }
    if (eligible.length !== 1) {
      throw new GitHubWorkflowTriggerError(
        "binding_unavailable",
        503,
        "Exactly one active local GitHub workflow-trigger binding is required.",
      );
    }
    const row = eligible[0]!;
    let config: ReturnType<typeof parseRepositoryIdentity>;
    let subject: ReturnType<typeof parseRepositoryIdentity>;
    try {
      config = parseRepositoryIdentity(
        JSON.parse(String(row.non_secret_config_json)),
        "GitHub integration configuration",
      );
      subject = parseRepositoryIdentity(
        JSON.parse(String(row.subject_json)),
        "GitHub authorization subject",
      );
    } catch (error) {
      if (error instanceof GitHubWorkflowTriggerError) throw error;
      throw new GitHubWorkflowTriggerError(
        "binding_invalid",
        503,
        "GitHub workflow-trigger binding metadata is malformed.",
      );
    }
    if (canonicalWorkflowJson(config) !== canonicalWorkflowJson(subject)) {
      throw new GitHubWorkflowTriggerError(
        "binding_invalid",
        503,
        "GitHub binding subject does not match its configured repository.",
      );
    }
    const bindingId = String(row.binding_id);
    let ingressAuthority: WorkflowExternalEventIngressAuthority;
    try {
      ingressAuthority = githubWorkflowTriggerIngressAuthority({
        integrationId: String(row.integration_id),
        definitionId: String(row.definition_id),
        definitionVersion: Number(row.definition_version),
        bindingId,
        hostId,
        authorizationProfileId: String(row.authorization_profile_id),
        capabilities: parseStringArray(
          JSON.parse(String(row.capabilities_json)),
          "GitHub binding capabilities",
        ),
        scopes: parseStringArray(JSON.parse(String(row.scopes_json)), "GitHub binding scopes"),
        repositorySubject: subject,
      });
    } catch (error) {
      if (error instanceof GitHubWorkflowTriggerError) throw error;
      throw new GitHubWorkflowTriggerError(
        "binding_invalid",
        503,
        "GitHub workflow-trigger ingress authority is malformed.",
      );
    }
    let secret: unknown;
    try {
      secret = await readBindingSecret(bindingId);
    } catch {
      throw new GitHubWorkflowTriggerError(
        "binding_unavailable",
        503,
        "The active GitHub workflow-trigger credential is unavailable.",
      );
    }
    if (!isRecord(secret) || !exactKeys(secret, ["token", "webhookSecret"])) {
      throw new GitHubWorkflowTriggerError(
        "binding_invalid",
        503,
        "GitHub workflow-trigger credential fields are invalid.",
      );
    }
    if (
      typeof secret.token !== "string" ||
      secret.token.length < 1 ||
      secret.token.length > 128 * 1024 ||
      typeof secret.webhookSecret !== "string" ||
      secret.webhookSecret.length < 16 ||
      secret.webhookSecret.length > 128 * 1024
    ) {
      throw new GitHubWorkflowTriggerError(
        "binding_invalid",
        503,
        "GitHub workflow-trigger credential fields are invalid.",
      );
    }
    return {
      integrationId,
      bindingId,
      ...config,
      ingressAuthority,
      token: secret.token,
      webhookSecret: secret.webhookSecret,
    };
  };
}

type GitHubWebhookPullRequest = {
  number: number;
  nodeId: string;
  state: "open" | "closed";
  createdAt: string;
  updatedAt: string;
  repositoryId: string;
  repositoryFullName: string;
  headSha?: string;
};

function parseTimestamp(value: unknown, path: string): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new GitHubWorkflowTriggerError("payload_invalid", 400, `${path} is invalid.`);
  }
  return value;
}

function parseWebhookEnvelope(rawBody: Buffer): {
  action: "opened" | "reopened" | "unsupported";
  pullRequest: GitHubWebhookPullRequest;
} {
  let value: unknown;
  try {
    value = JSON.parse(rawBody.toString("utf8"));
  } catch {
    throw new GitHubWorkflowTriggerError("payload_invalid", 400, "GitHub payload is not JSON.");
  }
  if (!isRecord(value) || !isRecord(value.pull_request) || !isRecord(value.repository)) {
    throw new GitHubWorkflowTriggerError(
      "payload_invalid",
      400,
      "GitHub pull-request payload shape is invalid.",
    );
  }
  const pullRequest = value.pull_request;
  const base = pullRequest.base;
  const head = pullRequest.head;
  if (!isRecord(base) || !isRecord(base.repo)) {
    throw new GitHubWorkflowTriggerError(
      "payload_invalid",
      400,
      "GitHub pull-request repository shape is invalid.",
    );
  }
  const repositoryId = String(value.repository.id ?? "");
  const repositoryFullName = value.repository.full_name;
  const baseRepositoryId = String(base.repo.id ?? "");
  const baseRepositoryFullName = base.repo.full_name;
  const number = pullRequest.number;
  const action =
    value.action === "opened" || value.action === "reopened" ? value.action : "unsupported";
  const headSha = isRecord(head) ? head.sha : undefined;
  if (
    typeof number !== "number" ||
    !Number.isInteger(number) ||
    number < 1 ||
    value.number !== number ||
    typeof pullRequest.node_id !== "string" ||
    !pullRequest.node_id ||
    pullRequest.node_id.length > 200 ||
    !["open", "closed"].includes(String(pullRequest.state)) ||
    (action !== "unsupported" && pullRequest.state !== "open") ||
    !/^\d{1,30}$/u.test(repositoryId) ||
    repositoryId !== baseRepositoryId ||
    typeof repositoryFullName !== "string" ||
    repositoryFullName !== baseRepositoryFullName ||
    !REPOSITORY.test(repositoryFullName) ||
    (action !== "unsupported" &&
      (typeof headSha !== "string" || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(headSha)))
  ) {
    throw new GitHubWorkflowTriggerError(
      "payload_invalid",
      400,
      "GitHub pull-request identity or state is invalid.",
    );
  }
  return {
    action,
    pullRequest: {
      number,
      nodeId: pullRequest.node_id,
      state: pullRequest.state as "open" | "closed",
      createdAt: parseTimestamp(pullRequest.created_at, "pull_request.created_at"),
      updatedAt: parseTimestamp(pullRequest.updated_at, "pull_request.updated_at"),
      repositoryId,
      repositoryFullName,
      ...(typeof headSha === "string" ? { headSha } : {}),
    },
  };
}

function verifySignature(rawBody: Buffer, signature: string, secret: string): void {
  const match = SIGNATURE.exec(signature);
  if (!match) {
    throw new GitHubWorkflowTriggerError(
      "signature_invalid",
      401,
      "GitHub webhook signature is missing or malformed.",
    );
  }
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const actual = Buffer.from(match[1]!, "hex");
  if (actual.byteLength !== expected.byteLength || !timingSafeEqual(actual, expected)) {
    throw new GitHubWorkflowTriggerError(
      "signature_invalid",
      401,
      "GitHub webhook signature is invalid.",
    );
  }
}

function assertRepository(
  binding: GitHubWorkflowTriggerBinding,
  repositoryId: string,
  repositoryFullName: string,
): void {
  if (
    binding.repositoryId !== repositoryId ||
    binding.repositoryFullName.toLowerCase() !== repositoryFullName.toLowerCase()
  ) {
    throw new GitHubWorkflowTriggerError(
      "repository_forbidden",
      403,
      "GitHub webhook repository is outside the configured resource binding.",
    );
  }
}

type LifecycleFact = {
  action: "opened" | "reopened";
  githubHost: string;
  repositoryId: string;
  repositoryFullName: string;
  pullRequestId: string;
  pullRequestNumber: number;
  lifecycleEventId: string;
  lifecycleOccurredAt: string;
};

type LifecycleFactV2 = LifecycleFact & { observedHeadSha: string };

function factId(fact: LifecycleFact): string {
  return `github-pr-lifecycle:${stableId(
    canonicalWorkflowJson({
      githubHost: fact.githubHost,
      repositoryId: fact.repositoryId,
      pullRequestNumber: fact.pullRequestNumber,
      action: fact.action,
      lifecycleEventId: fact.lifecycleEventId,
    }),
  )}`;
}

function factIdV2(fact: LifecycleFactV2): string {
  return `github-pr-lifecycle-v2:${stableId(
    canonicalWorkflowJson({ lifecycleFactId: factId(fact), observedHeadSha: fact.observedHeadSha }),
  )}`;
}

function observedHeadSha(pullRequest: GitHubWebhookPullRequest | GitHubPullRequestRecord): string {
  if (
    typeof pullRequest.headSha !== "string" ||
    !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(pullRequest.headSha)
  ) {
    throw new GitHubWorkflowTriggerError(
      "payload_invalid",
      400,
      "GitHub pull request head revision is invalid.",
    );
  }
  return pullRequest.headSha;
}

function pullRequestId(nodeId: string): string {
  return `github-pr:${nodeId}`;
}

function openedFact(
  binding: GitHubWorkflowTriggerBinding,
  pullRequest: GitHubWebhookPullRequest | GitHubPullRequestRecord,
): LifecycleFact {
  const nodeId = "nodeId" in pullRequest ? pullRequest.nodeId : undefined;
  if (!nodeId || nodeId.length > 200) {
    throw new GitHubWorkflowTriggerError(
      "payload_invalid",
      400,
      "GitHub pull request lacks a stable node id.",
    );
  }
  if (!Number.isInteger(pullRequest.number) || pullRequest.number < 1) {
    throw new GitHubWorkflowTriggerError(
      "payload_invalid",
      400,
      "GitHub pull request number is invalid.",
    );
  }
  const createdAt = parseTimestamp(pullRequest.createdAt, "pull_request.created_at");
  return {
    action: "opened",
    githubHost: binding.githubHost,
    repositoryId: binding.repositoryId,
    repositoryFullName: binding.repositoryFullName,
    pullRequestId: pullRequestId(nodeId),
    pullRequestNumber: pullRequest.number,
    lifecycleEventId: `created:${createdAt}`,
    lifecycleOccurredAt: createdAt,
  };
}

function reopenedFact(
  binding: GitHubWorkflowTriggerBinding,
  pullRequest: GitHubWebhookPullRequest | GitHubPullRequestRecord,
  event: GitHubPullRequestLifecycleEvent,
): LifecycleFact {
  const nodeId = "nodeId" in pullRequest ? pullRequest.nodeId : undefined;
  if (!nodeId || nodeId.length > 200) {
    throw new GitHubWorkflowTriggerError(
      "payload_invalid",
      400,
      "GitHub pull request lacks a stable node id.",
    );
  }
  if (!Number.isInteger(pullRequest.number) || pullRequest.number < 1) {
    throw new GitHubWorkflowTriggerError(
      "payload_invalid",
      400,
      "GitHub pull request number is invalid.",
    );
  }
  if (!PROVIDER_ID.test(event.id)) {
    throw new GitHubWorkflowTriggerError(
      "payload_invalid",
      400,
      "GitHub lifecycle event id is invalid.",
    );
  }
  const createdAt = parseTimestamp(event.createdAt, "lifecycle_event.created_at");
  return {
    action: "reopened",
    githubHost: binding.githubHost,
    repositoryId: binding.repositoryId,
    repositoryFullName: binding.repositoryFullName,
    pullRequestId: pullRequestId(nodeId),
    pullRequestNumber: pullRequest.number,
    lifecycleEventId: `event:${event.id}`,
    lifecycleOccurredAt: createdAt,
  };
}

function pollDeliveryId(id: string): string {
  return `github-poll:${stableId(id)}`;
}

function digestRaw(rawBody: Buffer): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(rawBody).digest("hex")}`;
}

function digestFact(fact: LifecycleFact): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(canonicalWorkflowJson(fact)).digest("hex")}`;
}

type AdapterOptions = {
  resolveBinding(
    integrationId: string,
  ): GitHubWorkflowTriggerBinding | Promise<GitHubWorkflowTriggerBinding>;
  clientFor?(binding: GitHubWorkflowTriggerBinding): GitHubPullRequestLifecycleClient;
  recordAudit(event: GitHubWorkflowTriggerAudit): void;
} & (
  | {
      acceptAuthenticatedEvents(events: readonly AuthenticatedWorkflowExternalEvent[]): {
        results: readonly AcceptWorkflowExternalEventResult[];
        matchedWaitIds: readonly string[];
      };
      acceptAuthenticatedEvent?: never;
    }
  | {
      /** Transitional compile-time compatibility; versioned ingress refuses this non-atomic path. */
      acceptAuthenticatedEvent(
        event: AuthenticatedWorkflowExternalEvent,
      ): AcceptWorkflowExternalEventResult;
      acceptAuthenticatedEvents?: never;
    }
);

/** Create a read client whose only token source is the resolved active binding. */
export function createBoundGitHubWorkflowTriggerClient(
  binding: GitHubWorkflowTriggerBinding,
): GitHubPullRequestLifecycleClient {
  return createOctokitPullRequestClient((githubHost) => {
    if (githubHost !== binding.githubHost) {
      throw new GitHubWorkflowTriggerError(
        "repository_forbidden",
        403,
        "GitHub client host is outside the configured resource binding.",
      );
    }
    return binding.token;
  });
}

export function createGitHubWorkflowTriggerAdapter({
  resolveBinding,
  clientFor = createBoundGitHubWorkflowTriggerClient,
  acceptAuthenticatedEvents,
  recordAudit,
}: AdapterOptions) {
  const accept = (
    binding: GitHubWorkflowTriggerBinding,
    fact: LifecycleFact,
    headSha: string,
    delivery: { id: string; transport: "webhook" | "poll"; payloadDigest: `sha256:${string}` },
  ) => {
    if (!acceptAuthenticatedEvents) {
      throw new GitHubWorkflowTriggerError(
        "binding_unavailable",
        503,
        "Atomic versioned workflow-trigger acceptance is unavailable.",
      );
    }
    if (!binding.ingressAuthority) {
      throw new GitHubWorkflowTriggerError(
        "binding_invalid",
        503,
        "GitHub workflow-trigger ingress authority is unavailable.",
      );
    }
    const factV2: LifecycleFactV2 = { ...fact, observedHeadSha: headSha };
    const events: readonly AuthenticatedWorkflowExternalEvent[] = [
      {
        contract: {
          capabilityId: GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT.capabilityId,
          version: GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT.version,
        },
        integrationId: binding.integrationId,
        factId: factId(fact),
        deliveryId: delivery.id,
        transport: delivery.transport,
        payloadDigest: delivery.payloadDigest,
        fields: fact,
        observedAt: fact.lifecycleOccurredAt,
        actor: { kind: "system", id: `github-${delivery.transport}:${binding.integrationId}` },
        ingressAuthority: binding.ingressAuthority,
      },
      {
        contract: {
          capabilityId: GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT_V2.capabilityId,
          version: GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT_V2.version,
        },
        integrationId: binding.integrationId,
        factId: factIdV2(factV2),
        deliveryId:
          delivery.transport === "poll"
            ? pollDeliveryId(factIdV2(factV2))
            : `github-webhook-v2:${stableId(
                canonicalWorkflowJson({
                  deliveryId: delivery.id,
                  contract: {
                    capabilityId: GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT_V2.capabilityId,
                    version: GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT_V2.version,
                  },
                }),
              )}`,
        transport: delivery.transport,
        payloadDigest: delivery.transport === "poll" ? digestFact(factV2) : delivery.payloadDigest,
        fields: factV2,
        observedAt: fact.lifecycleOccurredAt,
        actor: { kind: "system", id: `github-${delivery.transport}:${binding.integrationId}` },
        ingressAuthority: binding.ingressAuthority,
      },
    ];
    const { results } = acceptAuthenticatedEvents(events);
    if (results.length !== events.length) {
      throw new Error("Versioned workflow-trigger acceptance returned an incomplete result batch.");
    }
    return results[0]!;
  };

  const lifecycleEvents = async (
    client: GitHubPullRequestLifecycleClient,
    binding: GitHubWorkflowTriggerBinding,
    number: number,
  ) => {
    const events: GitHubPullRequestLifecycleEvent[] = [];
    let page = 1;
    for (let request = 0; request < MAX_PROVIDER_PAGES; request += 1) {
      let result: GitHubPage<GitHubPullRequestLifecycleEvent>;
      try {
        result = await client.listPullRequestLifecycleEventsPage({
          githubHost: binding.githubHost,
          repositoryFullName: binding.repositoryFullName,
          number,
          page,
        });
      } catch {
        throw new GitHubWorkflowTriggerError(
          "lifecycle_unavailable",
          503,
          "GitHub lifecycle history is temporarily unavailable.",
        );
      }
      events.push(...result.items);
      if (!result.nextPage) return events;
      if (!Number.isInteger(result.nextPage) || result.nextPage <= page) {
        throw new GitHubWorkflowTriggerError(
          "lifecycle_unavailable",
          503,
          "GitHub lifecycle pagination cursor is invalid.",
        );
      }
      page = result.nextPage;
    }
    throw new GitHubWorkflowTriggerError(
      "lifecycle_unavailable",
      503,
      "GitHub lifecycle history exceeds the bounded webhook lookup.",
    );
  };

  return {
    async receiveWebhook(input: {
      integrationId: string;
      eventName: string;
      deliveryId: string;
      signature: string;
      rawBody: Buffer;
    }): Promise<{ accepted: boolean; result?: AcceptWorkflowExternalEventResult }> {
      if (!DELIVERY.test(input.deliveryId)) {
        throw new GitHubWorkflowTriggerError(
          "delivery_invalid",
          400,
          "GitHub delivery id is invalid.",
        );
      }
      const binding = await resolveBinding(input.integrationId);
      verifySignature(input.rawBody, input.signature, binding.webhookSecret);
      if (input.eventName !== "pull_request") {
        throw new GitHubWorkflowTriggerError(
          "event_unsupported",
          400,
          "Only GitHub pull_request webhooks are supported.",
        );
      }
      const envelope = parseWebhookEnvelope(input.rawBody);
      assertRepository(
        binding,
        envelope.pullRequest.repositoryId,
        envelope.pullRequest.repositoryFullName,
      );
      if (envelope.action === "unsupported") return { accepted: false };
      let fact: LifecycleFact;
      if (envelope.action === "opened") {
        fact = openedFact(binding, envelope.pullRequest);
      } else {
        const events = await lifecycleEvents(
          clientFor(binding),
          binding,
          envelope.pullRequest.number,
        );
        const matches = events.filter(
          (event) => Date.parse(event.createdAt) === Date.parse(envelope.pullRequest.updatedAt),
        );
        if (matches.length === 0) {
          throw new GitHubWorkflowTriggerError(
            "lifecycle_unavailable",
            503,
            "The matching GitHub reopened lifecycle event is unavailable; polling must repair it.",
          );
        }
        if (matches.length !== 1) {
          throw new GitHubWorkflowTriggerError(
            "lifecycle_ambiguous",
            409,
            "Multiple GitHub reopened lifecycle events share the webhook timestamp.",
          );
        }
        fact = reopenedFact(binding, envelope.pullRequest, matches[0]!);
      }
      return {
        accepted: true,
        result: accept(binding, fact, observedHeadSha(envelope.pullRequest), {
          id: input.deliveryId,
          transport: "webhook",
          payloadDigest: digestRaw(input.rawBody),
        }),
      };
    },

    async reconcile(input: {
      integrationId: string;
      cursor?: GitHubWorkflowTriggerReconcileCursor;
      maxProviderPages?: number;
    }): Promise<{
      accepted: number;
      ignoredCurrentState: number;
      complete: boolean;
      nextCursor?: GitHubWorkflowTriggerReconcileCursor;
    }> {
      const binding = await resolveBinding(input.integrationId);
      const client = clientFor(binding);
      if (
        input.maxProviderPages !== undefined &&
        (!Number.isInteger(input.maxProviderPages) || input.maxProviderPages < 2)
      ) {
        throw new GitHubWorkflowTriggerError(
          "payload_invalid",
          400,
          "GitHub reconciliation page budget must be an integer of at least two.",
        );
      }
      const maxPages = Math.min(input.maxProviderPages ?? 25, MAX_PROVIDER_PAGES);
      let remaining = maxPages;
      let accepted = 0;
      let ignoredCurrentState = 0;
      let pullRequestPage = input.cursor?.pullRequestPage ?? 1;
      let pullRequestIndex = input.cursor?.pullRequestIndex ?? 0;
      let initialLifecyclePage = input.cursor?.lifecyclePage ?? 1;
      let initialPhase = input.cursor?.phase ?? "pull_request";

      if (
        !Number.isInteger(pullRequestPage) ||
        pullRequestPage < 1 ||
        !Number.isInteger(pullRequestIndex) ||
        pullRequestIndex < 0 ||
        !Number.isInteger(initialLifecyclePage) ||
        initialLifecyclePage < 1 ||
        !["pull_request", "lifecycle"].includes(initialPhase)
      ) {
        throw new GitHubWorkflowTriggerError(
          "payload_invalid",
          400,
          "GitHub reconciliation cursor is invalid.",
        );
      }

      const incomplete = (nextCursor: GitHubWorkflowTriggerReconcileCursor) => {
        recordAudit({
          outcome: "backfill_incomplete",
          integrationId: binding.integrationId,
          repositoryId: binding.repositoryId,
          cursor: nextCursor,
        });
        return { accepted, ignoredCurrentState, complete: false as const, nextCursor };
      };

      while (remaining > 0) {
        const pullRequests = await client.listPullRequestsPage({
          githubHost: binding.githubHost,
          repositoryFullName: binding.repositoryFullName,
          page: pullRequestPage,
        });
        remaining -= 1;
        for (let index = pullRequestIndex; index < pullRequests.items.length; index += 1) {
          const pullRequest = pullRequests.items[index]!;
          assertRepository(binding, pullRequest.repositoryId, pullRequest.repositoryFullName);
          if (pullRequest.state === "closed" || pullRequest.state === "merged") {
            ignoredCurrentState += 1;
            recordAudit({
              outcome: "ignored_current_state",
              integrationId: binding.integrationId,
              repositoryId: binding.repositoryId,
              pullRequestId: pullRequest.id,
              currentState: pullRequest.state,
            });
            initialLifecyclePage = 1;
            initialPhase = "pull_request";
            continue;
          }
          if (initialPhase === "pull_request") {
            const fact = openedFact(binding, pullRequest);
            accept(binding, fact, observedHeadSha(pullRequest), {
              id: pollDeliveryId(factId(fact)),
              transport: "poll",
              payloadDigest: digestFact(fact),
            });
            accepted += 1;
            initialPhase = "lifecycle";
          }
          if (remaining === 0) {
            return incomplete({
              pullRequestPage,
              pullRequestIndex: index,
              lifecyclePage: initialLifecyclePage,
              phase: "lifecycle",
            });
          }
          let lifecyclePage = initialLifecyclePage;
          while (remaining > 0) {
            const events = await client.listPullRequestLifecycleEventsPage({
              githubHost: binding.githubHost,
              repositoryFullName: binding.repositoryFullName,
              number: pullRequest.number,
              page: lifecyclePage,
            });
            remaining -= 1;
            for (const event of events.items) {
              const fact = reopenedFact(binding, pullRequest, event);
              accept(binding, fact, observedHeadSha(pullRequest), {
                id: pollDeliveryId(factId(fact)),
                transport: "poll",
                payloadDigest: digestFact(fact),
              });
              accepted += 1;
            }
            if (!events.nextPage) {
              initialLifecyclePage = 1;
              initialPhase = "pull_request";
              break;
            }
            if (!Number.isInteger(events.nextPage) || events.nextPage <= lifecyclePage) {
              throw new GitHubWorkflowTriggerError(
                "lifecycle_unavailable",
                503,
                "GitHub lifecycle pagination cursor is invalid.",
              );
            }
            lifecyclePage = events.nextPage;
            if (remaining === 0) {
              return incomplete({
                pullRequestPage,
                pullRequestIndex: index,
                lifecyclePage,
                phase: "lifecycle",
              });
            }
          }
          if (remaining === 0 && index + 1 < pullRequests.items.length) {
            return incomplete({
              pullRequestPage,
              pullRequestIndex: index + 1,
              lifecyclePage: 1,
              phase: "pull_request",
            });
          }
        }
        if (!pullRequests.nextPage) {
          return { accepted, ignoredCurrentState, complete: true };
        }
        if (!Number.isInteger(pullRequests.nextPage) || pullRequests.nextPage <= pullRequestPage) {
          throw new GitHubWorkflowTriggerError(
            "lifecycle_unavailable",
            503,
            "GitHub pull-request pagination cursor is invalid.",
          );
        }
        pullRequestPage = pullRequests.nextPage;
        pullRequestIndex = 0;
        initialLifecyclePage = 1;
        initialPhase = "pull_request";
        if (remaining === 0) {
          return incomplete({
            pullRequestPage,
            pullRequestIndex: 0,
            lifecyclePage: 1,
            phase: "pull_request",
          });
        }
      }
      return { accepted, ignoredCurrentState, complete: true };
    },
  };
}

export type GitHubWorkflowTriggerAdapter = ReturnType<typeof createGitHubWorkflowTriggerAdapter>;
