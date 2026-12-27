export const GENERIC_WEBHOOK_TRIGGER_V3_PROTOCOL = "herald-http@3" as const;

export const GENERIC_WEBHOOK_SCALAR_TYPES = [
  "string",
  "boolean",
  "uint64",
  "int64",
  "decimal",
  "timestamp",
  "bytes_base64url",
] as const;

export type GenericWebhookScalarType = (typeof GENERIC_WEBHOOK_SCALAR_TYPES)[number];
export type GenericWebhookWorkflowDigest = `fnv1a64:${string}`;
export type GenericWebhookIntegrity =
  | "authenticated_body"
  | "verifier_derived"
  | "transport_observed"
  | "untrusted_header"
  | "unsigned";
export type GenericWebhookAuthority = "authenticated" | "observed" | "untrusted";

export type GenericWebhookSelector = {
  id: string;
  source: "body_pointer" | "header" | "verifier";
  pointer?: string;
  header?: string;
  verifier_field?: "signature_valid" | "scheme" | "key_id" | "key_version" | "provider_timestamp";
  type: GenericWebhookScalarType;
  required?: boolean;
  integrity: GenericWebhookIntegrity;
  authority: GenericWebhookAuthority;
};

export type GenericWebhookPolicy = {
  object: "herald_ingress_policy";
  version: 1;
  policy_id: string;
  revision: number;
  mode: "production" | "capture" | "manual_test";
  scheme: string;
  verifier_version: number;
  secret_ref: string;
  secret_encoding: "raw" | "utf8" | "base64";
  max_body_bytes: number;
  limits?: {
    max_header_bytes?: number;
    max_header_count?: number;
    max_claims?: number;
    max_checks?: number;
    max_pointer_depth?: number;
    max_body_depth?: number;
    max_body_nodes?: number;
    max_signature_candidates?: number;
    max_selector_output_bytes?: number;
    max_evaluation_work?: number;
  };
  required_headers: ReadonlyArray<{
    name: string;
    multiplicity: "exactly_one" | "at_least_one";
    role: "signature" | "metadata";
  }>;
  selectors: readonly GenericWebhookSelector[];
  checks: readonly GenericWebhookPolicyCheck[];
};

export type GenericWebhookPolicyCheck = {
  id: string;
  selector: string;
  operator: "equals" | "in" | "present";
  value?: unknown;
  values?: readonly unknown[];
};

export type GenericWebhookManifestSelector = {
  claim_id: string;
  input_id: string;
  type: GenericWebhookScalarType;
};

export type GenericWebhookManifestCheck = {
  claim_id: string;
  operator: "equals" | "in" | "present";
  value?: unknown;
  values?: readonly unknown[];
};

export type GenericWebhookManifest = {
  object: "canvas_trigger_manifest";
  format_version: 1;
  content_manifest_version: number;
  trigger_id: string;
  event_key: string;
  transport: { kind: "herald_http_v3"; endpoint_id: string; policy_digest: `sha256:${string}` };
  source: { source_id: string; source_revision: number };
  selectors: readonly GenericWebhookManifestSelector[];
  checks: readonly GenericWebhookManifestCheck[];
  extract: readonly GenericWebhookManifestSelector[];
  output_contract: GenericWebhookOutputContract;
  semantic_identity: GenericWebhookSemanticIdentity;
  provider_recipe: { id: string; version: number };
  authorization_scope_id: `scope_${string}`;
};

export type GenericWebhookOutputContract = {
  object?: "canvas_output_contract";
  id: string;
  version: number;
  digest: `sha256:${string}`;
  fields: readonly { id: string; type: GenericWebhookScalarType }[];
};

export type GenericWebhookSemanticConstraint = {
  pointer: string;
  operator: "equals" | "present" | "absent" | "positive_integer";
  value?: unknown;
};

export type GenericWebhookSemanticIdentity = {
  namespace: string;
  version: number;
  parts: readonly string[];
  constraints: { all: readonly GenericWebhookSemanticConstraint[] };
};

export type GenericWebhookRelease = {
  object: "canvas_trigger_release";
  format_version: 1;
  release_id: string;
  trigger_id: string;
  manifest_digest: `sha256:${string}`;
  output_contract_digest: `sha256:${string}`;
  semantic_definition_digest: `sha256:${string}`;
  source_id: string;
  source_revision: number;
  workflow_id: string;
  workflow_version: number;
  workflow_digest: GenericWebhookWorkflowDigest;
  binding_id: string;
  binding_revision: number;
  authorization_scope_id: `scope_${string}`;
  author: string;
  created_at: string;
  release_digest: `sha256:${string}`;
};

export type GenericWebhookBinding = {
  object: "canvas_workflow_binding";
  format_version: 1;
  binding_id: string;
  workflow_id: string;
  workflow_version: number;
  workflow_digest: GenericWebhookWorkflowDigest;
  trigger_id: string;
  release_id: string;
  release_digest: `sha256:${string}`;
  source_id: string;
  source_revision: number;
  binding_revision: number;
  authorization_scope_id: `scope_${string}`;
  state: "draft" | "active" | "retired";
  created_at: string;
  input_map: readonly { input_id: string; claim_id: string; type: GenericWebhookScalarType }[];
};

export type GenericWebhookConsumerContext = {
  source_id: string;
  source_revision: number;
  release_id: string;
  release_digest: `sha256:${string}`;
  workflow_id: string;
  workflow_version: number;
  workflow_digest: GenericWebhookWorkflowDigest;
  trigger_id: string;
  binding_id: string;
  binding_revision: number;
  output_contract_digest: `sha256:${string}`;
  semantic_definition_digest: `sha256:${string}`;
  authorization_scope_id: `scope_${string}`;
  admission_fence: number;
};

export type GenericWebhookClaim = {
  id: string;
  type: GenericWebhookScalarType;
  value: unknown;
  integrity: GenericWebhookIntegrity;
  authority: GenericWebhookAuthority;
};

export type GenericWebhookEvaluationResult = {
  matched: boolean;
  claims: readonly GenericWebhookClaim[];
  inputs: Readonly<Record<string, unknown>>;
  output: Readonly<Record<string, unknown>>;
  semantic_definition_digest: `sha256:${string}`;
  semantic_fact_id?: `fact_${string}`;
  dispatch_id?: `dsp_${string}`;
  failures: readonly string[];
  work: number;
};

export type GenericWebhookReleaseLifecycle = {
  object: "canvas_release_lifecycle";
  format_version: 1;
  release_id: string;
  release_digest: `sha256:${string}`;
  state: "published" | "retired" | "quarantined";
  admission_fence: number;
  authorization_revision: number;
  retirement_cutoff: number;
  published_at?: string | null;
  retired_at?: string | null;
  revoke_at?: string | null;
  invalidate_prior: boolean;
  authority: {
    id: `lca_${string}`;
    revision: number;
    key_id: `lak_${string}`;
    scheme: "hmac-sha256";
    signature: string;
  };
  reason?: string | null;
};

export type GenericWebhookAdmissionMessage = {
  object: "herald_message";
  version: 3;
  q: GenericWebhookQueueIdentity;
  message_id: `msg_${string}`;
  transport_id: `trn_${string}`;
  fingerprint: `fp_${string}`;
  received_at: number;
  received_at_ns: string;
  body: Uint8Array;
  body_sha256: `sha256:${string}`;
  body_length: number;
  headers: Readonly<Record<string, readonly string[]>>;
  headers_sha256: `sha256:${string}`;
  release_digest: `sha256:${string}`;
  consumer_context: GenericWebhookConsumerContext;
  claims: readonly GenericWebhookClaim[];
  claims_digest: `sha256:${string}`;
  assertion: GenericWebhookAssertion;
  lease: GenericWebhookLease;
  retention_expires_at: number;
  policy_digest: `sha256:${string}`;
};

export type GenericWebhookQueueIdentity = {
  service_instance_id: string;
  customer_id: string;
  endpoint_id: string;
  incarnation: string;
};

export type GenericWebhookLease = {
  lease_id: string;
  lease_epoch: string;
  leased_until: number;
};

export type GenericWebhookAssertion = {
  object: "herald_ingress_assertion";
  version: 2;
  alg: "Ed25519";
  kid: string;
  payload: Record<string, unknown>;
  signature: string;
};

export type GenericWebhookLifecycleDecision =
  | "admit"
  | "enqueue"
  | "consume_admitted_backlog"
  | "settle"
  | "verify_only_historical"
  | "reject_unauthenticated_authority"
  | "reject_retention"
  | "reject_settlement"
  | "reject_phase"
  | "reject_state"
  | "reject_quarantined"
  | "reject_authorization_revision"
  | "reject_historical"
  | "reject_revoked_key"
  | "reject_retired_at_cutoff"
  | "reject_release_mismatch";
