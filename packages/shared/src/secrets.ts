export type SecretProviderKind = "local-dotenv" | "infisical";
export type SecretSourceClassification = "managed" | "observed" | "excluded";
export type SecretSourceRisk =
  | "ok"
  | "not_ignored"
  | "tracked_secret"
  | "committed_secret"
  | "unsupported"
  | "excluded";

export type SecretSourceRecord = {
  id: string;
  projectId: string;
  hostId: string;
  contextId: string;
  provider: SecretProviderKind;
  environment: string;
  name: string;
  path: string;
  relativePath: string;
  scannedAt: string;
  modifiedAt?: string;
  keyCount: number;
  gitIgnored?: boolean;
  gitTracked?: boolean;
  gitCommitted?: boolean;
  classification: SecretSourceClassification;
  risk: SecretSourceRisk;
  reason?: string;
};

export type SecretKeyRecord = {
  id: string;
  sourceId: string;
  projectId: string;
  hostId: string;
  contextId: string;
  environment: string;
  key: string;
  valueHash: string;
  empty: boolean;
  updatedAt: string;
};

export type SecretsSnapshotResponse = {
  sources: SecretSourceRecord[];
  keys: SecretKeyRecord[];
};

export type IgnoreSecretSourceResponse = {
  source: SecretSourceRecord;
  secrets: SecretsSnapshotResponse;
};
