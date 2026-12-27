import type {
  WorkflowExternalEventTriggerDefinition,
  WorkflowTriggerRuntimeContextPolicy,
} from "./workflow-authoring";
import type {
  WorkflowExternalEventIngressAuthority,
  WorkflowExternalEventContract,
  WorkflowTriggerDelivery,
  WorkflowTriggerDispatch,
  WorkflowTriggerReceipt,
} from "./workflow-triggers";

/** Curated independently from GitHub PR reconciliation and external waits. */
export const GITHUB_ISSUE_OPENED_EVENT_CONTRACT = {
  capabilityId: "github.issue.opened",
  version: 1,
  fields: [
    { id: "action", schema: { type: "string", enum: ["opened"] } },
    { id: "repositoryId", schema: { type: "string" } },
    { id: "issueId", schema: { type: "string" } },
    { id: "issueNumber", schema: { type: "integer" } },
  ],
  subjectKeyField: "issueId",
  repositorySubject: { repositoryIdField: "repositoryId" },
} as const satisfies WorkflowExternalEventContract;

export const WORKFLOW_EXTERNAL_TRIGGER_CONTRACT_CATALOG = [
  GITHUB_ISSUE_OPENED_EVENT_CONTRACT,
] as const;

/** Herald v7 physical queue identity. Every component is authority, not a locator hint. */
export type HeraldQueueIdentity = {
  serviceInstanceId: string;
  customerId: string;
  endpointName: string;
  incarnation: string;
};

export type WorkflowHeraldSourceStatus = "active" | "disabled";

/** Host-local Herald consumer configuration; secret material is resolved by ref only. */
export type HeraldAssertionKeyPin = {
  kid: string;
  keyVersion: number;
  publicKey: string;
  /** Retained historical keys may be pinned to the ring in which they were issued. */
  ringRevision?: number;
};

export type HeraldConsumerSourceConfig = {
  dataUrl: string;
  credentialRef: string;
  pinnedServiceInstanceId: string;
  pinnedAudience: string;
  pinnedRingRevision: number;
  pinnedAssertionKeys: readonly HeraldAssertionKeyPin[];
};

export type WorkflowHeraldSource = {
  id: string;
  integrationId: string;
  integrationDefinitionId: string;
  integrationDefinitionVersion: number;
  queue: HeraldQueueIdentity;
  audience: string;
  repositoryId: string;
  ownerHostId: string;
  ownerEpoch: number;
  sourceRevision: number;
  authorizationBindingId: string;
  authorizationBindingRevision: number;
  authorizationBindingDigest: `sha256:${string}`;
  authorizationStatus: "active" | "revoked" | "missing";
  status: WorkflowHeraldSourceStatus;
  consumer?: HeraldConsumerSourceConfig;
};

export type WorkflowHeraldRouteBinding = {
  id: string;
  sourceId: string;
  bindingRevision: number;
  workflowId: string;
  workflowVersion: number;
  workflowDigest: string;
  triggerId: string;
  trigger: WorkflowExternalEventTriggerDefinition;
  /** Immutable event contract selected by the bound workflow trigger. */
  contract: { capabilityId: string; version: number };
  integrationId: string;
  inputMapping: ReadonlyArray<{ fieldId: string; inputId: string }>;
  runtimeProfile: { id: string; version: number };
  runtimeContext: WorkflowTriggerRuntimeContextPolicy;
  ingressAuthority: WorkflowExternalEventIngressAuthority;
  status: "active" | "disabled" | "superseded";
};

/** Identity fields from a successfully verified Herald ingress assertion v1. */
export type HeraldV7AssertionIdentity = {
  object: "herald_ingress_assertion";
  version: "v1";
  algorithm: "Ed25519";
  assertionId: string;
  kid: string;
  keyVersion: number;
  signingRingRevision: number;
  audience: string;
  issuedAt: number;
  raw: Uint8Array;
  digest: `sha256:${string}`;
};

/** Signed provenance from Herald commit 111248e, with unsigned headers kept as metadata only. */
export type HeraldGitHubIssueOpenedProvenance = {
  object: "github_ingress_provenance";
  version: "v2";
  q: HeraldQueueIdentity;
  messageId: string;
  provider: "github";
  profile: "github-hmac-sha256-v1";
  verifierVersion: "herald-github-verifier-v1";
  eventContract: "github.issue.opened.v1";
  policyRevision: string;
  registryRevision: string;
  securityRevision: string;
  matchedProviderKeyId: string;
  matchedProviderKeyVersion: string;
  validResult: "accepted";
  repositoryId: string;
  issueId: string;
  issueNumber: string;
  action: "opened";
  semanticId: string;
  rawReplayId: string;
  bodySha256: string;
  bodyLength: string;
  requiredHeaders: Readonly<Record<string, string>>;
  requiredHeadersJcsSha256: string;
  receivedAt: string;
  verifiedAt: string;
  issuedAt: string;
  queueExpiresAt: string;
  cryptographicFreshness: false;
  freshnessPolicy: {
    mode: "provider-delivery-not-fresh";
    maxAgeSeconds: "0";
  };
  authenticatedProviderDeliveryId: string | null;
  unsignedMetadata: Readonly<Record<string, unknown>>;
};

export type HeraldGitHubIssueOpenedFields = {
  action: "opened";
  repositoryId: string;
  issueId: string;
  issueNumber: number;
};

/** Lease material is deliberately outside the immutable authenticated event. */
export type HeraldLeaseMetadata = {
  receiptHandle: string;
  leaseExpiresAtMs: number;
  deliverCount: number;
};

export type AdmitVerifiedHeraldGitHubIssueOpenedInput = {
  heraldSchemaVersion: 7;
  sourceId: string;
  ownerHostId: string;
  ownerEpoch: number;
  sourceRevision: number;
  pollerLeaseOwner: string;
  pollerLeaseGeneration: number;
  routeBindingId: string;
  routeBindingRevision: number;
  authorizationBindingId: string;
  authorizationBindingRevision: number;
  authorizationBindingDigest: `sha256:${string}`;
  ingressAuthority: WorkflowExternalEventIngressAuthority;
  queue: HeraldQueueIdentity;
  /** Wire form (`msg_...`); the signed provenance carries the unprefixed id. */
  messageId: string;
  rawBody: Uint8Array;
  rawBodyDigest: `sha256:${string}`;
  assertion: HeraldV7AssertionIdentity;
  provenance: HeraldGitHubIssueOpenedProvenance;
  fields: HeraldGitHubIssueOpenedFields;
  observedAt: string;
};

export type WorkflowHeraldInboxDecision =
  | "dispatched"
  | "ignored_source_disabled"
  | "duplicate_fact"
  | "quarantined_authorization"
  | "quarantined_target_unavailable"
  | "quarantined_fact_collision";

export type WorkflowHeraldAdmissionOutcome =
  | WorkflowHeraldInboxDecision
  | "duplicate_delivery"
  | "quarantined_delivery_collision";

export type WorkflowHeraldInboxRecord = {
  id: string;
  sourceId: string;
  queue: HeraldQueueIdentity;
  messageId: string;
  rawBodyDigest: `sha256:${string}`;
  assertionDigest: `sha256:${string}`;
  assertionId: string;
  assertionKid: string;
  assertionVersion: "v1";
  assertionAudience: string;
  semanticFactId: string;
  normalizedFieldsDigest: `sha256:${string}`;
  terminalDecision: WorkflowHeraldInboxDecision;
  receiptId?: string;
  dispatchIds: readonly string[];
  admittedAt: string;
};

export type AdmitVerifiedHeraldGitHubIssueOpenedResult = {
  outcome: WorkflowHeraldAdmissionOutcome;
  inbox: WorkflowHeraldInboxRecord;
  receipt?: WorkflowTriggerReceipt;
  delivery?: WorkflowTriggerDelivery;
  dispatches: readonly WorkflowTriggerDispatch[];
  duplicateDelivery: boolean;
  duplicateFact: boolean;
};
