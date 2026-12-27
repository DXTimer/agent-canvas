import type { ContextWorkPrivilegedAction } from "./context-enabled-work";

export type HumanControlCredentialRecord = {
  id: string;
  credentialId: string;
  label: string;
  rpId: string;
  origin: string;
  attestationFormat: string;
  deviceType: "singleDevice" | "multiDevice";
  backedUp: boolean;
  createdAt: string;
  lastUsedAt?: string;
};

export type HumanControlStatusResponse = {
  configured: boolean;
  credentials: HumanControlCredentialRecord[];
  supported: boolean;
  reason?: string;
  credentialBroker?: {
    backend: "macos_keychain" | "linux_secret_service" | "infisical" | "encrypted_vault";
    available: boolean;
    hostBound: boolean;
    portable: boolean;
    reason?: string;
    defaultProfileId?: string;
    profiles?: Array<{
      id: string;
      kind: "macos_keychain" | "linux_secret_service" | "infisical" | "encrypted_vault";
      location: "device" | "remote" | "daemon";
      hostBinding: "required" | "permitted" | "none";
      onlineRequired: boolean;
      bootstrap:
        | "device_store"
        | "workload_identity"
        | "device_secret"
        | "human_session"
        | "hardware_key"
        | "operator_supplied";
      capabilities: Array<"put" | "read" | "delete" | "version" | "lease" | "rotate">;
      available: boolean;
      reason?: string;
    }>;
  };
};

export type HumanControlRegistrationOptionsResponse = {
  challengeId: string;
  options: Record<string, unknown>;
};

export type CompleteHumanControlRegistrationRequest = {
  challengeId: string;
  response: unknown;
  label?: string;
};

export type HumanControlPresenceOptionsRequest = {
  action: ContextWorkPrivilegedAction;
  authorizationRequestId: string;
  payloadDigest: string;
  payloadSalt: string;
};

export type HumanControlPresenceOptionsResponse = {
  challengeId: string;
  actionDigest: string;
  display: {
    action: ContextWorkPrivilegedAction;
    provider: string;
    integrationLabel: string;
    authorizationProfiles: string[];
    targetHostId: string;
  };
  options: Record<string, unknown>;
};
