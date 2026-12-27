export type CredentialBackendProfileState = "awaiting_user" | "active" | "invalid" | "revoked";

export type CredentialBackendProfileRecord = {
  id: string;
  kind: "infisical";
  hostId: string;
  state: CredentialBackendProfileState;
  apiUrl: string;
  projectId: string;
  environment: string;
  secretPath: string;
  bootstrap: "device_secret";
  createdAt: string;
  updatedAt: string;
  verifiedAt?: string;
  revokedAt?: string;
  failureReason?: string;
};

export type CredentialBackendSetupRequestRecord = {
  id: string;
  profileId: string;
  hostId: string;
  state: "awaiting_user" | "fulfilled" | "cancelled" | "expired";
  requestSurface: "control_form" | "agent_mcp" | "human_cli" | "remote_daemon";
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  fulfilledAt?: string;
  cancelledAt?: string;
};

export type ProposeCredentialBackendProfileRequest = {
  profileId: string;
  kind: "infisical";
  hostId: string;
  apiUrl: string;
  projectId: string;
  environment: string;
  secretPath: string;
  requestSurface: CredentialBackendSetupRequestRecord["requestSurface"];
};

export type CredentialBackendSetupReview = {
  profile: CredentialBackendProfileRecord;
  request: CredentialBackendSetupRequestRecord;
  fields: Array<{
    id: "clientId" | "clientSecret";
    label: string;
    secret: boolean;
  }>;
};

export type FulfillCredentialBackendSetupRequest = {
  fields: {
    clientId: string;
    clientSecret: string;
  };
  challengeId: string;
  presenceResponse: unknown;
  actionDigest: string;
  payloadDigest: string;
  payloadSalt: string;
};

export type RevokeCredentialBackendRequest = {
  challengeId: string;
  presenceResponse: unknown;
  actionDigest: string;
  payloadDigest: string;
  payloadSalt: string;
};
