import { createHash, randomUUID } from "node:crypto";
import type {
  CredentialBackendProfileRecord,
  CredentialBackendSetupRequestRecord,
  CredentialBackendSetupReview,
  FulfillCredentialBackendSetupRequest,
  ProposeCredentialBackendProfileRequest,
  RevokeCredentialBackendRequest,
} from "@agent-canvas/shared";
import {
  validateConnection,
  validateSecretReference,
  type InfisicalHostRuntime,
} from "../secrets/infisical-host-runtime";
import { decodeCredentialReference } from "./managed-credential-broker";

type Database = {
  exec(sql: string): unknown;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): unknown;
  };
};
type Approval = { credentialId: string; targetHostId: string };
type ApprovalVerifier = (
  origin: string,
  id: string,
  input: FulfillCredentialBackendSetupRequest,
) => Promise<Approval & { action: "configure_credential_backend" }>;
type RevocationApprovalVerifier = (
  origin: string,
  id: string,
  input: RevokeCredentialBackendRequest,
) => Promise<Approval & { action: "revoke_credential_backend" }>;
type Options = {
  db: Database;
  hostId: string;
  now: () => string;
  runtime: Pick<
    InfisicalHostRuntime,
    | "configure"
    | "connection"
    | "status"
    | "accessToken"
    | "write"
    | "read"
    | "delete"
    | "disconnect"
  >;
  onConfigured?: () => Promise<void>;
  assertLocalWritable(action: string): void;
  requestTtlMs?: number;
  recordAudit?: (event: {
    action: string;
    outcome: "succeeded" | "failed" | "denied";
    policyDecision: string;
    detail: Record<string, unknown>;
  }) => void;
};

/** Existing human-control setup surface; bootstrap material lives only in private host files. */
export function createCredentialBackendProfiles(options: Options) {
  let approvalVerifier: ApprovalVerifier | undefined;
  let revocationVerifier: RevocationApprovalVerifier | undefined;
  const expireRequests = () =>
    options.db
      .prepare(
        "UPDATE credential_backend_setup_requests SET state = 'expired', updated_at = ? WHERE state = 'awaiting_user' AND expires_at <= ?",
      )
      .run(options.now(), options.now());
  const getProfile = (id: string): CredentialBackendProfileRecord => {
    const row = options.db
      .prepare("SELECT * FROM credential_backend_profiles WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error("Infisical connection is unavailable.");
    return profileFromRow(row);
  };
  const listProfiles = () => {
    expireRequests();
    return options.db
      .prepare("SELECT * FROM credential_backend_profiles ORDER BY created_at, id")
      .all()
      .map((row) => profileFromRow(row as Record<string, unknown>));
  };
  const getRequest = (id: string): CredentialBackendSetupRequestRecord | undefined => {
    expireRequests();
    const row = options.db
      .prepare("SELECT * FROM credential_backend_setup_requests WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? requestFromRow(row) : undefined;
  };
  const review = (id: string): CredentialBackendSetupReview => {
    const request = getRequest(id);
    if (!request) throw new Error("Infisical setup request is unavailable.");
    return {
      request,
      profile: getProfile(request.profileId),
      fields: [
        { id: "clientId", label: "Host machine identity client ID", secret: false },
        { id: "clientSecret", label: "Host machine identity client secret", secret: true },
      ],
    };
  };
  const propose = (input: ProposeCredentialBackendProfileRequest) => {
    options.assertLocalWritable("Propose Infisical host setup");
    assertExactKeys(input, [
      "profileId",
      "kind",
      "hostId",
      "apiUrl",
      "projectId",
      "environment",
      "secretPath",
      "requestSurface",
    ]);
    if (input.kind !== "infisical" || input.hostId !== options.hostId)
      throw new Error("Infisical setup must target this host.");
    validateConnection({
      siteUrl: input.apiUrl,
      clientId: "validation",
      clientSecret: "validation",
    });
    validateSecretReference({
      connection: input.profileId,
      projectId: input.projectId,
      environment: input.environment,
      path: input.secretPath,
      key: "validation",
    });
    if (!["control_form", "agent_mcp", "human_cli", "remote_daemon"].includes(input.requestSurface))
      throw new Error("Invalid setup request surface.");
    const pending = options.db
      .prepare(
        "SELECT id FROM credential_backend_setup_requests WHERE profile_id = ? AND state = 'awaiting_user' AND expires_at > ?",
      )
      .get(input.profileId, options.now()) as { id: string } | undefined;
    if (pending) {
      const existing = review(pending.id);
      if (
        existing.profile.apiUrl !== input.apiUrl ||
        existing.profile.projectId !== input.projectId ||
        existing.profile.environment !== input.environment ||
        existing.profile.secretPath !== input.secretPath
      )
        throw new Error("Infisical connection id is already in use by a different pending setup.");
      return existing;
    }
    const timestamp = options.now();
    const id = randomUUID();
    options.db.exec("BEGIN IMMEDIATE");
    try {
      options.db
        .prepare(
          `INSERT INTO credential_backend_profiles (id, kind, host_id, state, api_url, project_id, environment, secret_path, created_at, updated_at)
        VALUES (?, 'infisical', ?, 'awaiting_user', ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET state='awaiting_user', api_url=excluded.api_url, project_id=excluded.project_id,
          environment=excluded.environment, secret_path=excluded.secret_path, updated_at=excluded.updated_at, failure_reason=NULL`,
        )
        .run(
          input.profileId,
          options.hostId,
          input.apiUrl,
          input.projectId,
          input.environment,
          input.secretPath,
          timestamp,
          timestamp,
        );
      options.db
        .prepare(
          `INSERT INTO credential_backend_setup_requests (id, profile_id, host_id, state, request_surface, expires_at, created_at, updated_at)
        VALUES (?, ?, ?, 'awaiting_user', ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.profileId,
          options.hostId,
          input.requestSurface,
          new Date(Date.parse(timestamp) + (options.requestTtlMs ?? 86400000)).toISOString(),
          timestamp,
          timestamp,
        );
      options.db.exec("COMMIT");
    } catch (error) {
      options.db.exec("ROLLBACK");
      throw error;
    }
    return review(id);
  };
  const fulfill = async (
    origin: string,
    requestId: string,
    input: FulfillCredentialBackendSetupRequest,
  ) => {
    options.assertLocalWritable("Configure Infisical host identity");
    assertExactKeys(input, [
      "fields",
      "challengeId",
      "presenceResponse",
      "actionDigest",
      "payloadDigest",
      "payloadSalt",
    ]);
    assertExactKeys(input.fields, ["clientId", "clientSecret"]);
    const initial = review(requestId);
    if (initial.request.state !== "awaiting_user" || !approvalVerifier)
      throw new Error("Infisical setup requires human approval.");
    if (
      credentialBackendSetupPayloadDigest(
        input.payloadSalt,
        requestId,
        initial.profile,
        input.fields,
      ) !== input.payloadDigest
    )
      throw new Error("Infisical setup payload changed after review.");
    const approval = await approvalVerifier(origin, requestId, input);
    if (
      approval.action !== "configure_credential_backend" ||
      approval.targetHostId !== options.hostId
    )
      throw new Error("Human approval does not match Infisical setup.");
    if (JSON.stringify(review(requestId)) !== JSON.stringify(initial))
      throw new Error("Infisical setup changed during approval.");
    const profile = initial.profile;
    try {
      await options.runtime.configure(profile.id, {
        siteUrl: profile.apiUrl,
        clientId: input.fields.clientId,
        clientSecret: input.fields.clientSecret,
        platformProjectId: profile.projectId,
        platformEnvironment: profile.environment,
        platformPath: profile.secretPath,
      });
      await options.runtime.accessToken(profile.id);
      const ref = {
        connection: profile.id,
        projectId: profile.projectId,
        environment: profile.environment,
        path: profile.secretPath,
        key: "AGENT_CANVAS_SETUP_" + randomUUID().replaceAll("-", "_"),
      };
      const canary = randomUUID();
      await options.runtime.write(ref, canary);
      try {
        if ((await options.runtime.read(ref, true)) !== canary)
          throw new Error("Infisical verification mismatch.");
      } finally {
        await options.runtime.delete(ref);
      }
      const timestamp = options.now();
      options.db.exec("BEGIN IMMEDIATE");
      try {
        options.db
          .prepare(
            "UPDATE credential_backend_profiles SET state='active', bootstrap_secret_ref=NULL, cleanup_secret_ref=NULL, failure_reason=NULL, verified_at=?, updated_at=?, revoked_at=NULL WHERE id=?",
          )
          .run(timestamp, timestamp, profile.id);
        options.db
          .prepare(
            "UPDATE credential_backend_setup_requests SET state='fulfilled', fulfilled_at=?, updated_at=? WHERE id=?",
          )
          .run(timestamp, timestamp, requestId);
        options.db.exec("COMMIT");
      } catch (error) {
        options.db.exec("ROLLBACK");
        throw error;
      }
      await options.onConfigured?.();
      options.recordAudit?.({
        action: "credential-backend.configure",
        outcome: "succeeded",
        policyDecision: "human-approved Infisical host identity; project-wide member access",
        detail: {
          profileId: profile.id,
          hostId: options.hostId,
          approvedByCredentialId: approval.credentialId,
        },
      });
      return review(requestId);
    } catch {
      options.db
        .prepare(
          "UPDATE credential_backend_profiles SET state='invalid', failure_reason=?, updated_at=? WHERE id=?",
        )
        .run(
          "Infisical setup verification failed; check host identity and project Member access.",
          options.now(),
          profile.id,
        );
      throw new Error(
        "Infisical setup verification failed; check host identity and project Member access.",
      );
    }
  };
  const restoreActiveProfiles = async () => {
    const status = await options.runtime.status("default");
    if (!status.configured) return;
    const config = await options.runtime.connection("default");
    if (!config.platformProjectId) return;
    const timestamp = options.now();
    // Standalone setup is authoritative too; SQLite holds only this redacted projection.
    options.db
      .prepare(
        `INSERT INTO credential_backend_profiles (id,kind,host_id,state,api_url,project_id,environment,secret_path,created_at,updated_at)
      VALUES ('default','infisical',?,'active',?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET state='active',api_url=excluded.api_url,project_id=excluded.project_id,environment=excluded.environment,secret_path=excluded.secret_path,updated_at=excluded.updated_at`,
      )
      .run(
        options.hostId,
        config.siteUrl,
        config.platformProjectId,
        config.platformEnvironment ?? "dev",
        config.platformPath ?? "/",
        timestamp,
        timestamp,
      );
  };
  const revoke = async (origin: string, id: string, input: RevokeCredentialBackendRequest) => {
    options.assertLocalWritable("Disconnect Infisical host identity");
    assertExactKeys(input, [
      "challengeId",
      "presenceResponse",
      "actionDigest",
      "payloadDigest",
      "payloadSalt",
    ]);
    const initial = getProfile(id);
    if (!revocationVerifier || !["active", "invalid"].includes(initial.state))
      throw new Error("Infisical disconnection requires human approval.");
    if (credentialBackendRevokePayloadDigest(input.payloadSalt, initial) !== input.payloadDigest)
      throw new Error("Infisical disconnection payload changed after review.");
    const hasBindings = () =>
      options.db
        .prepare(
          "SELECT secret_ref FROM integration_authorization_bindings WHERE state != 'revoked'",
        )
        .all()
        .some((row) => {
          try {
            return (
              decodeCredentialReference(String((row as Record<string, unknown>).secret_ref))
                .connection === id
            );
          } catch {
            return false;
          }
        });
    if (hasBindings())
      throw new Error("Infisical connection still has active integration bindings.");
    const approval = await revocationVerifier(origin, id, input);
    if (
      approval.action !== "revoke_credential_backend" ||
      approval.targetHostId !== options.hostId ||
      JSON.stringify(getProfile(id)) !== JSON.stringify(initial) ||
      hasBindings()
    )
      throw new Error("Infisical disconnection changed during approval.");
    await options.runtime.disconnect(id);
    const timestamp = options.now();
    options.db
      .prepare(
        "UPDATE credential_backend_profiles SET state='revoked', bootstrap_secret_ref=NULL, cleanup_secret_ref=NULL, revoked_at=?, updated_at=? WHERE id=?",
      )
      .run(timestamp, timestamp, id);
    options.db
      .prepare(
        "UPDATE credential_backend_setup_requests SET state='cancelled', cancelled_at=?, updated_at=? WHERE profile_id=? AND state='awaiting_user'",
      )
      .run(timestamp, timestamp, id);
    await options.onConfigured?.();
    return getProfile(id);
  };
  return {
    propose,
    review,
    fulfill,
    revoke,
    restoreActiveProfiles,
    listProfiles,
    getProfile,
    getRequest,
    setApprovalVerifier: (verifier: ApprovalVerifier) => {
      approvalVerifier = verifier;
    },
    setRevocationApprovalVerifier: (verifier: RevocationApprovalVerifier) => {
      revocationVerifier = verifier;
    },
  };
}

export function credentialBackendSetupPayloadDigest(
  salt: string,
  requestId: string,
  profile: CredentialBackendProfileRecord,
  fields: { clientId: string; clientSecret: string },
) {
  if (!/^[0-9a-f]{64}$/i.test(salt)) throw new Error("Credential backend payload salt is invalid.");
  if (
    typeof fields.clientId !== "string" ||
    !fields.clientId.trim() ||
    fields.clientId.length > 512 ||
    typeof fields.clientSecret !== "string" ||
    !fields.clientSecret ||
    fields.clientSecret.length > 16384
  )
    throw new Error("Infisical machine identity credentials are invalid.");
  return createHash("sha256")
    .update(salt)
    .update(
      JSON.stringify({
        requestId,
        profile: {
          id: profile.id,
          kind: profile.kind,
          hostId: profile.hostId,
          apiUrl: profile.apiUrl,
          projectId: profile.projectId,
          environment: profile.environment,
          secretPath: profile.secretPath,
        },
        fields: { clientId: fields.clientId, clientSecret: fields.clientSecret },
      }),
    )
    .digest("hex");
}
export function credentialBackendRevokePayloadDigest(
  salt: string,
  profile: CredentialBackendProfileRecord,
) {
  if (!/^[0-9a-f]{64}$/i.test(salt)) throw new Error("Credential backend payload salt is invalid.");
  return createHash("sha256")
    .update(salt)
    .update(
      JSON.stringify({
        profile: {
          id: profile.id,
          kind: profile.kind,
          hostId: profile.hostId,
          state: profile.state,
          apiUrl: profile.apiUrl,
          projectId: profile.projectId,
          environment: profile.environment,
          secretPath: profile.secretPath,
          bootstrap: profile.bootstrap,
          updatedAt: profile.updatedAt,
        },
      }),
    )
    .digest("hex");
}
function profileFromRow(row: Record<string, unknown>): CredentialBackendProfileRecord {
  return {
    id: String(row.id),
    kind: "infisical",
    hostId: String(row.host_id),
    state: String(row.state) as CredentialBackendProfileRecord["state"],
    apiUrl: String(row.api_url),
    projectId: String(row.project_id),
    environment: String(row.environment),
    secretPath: String(row.secret_path),
    bootstrap: "device_secret",
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(row.verified_at ? { verifiedAt: String(row.verified_at) } : {}),
    ...(row.revoked_at ? { revokedAt: String(row.revoked_at) } : {}),
    ...(row.failure_reason ? { failureReason: String(row.failure_reason) } : {}),
  };
}
function requestFromRow(row: Record<string, unknown>): CredentialBackendSetupRequestRecord {
  return {
    id: String(row.id),
    profileId: String(row.profile_id),
    hostId: String(row.host_id),
    state: String(row.state) as CredentialBackendSetupRequestRecord["state"],
    requestSurface: String(
      row.request_surface,
    ) as CredentialBackendSetupRequestRecord["requestSurface"],
    expiresAt: String(row.expires_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(row.fulfilled_at ? { fulfilledAt: String(row.fulfilled_at) } : {}),
    ...(row.cancelled_at ? { cancelledAt: String(row.cancelled_at) } : {}),
  };
}
function assertExactKeys(value: unknown, allowed: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Infisical setup request is invalid.");
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new Error("Infisical setup request contains unsupported fields.");
}
