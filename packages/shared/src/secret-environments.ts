/** Portable metadata only. Host authentication never belongs in these records. */
export type SecretReference = {
  connection: string;
  projectId: string;
  environment: string;
  path: string;
  key: string;
};

export type SecretScope = Omit<SecretReference, "key">;

/** Host-local discovery metadata. A catalog never includes credential values. */
export type SecretCatalog = {
  scopes: SecretScope[];
  references: SecretReference[];
};

export type EnvironmentTarget = {
  /** Repository-relative generated dotenv output; absent for process-only targets. */
  file?: string;
  defaults?: Record<string, string>;
  secrets: Record<string, SecretReference>;
  /** Explicit, ignored file containing local-only values, never the generated output. */
  localOverrides?: string;
  /** Destination variable -> key in the provisioner's .env.preview. */
  preview?: Record<string, string>;
  /** Explicit tooling variables to preserve when launching a production command. */
  inherit?: string[];
};

export type ProjectEnvironment = {
  purpose: "development" | "preview" | "staging" | "production";
  targets: Record<string, EnvironmentTarget>;
};

export type ProjectEnvironments = {
  version: 1;
  environments: Record<string, ProjectEnvironment>;
};

export type SecretResolutionMetadata = {
  source: SecretScope;
  delivery: "cache-eligible" | "fresh";
  resolvedAt: string;
};

export type ResolvedEnvironment = {
  values: Record<string, string>;
  provenance: Record<string, "default" | "infisical" | "local" | "preview">;
  sources: SecretResolutionMetadata[];
};

export type InfisicalConnectionStatus = {
  connection: string;
  configured: boolean;
  siteUrl?: string;
  identityId?: string;
  proxy: "stopped" | "running";
  authentication: "setup-required" | "not-authenticated" | "authenticated" | "expired";
  secretRefreshIntervalSeconds: number;
  tokenCheckIntervalSeconds: number;
  tokenExpiresAt?: string;
  lastFreshReadAt?: string;
  lastError?: string;
};

export type SecretProjectRole = "viewer" | "member";
export type SecretMachineIdentity = {
  identityId: string;
  name: string;
};
export type SecretIdentityAccess = SecretMachineIdentity & {
  projects: Array<{ projectId: string; name: string; roles: string[] }>;
};
export type SecretAccessOperation =
  | { kind: "enroll"; connection: string; hostId: string; reuseIdentityId?: string }
  | {
      kind: "grant";
      connection: string;
      hostId: string;
      projectId: string;
      role: SecretProjectRole;
      references: SecretReference[];
    }
  | { kind: "revoke"; connection: string; hostId: string; projectId: string };

/** Redacted, short-lived proposal. Never contains a bootstrap credential. */
export type SecretAccessReview = {
  id: string;
  operation: SecretAccessOperation;
  hostName: string;
  identityId?: string;
  /** Present when reusing an identity; these existing grants are inherited. */
  inheritedAccess?: SecretIdentityAccess;
  /** Known hosts sharing this identity. Other Infisical clients may exist too. */
  affectedHosts?: Array<{ hostId: string; name: string }>;
  expiresAt: string;
  authorizationBoundary: "project";
};
export type ApproveSecretAccessRequest = {
  challengeId: string;
  presenceResponse: unknown;
  actionDigest: string;
  payloadDigest: string;
  payloadSalt: string;
};
export type SecretAccessResult = {
  hostId: string;
  connection: string;
  identityId: string;
  operation: SecretAccessOperation["kind"];
  authorizationBoundary: "project";
  propagation: "not-applicable" | "pending-provider-enforcement";
  referencesDelivered: boolean;
  warning?: string;
};
export type SecretAccessSnapshot = {
  operatorConfigured: boolean;
  projects: Array<{ id: string; name: string; purpose: "platform" | "development" | "production" }>;
  hosts: Array<{
    hostId: string;
    name: string;
    identityId?: string;
    status?: InfisicalConnectionStatus;
    error?: string;
  }>;
  authorizationBoundary: "project";
};
/** Explicit administrative metadata read, not a secret freshness assertion. */
export type SecretProjectAccessSnapshot = {
  projectId: string;
  checkedAt: string;
  authorizationBoundary: "project";
  hosts: Array<{ hostId: string; identityId?: string; roles: string[] }>;
};

// Keep payload ordering identical in browser and daemon. No secret values enter
// this human-control payload; WebAuthn binds its digest to the reviewed action.
export function secretAccessApprovalPayload(review: SecretAccessReview) {
  return JSON.stringify({
    id: review.id,
    operation: review.operation,
    identityId: review.identityId,
    inheritedAccess: review.inheritedAccess,
    affectedHosts: review.affectedHosts,
    expiresAt: review.expiresAt,
  });
}
