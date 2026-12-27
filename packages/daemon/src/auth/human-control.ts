import { createHash, randomUUID } from "node:crypto";
import type {
  CompleteHumanControlRegistrationRequest,
  ContextWorkPrivilegedAction,
  HumanControlCredentialRecord,
  HumanControlPresenceOptionsRequest,
  HumanControlPresenceOptionsResponse,
  HumanControlRegistrationOptionsResponse,
  HumanControlStatusResponse,
  SecretAccessReview,
  EnvironmentMutationReview,
} from "@agent-canvas/shared";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
  type WebAuthnCredential,
} from "@simplewebauthn/server";
import type { createIntegrationAuthorizations } from "../integrations/authorizations";
import type { createIntegrationCatalog } from "../integrations/catalog";
import type { createIntegrationBindingReuse } from "../integrations/binding-reuse";
import type { createManagedCliInstallations } from "../integrations/managed-cli-installations";
import type { createCredentialBackendProfiles } from "../integrations/credential-backend-profiles";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

type Database = {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
};

type WebAuthnOperations = {
  generateRegistrationOptions: typeof generateRegistrationOptions;
  verifyRegistrationResponse: typeof verifyRegistrationResponse;
  generateAuthenticationOptions: typeof generateAuthenticationOptions;
  verifyAuthenticationResponse: typeof verifyAuthenticationResponse;
};

type HumanControlOptions = {
  db: Database;
  hostId: string;
  catalog: ReturnType<typeof createIntegrationCatalog>;
  authorizations: ReturnType<typeof createIntegrationAuthorizations>;
  bindingReuse?: Pick<ReturnType<typeof createIntegrationBindingReuse>, "review">;
  installations?: ReturnType<typeof createManagedCliInstallations>;
  credentialBackends?: Pick<
    ReturnType<typeof createCredentialBackendProfiles>,
    "review" | "getProfile"
  >;
  secretAccess?: { review(id: string): SecretAccessReview };
  projectEnvironments?: { review(id: string): EnvironmentMutationReview };
  writeGrants?: {
    reviewWriteGrantRequest(id: string): {
      request: {
        id: string;
        connectionId: string;
        capability: string;
        resourceScope: string;
        expiresAt: string;
        state: string;
        requestedBySessionId?: string;
        contextCapabilityGrantId?: string;
        setupPlanId?: string;
      };
      connectionLabel: string;
      targetHostId: string;
    };
  };
  now: () => string;
  allowedOrigins: string[];
  allowedAttestationFormats?: string[];
  challengeTtlMs?: number;
  webauthn?: WebAuthnOperations;
};

const defaultWebAuthn: WebAuthnOperations = {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
};

export function createHumanControl(options: HumanControlOptions) {
  const webauthn = options.webauthn ?? defaultWebAuthn;
  const allowedOrigins = new Set(options.allowedOrigins.map(normalizeOrigin));
  const allowedAttestationFormats = new Set(
    options.allowedAttestationFormats ?? (process.platform === "darwin" ? ["apple", "none"] : []),
  );
  const challengeTtlMs = options.challengeTtlMs ?? 5 * 60_000;

  const listCredentials = (): HumanControlCredentialRecord[] =>
    options.db
      .prepare("SELECT * FROM human_control_credentials ORDER BY created_at ASC, id ASC")
      .all()
      .map((row) => credentialFromRow(row as Record<string, unknown>));

  const status = (): HumanControlStatusResponse => ({
    configured: listCredentials().length > 0,
    credentials: listCredentials(),
    supported: allowedAttestationFormats.size > 0,
    reason:
      allowedAttestationFormats.size > 0
        ? undefined
        : "No approved platform-authenticator attestation format is configured.",
  });

  const beginRegistration = async (
    origin: string,
  ): Promise<HumanControlRegistrationOptionsResponse> => {
    const normalizedOrigin = assertAllowedOrigin(origin, allowedOrigins);
    if (listCredentials().length > 0) {
      throw new Error(
        "Human control is already configured; adding credentials requires an existing presence grant.",
      );
    }
    if (allowedAttestationFormats.size === 0) throw new Error(status().reason);
    const rpId = new URL(normalizedOrigin).hostname;
    const timestamp = options.now();
    assertChallengeCapacity(options.db, "registration", normalizedOrigin, timestamp);
    const registrationOptions = await webauthn.generateRegistrationOptions({
      rpName: "Agent Canvas Human Control",
      rpID: rpId,
      userName: `human-control@${options.hostId}`,
      userDisplayName: "Agent Canvas operator",
      userID: createHash("sha256").update(options.hostId).digest(),
      attestationType: "direct",
      supportedAlgorithmIDs: [-7, -257],
      authenticatorSelection: {
        authenticatorAttachment: "platform",
        residentKey: "required",
        userVerification: "required",
      },
      timeout: challengeTtlMs,
    });
    const challengeId = randomUUID();
    insertChallenge(options.db, {
      id: challengeId,
      kind: "registration",
      challenge: registrationOptions.challenge,
      origin: normalizedOrigin,
      rpId,
      expiresAt: addMs(timestamp, challengeTtlMs),
      createdAt: timestamp,
    });
    return {
      challengeId,
      options: registrationOptions as unknown as Record<string, unknown>,
    };
  };

  const completeRegistration = async (
    origin: string,
    input: CompleteHumanControlRegistrationRequest,
  ): Promise<HumanControlCredentialRecord> => {
    const normalizedOrigin = assertAllowedOrigin(origin, allowedOrigins);
    const challenge = requireChallenge(
      options.db,
      input.challengeId,
      "registration",
      options.now(),
    );
    if (challenge.origin !== normalizedOrigin)
      throw new Error("Registration origin does not match the challenge.");
    if (listCredentials().length > 0) throw new Error("Human control is already configured.");
    const registrationResponse = input.response as RegistrationResponseJSON;
    if (registrationResponse.authenticatorAttachment !== "platform") {
      consumeChallenge(options.db, challenge.id, options.now());
      throw new Error("Human control requires a platform authenticator.");
    }
    const registration = await (async () => {
      const verification = await webauthn.verifyRegistrationResponse({
        response: registrationResponse,
        expectedChallenge: challenge.challenge,
        expectedOrigin: challenge.origin,
        expectedRPID: challenge.rpId,
        requireUserPresence: true,
        requireUserVerification: true,
        supportedAlgorithmIDs: [-7, -257],
      });
      if (!verification.verified)
        throw new Error("Platform authenticator registration was not verified.");
      const verifiedRegistration = verification.registrationInfo;
      if (!allowedAttestationFormats.has(verifiedRegistration.fmt)) {
        throw new Error(
          `Authenticator attestation format ${verifiedRegistration.fmt} is not approved.`,
        );
      }
      if (!verifiedRegistration.userVerified)
        throw new Error("Authenticator did not verify the user.");
      return verifiedRegistration;
    })().catch((error) => {
      consumeChallenge(options.db, challenge.id, options.now());
      throw error;
    });
    const timestamp = options.now();
    const id = randomUUID();
    options.db.exec("BEGIN IMMEDIATE");
    try {
      if (listCredentials().length > 0)
        throw new Error("Human control was configured concurrently.");
      options.db
        .prepare(
          `INSERT INTO human_control_credentials (
            id, credential_id, public_key_base64, counter, transports_json,
            label, rp_id, origin, attestation_format, device_type, backed_up,
            created_at, last_used_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          id,
          registration.credential.id,
          Buffer.from(registration.credential.publicKey).toString("base64"),
          registration.credential.counter,
          JSON.stringify(registration.credential.transports ?? []),
          input.label?.trim() || "Platform authenticator",
          challenge.rpId,
          challenge.origin,
          registration.fmt,
          registration.credentialDeviceType,
          registration.credentialBackedUp ? 1 : 0,
          timestamp,
        );
      consumeChallenge(options.db, challenge.id, timestamp);
      options.db.exec("COMMIT");
    } catch (error) {
      options.db.exec("ROLLBACK");
      throw error;
    }
    return listCredentials().find((credential) => credential.id === id)!;
  };

  const beginPresence = async (
    origin: string,
    input: HumanControlPresenceOptionsRequest,
  ): Promise<HumanControlPresenceOptionsResponse> => {
    const normalizedOrigin = assertAllowedOrigin(origin, allowedOrigins);
    assertPayloadBinding(input.payloadDigest, input.payloadSalt);
    const action = authorizationAction(input.action, input.authorizationRequestId, options, {
      digest: input.payloadDigest,
      salt: input.payloadSalt,
    });
    const credentials = credentialRows(options.db).filter(
      (credential) =>
        credential.origin === normalizedOrigin && credential.transports.includes("internal"),
    );
    if (credentials.length === 0) {
      throw new Error("No host-local platform credential is registered for this control origin.");
    }
    const rpId = new URL(normalizedOrigin).hostname;
    const timestamp = options.now();
    assertChallengeCapacity(options.db, "presence", normalizedOrigin, timestamp);
    const generatedAuthenticationOptions = await webauthn.generateAuthenticationOptions({
      rpID: rpId,
      allowCredentials: credentials.map((credential) => ({
        id: credential.credentialId,
        // Human-control approval is host-local. A synced passkey may report
        // both `internal` and `hybrid`, but advertising the hybrid transport
        // allows browsers to replace Touch ID with a cross-device QR flow.
        transports: ["internal"] as never,
      })),
      userVerification: "required",
      timeout: challengeTtlMs,
    });
    const authenticationOptions = {
      ...generatedAuthenticationOptions,
      hints: ["client-device"],
    };
    const challengeId = randomUUID();
    insertChallenge(options.db, {
      id: challengeId,
      kind: "presence",
      challenge: authenticationOptions.challenge,
      origin: normalizedOrigin,
      rpId,
      action: input.action,
      actionDigest: action.digest,
      targetHostId: action.targetHostId,
      authorizationRequestId: input.authorizationRequestId,
      payloadDigest: input.payloadDigest,
      payloadSalt: input.payloadSalt,
      expiresAt: addMs(timestamp, challengeTtlMs),
      createdAt: timestamp,
    });
    return {
      challengeId,
      actionDigest: action.digest,
      display: action.display,
      options: authenticationOptions as unknown as Record<string, unknown>,
    };
  };

  const verifyPresence = async (
    origin: string,
    input: {
      challengeId: string;
      response: unknown;
      action: ContextWorkPrivilegedAction;
      authorizationRequestId: string;
      actionDigest: string;
      payloadDigest: string;
      payloadSalt: string;
    },
  ) => {
    const normalizedOrigin = assertAllowedOrigin(origin, allowedOrigins);
    const challenge = requireChallenge(options.db, input.challengeId, "presence", options.now());
    if (challenge.origin !== normalizedOrigin)
      throw new Error("Presence origin does not match the challenge.");
    if (
      challenge.action !== input.action ||
      challenge.authorizationRequestId !== input.authorizationRequestId ||
      challenge.actionDigest !== input.actionDigest ||
      challenge.payloadDigest !== input.payloadDigest ||
      challenge.payloadSalt !== input.payloadSalt
    ) {
      throw new Error("Presence assertion does not match the exact privileged payload.");
    }
    const response = input.response as AuthenticationResponseJSON;
    if (response.authenticatorAttachment !== "platform") {
      consumeChallenge(options.db, challenge.id, options.now());
      throw new Error("Human control requires this host's platform authenticator.");
    }
    const credential = credentialRows(options.db).find(
      (candidate) => candidate.credentialId === response.id && candidate.rpId === challenge.rpId,
    );
    if (!credential) throw new Error("Unknown human-control credential.");
    const currentAction = authorizationAction(
      challenge.action as ContextWorkPrivilegedAction,
      challenge.authorizationRequestId!,
      options,
      { digest: challenge.payloadDigest!, salt: challenge.payloadSalt! },
    );
    if (currentAction.digest !== challenge.actionDigest) {
      throw new Error("The privileged action changed after user-presence options were issued.");
    }
    const verification = await (async () => {
      const result = await webauthn.verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge.challenge,
        expectedOrigin: challenge.origin,
        expectedRPID: challenge.rpId,
        credential: webAuthnCredential(credential),
        requireUserVerification: true,
      });
      if (!result.verified || !result.authenticationInfo.userVerified) {
        throw new Error("User presence was not verified.");
      }
      return result;
    })().catch((error) => {
      consumeChallenge(options.db, challenge.id, options.now());
      throw error;
    });
    const verifiedAt = options.now();
    options.db.exec("BEGIN IMMEDIATE");
    try {
      requireChallenge(options.db, challenge.id, "presence", verifiedAt);
      options.db
        .prepare(
          `UPDATE human_control_credentials
           SET counter = ?, last_used_at = ? WHERE id = ?`,
        )
        .run(verification.authenticationInfo.newCounter, verifiedAt, credential.id);
      consumeChallenge(options.db, challenge.id, verifiedAt);
      options.db.exec("COMMIT");
    } catch (error) {
      options.db.exec("ROLLBACK");
      throw error;
    }
    return {
      credentialId: credential.id,
      action: challenge.action as ContextWorkPrivilegedAction,
      actionDigest: challenge.actionDigest!,
      targetHostId: challenge.targetHostId!,
      authorizationRequestId: challenge.authorizationRequestId!,
      payloadDigest: challenge.payloadDigest!,
      verifiedAt,
    };
  };

  return {
    status,
    listCredentials,
    beginRegistration,
    completeRegistration,
    beginPresence,
    verifyPresence,
  };
}

function authorizationAction(
  action: ContextWorkPrivilegedAction,
  requestId: string,
  options: Pick<
    HumanControlOptions,
    | "authorizations"
    | "bindingReuse"
    | "catalog"
    | "credentialBackends"
    | "hostId"
    | "installations"
    | "writeGrants"
    | "secretAccess"
    | "projectEnvironments"
  >,
  payload?: { digest: string; salt: string },
) {
  if (action === "publish_project_environment") {
    if (!options.projectEnvironments)
      throw new Error("Project environment publication is unavailable.");
    const review = options.projectEnvironments.review(requestId);
    return {
      digest: createHash("sha256")
        .update(
          JSON.stringify({
            action,
            review,
            payloadDigest: payload?.digest,
            payloadSalt: payload?.salt,
          }),
        )
        .digest("hex"),
      targetHostId: review.hostId,
      display: {
        action,
        provider: "Infisical",
        integrationLabel: `${review.kind}: ${review.checkout.path} · ${review.environment}/${review.target}`,
        authorizationProfiles: Object.keys(review.references),
        targetHostId: review.hostId,
      },
    };
  }
  if (action === "manage_secret_access") {
    if (!options.secretAccess) throw new Error("Secret access management is unavailable.");
    const review = options.secretAccess.review(requestId);
    const operation = review.operation;
    const canonical = JSON.stringify({
      action,
      review,
      payloadDigest: payload?.digest,
      payloadSalt: payload?.salt,
    });
    return {
      digest: createHash("sha256").update(canonical).digest("hex"),
      targetHostId: operation.hostId,
      display: {
        action,
        provider: "Infisical",
        integrationLabel: `${operation.kind}: ${review.hostName}`,
        authorizationProfiles:
          operation.kind === "enroll"
            ? ["No project access"]
            : [
                `Whole project: ${operation.projectId}`,
                operation.kind === "grant" ? operation.role : "revoke",
              ],
        targetHostId: operation.hostId,
      },
    };
  }
  if (action === "configure_credential_backend") {
    if (!options.credentialBackends) throw new Error("Credential backend setup is unavailable.");
    const review = options.credentialBackends.review(requestId);
    if (
      review.request.state !== "awaiting_user" ||
      review.request.hostId !== options.hostId ||
      review.profile.hostId !== options.hostId
    ) {
      throw new Error("Credential backend setup is not awaiting a human on this host.");
    }
    const canonical = JSON.stringify({
      action,
      requestId: review.request.id,
      profile: {
        id: review.profile.id,
        kind: review.profile.kind,
        hostId: review.profile.hostId,
        apiUrl: review.profile.apiUrl,
        projectId: review.profile.projectId,
        environment: review.profile.environment,
        secretPath: review.profile.secretPath,
        bootstrap: review.profile.bootstrap,
      },
      payloadDigest: payload?.digest,
      payloadSalt: payload?.salt,
    });
    return {
      digest: createHash("sha256").update(canonical).digest("hex"),
      targetHostId: review.profile.hostId,
      display: {
        action,
        provider: "Infisical",
        integrationLabel: review.profile.id,
        authorizationProfiles: [
          `machine-identity:${review.profile.projectId}:${review.profile.environment}:${review.profile.secretPath}`,
        ],
        targetHostId: review.profile.hostId,
      },
    };
  }
  if (action === "revoke_credential_backend") {
    if (!options.credentialBackends) throw new Error("Credential backend setup is unavailable.");
    const profile = options.credentialBackends.getProfile(requestId);
    if (
      (profile.state !== "active" && profile.state !== "invalid") ||
      profile.hostId !== options.hostId
    ) {
      throw new Error("Credential backend profile is not revocable on this host.");
    }
    const canonical = JSON.stringify({
      action,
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
      payloadDigest: payload?.digest,
      payloadSalt: payload?.salt,
    });
    return {
      digest: createHash("sha256").update(canonical).digest("hex"),
      targetHostId: profile.hostId,
      display: {
        action,
        provider: "Infisical",
        integrationLabel: profile.id,
        authorizationProfiles: ["revoke:machine-identity-bootstrap"],
        targetHostId: profile.hostId,
      },
    };
  }
  if (action === "install_software") {
    if (!options.installations) throw new Error("Managed CLI installation is unavailable.");
    const review = options.installations.review(requestId);
    if (review.request.state !== "awaiting_user" || review.request.hostId !== options.hostId) {
      throw new Error("Managed CLI installation is not awaiting a human on this host.");
    }
    const canonical = JSON.stringify({
      action,
      installationRequestId: review.request.id,
      setupPlanId: review.request.setupPlanId,
      planDigest: review.plan.planDigest,
      installerSha256: review.plan.installerInventory.sha256,
      installArgs: review.plan.installArgs,
      rollbackArgs: review.plan.rollbackArgs,
      targetHostId: review.request.hostId,
      payloadDigest: payload?.digest,
      payloadSalt: payload?.salt,
    });
    return {
      digest: createHash("sha256").update(canonical).digest("hex"),
      targetHostId: review.request.hostId,
      display: {
        action,
        provider: review.provider,
        integrationLabel: review.integrationLabel,
        authorizationProfiles: [`install:${review.plan.manager}:${review.plan.packageName}`],
        targetHostId: review.request.hostId,
      },
    };
  }
  if (action === "reuse_binding") {
    if (!options.bindingReuse) throw new Error("Integration binding reuse is unavailable.");
    const review = options.bindingReuse.review(requestId);
    if (review.targetHostId !== options.hostId || review.candidates.length === 0) {
      throw new Error("No compatible authorization binding is available on this host.");
    }
    const canonical = JSON.stringify({
      action,
      setupPlanId: review.setupPlanId,
      routeId: review.routeId,
      runtimeAdapters: [...review.runtimeAdapters].sort(),
      capabilityProfileIds: [...review.capabilityProfileIds].sort(),
      authorizationProfileIds: [...review.authorizationProfileIds].sort(),
      candidates: review.candidates.map((candidate) => ({
        integrationInstanceId: candidate.integrationInstanceId,
        bindingIds: [...candidate.bindingIds].sort(),
        sourceSetupPlanIds: [...candidate.sourceSetupPlanIds].sort(),
      })),
      targetHostId: review.targetHostId,
      payloadDigest: payload?.digest,
      payloadSalt: payload?.salt,
    });
    return {
      digest: createHash("sha256").update(canonical).digest("hex"),
      targetHostId: review.targetHostId,
      display: {
        action,
        provider: review.provider,
        integrationLabel: review.integrationLabel,
        authorizationProfiles: review.authorizationProfileIds,
        targetHostId: review.targetHostId,
      },
    };
  }
  if (action === "issue_write_grant") {
    if (!options.writeGrants) throw new Error("Provider write grants are unavailable.");
    const review = options.writeGrants.reviewWriteGrantRequest(requestId);
    if (review.request.state !== "awaiting_user" || review.targetHostId !== options.hostId) {
      throw new Error("Provider write grant is not awaiting a human on this host.");
    }
    const canonical = JSON.stringify({
      action,
      writeGrantRequestId: review.request.id,
      connectionId: review.request.connectionId,
      capability: review.request.capability,
      resourceScope: review.request.resourceScope,
      expiresAt: review.request.expiresAt,
      requestedBySessionId: review.request.requestedBySessionId,
      contextCapabilityGrantId: review.request.contextCapabilityGrantId,
      setupPlanId: review.request.setupPlanId,
      targetHostId: review.targetHostId,
      payloadDigest: payload?.digest,
      payloadSalt: payload?.salt,
    });
    return {
      digest: createHash("sha256").update(canonical).digest("hex"),
      targetHostId: review.targetHostId,
      display: {
        action,
        provider: "Provider write access",
        integrationLabel: review.connectionLabel,
        authorizationProfiles: [`${review.request.capability}:${review.request.resourceScope}`],
        targetHostId: review.targetHostId,
      },
    };
  }
  if (action !== "fulfill_secret" && action !== "approve_ambient" && action !== "complete_oauth") {
    throw new Error(`Privileged action ${action} is not implemented by this flow.`);
  }
  const request = options.authorizations.getRequest(requestId);
  if (!request || request.state !== "awaiting_user") {
    throw new Error("Authorization request is not awaiting a human.");
  }
  const plan = options.catalog.getSetupPlan(request.setupPlanId);
  if (!plan) throw new Error("Authorization setup plan is unavailable.");
  const definition = options.catalog.getDefinition(plan.definitionId);
  if (!definition) throw new Error("Authorization integration definition is unavailable.");
  const requirements = options.authorizations.listRequirements(plan.id);
  if (
    requirements.length === 0 ||
    request.requirementIds.some((id) => !requirements.some((requirement) => requirement.id === id))
  ) {
    throw new Error("Authorization requirements no longer match the pending request.");
  }
  const requestedRequirements = requirements.filter((requirement) =>
    request.requirementIds.includes(requirement.id),
  );
  const expectedMethod =
    action === "complete_oauth"
      ? "oauth_expiring"
      : action === "approve_ambient"
        ? "none_ambient"
        : "static_secret";
  if (requestedRequirements.some((requirement) => requirement.method !== expectedMethod)) {
    throw new Error(`Privileged action ${action} does not match the authorization method.`);
  }
  const targetHostIds = [
    ...new Set(requestedRequirements.map((requirement) => requirement.hostId)),
  ];
  if (targetHostIds.length !== 1) throw new Error("One presence action cannot span target hosts.");
  const canonical = JSON.stringify({
    action,
    authorizationRequestId: request.id,
    setupPlanId: plan.id,
    definitionId: definition.id,
    definitionVersion: definition.version,
    requirementIds: [...request.requirementIds].sort(),
    authorizationProfiles: requestedRequirements
      .map((requirement) => requirement.authorizationProfileId)
      .sort(),
    targetHostId: targetHostIds[0],
    payloadDigest: payload?.digest,
    payloadSalt: payload?.salt,
  });
  return {
    digest: createHash("sha256").update(canonical).digest("hex"),
    targetHostId: targetHostIds[0],
    display: {
      action,
      provider: definition.label,
      integrationLabel: plan.instanceLabel,
      authorizationProfiles: requestedRequirements.map(
        (requirement) => requirement.authorizationProfileId,
      ),
      targetHostId: targetHostIds[0],
    },
  };
}

function normalizeOrigin(origin: string) {
  const url = new URL(origin);
  const normalized = `${url.protocol}//${url.host}`;
  if (
    origin !== normalized ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new Error("Control origin must contain only scheme, host, and port.");
  }
  return normalized;
}

function assertAllowedOrigin(origin: string, allowedOrigins: Set<string>) {
  const normalized = normalizeOrigin(origin);
  if (!allowedOrigins.has(normalized))
    throw new Error(`Control origin is not allowed: ${normalized}`);
  return normalized;
}

function addMs(timestamp: string, milliseconds: number) {
  return new Date(Date.parse(timestamp) + milliseconds).toISOString();
}

function assertPayloadBinding(digest: string, salt: string) {
  if (!/^[a-f0-9]{64}$/i.test(digest) || !/^[a-f0-9]{64}$/i.test(salt)) {
    throw new Error("Privileged payload binding is invalid.");
  }
}

function assertChallengeCapacity(
  db: Database,
  kind: "registration" | "presence",
  origin: string,
  timestamp: string,
) {
  db.prepare(
    `DELETE FROM human_control_challenges
     WHERE expires_at <= ? OR consumed_at IS NOT NULL`,
  ).run(timestamp);
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM human_control_challenges
       WHERE kind = ? AND origin = ? AND consumed_at IS NULL AND expires_at > ?`,
    )
    .get(kind, origin, timestamp) as { count: number };
  if (Number(row.count) >= 20) {
    throw new Error("Too many outstanding human-control challenges; wait for them to expire.");
  }
}

type ChallengeInput = {
  id: string;
  kind: "registration" | "presence";
  challenge: string;
  origin: string;
  rpId: string;
  action?: string;
  actionDigest?: string;
  targetHostId?: string;
  authorizationRequestId?: string;
  payloadDigest?: string;
  payloadSalt?: string;
  expiresAt: string;
  createdAt: string;
};

function insertChallenge(db: Database, challenge: ChallengeInput) {
  db.prepare(
    `INSERT INTO human_control_challenges (
      id, kind, challenge, origin, rp_id, action, action_digest,
      target_host_id, authorization_request_id, payload_digest, payload_salt,
      expires_at, consumed_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  ).run(
    challenge.id,
    challenge.kind,
    challenge.challenge,
    challenge.origin,
    challenge.rpId,
    challenge.action ?? null,
    challenge.actionDigest ?? null,
    challenge.targetHostId ?? null,
    challenge.authorizationRequestId ?? null,
    challenge.payloadDigest ?? null,
    challenge.payloadSalt ?? null,
    challenge.expiresAt,
    challenge.createdAt,
  );
}

function requireChallenge(db: Database, id: string, kind: string, timestamp: string) {
  const row = db.prepare("SELECT * FROM human_control_challenges WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  if (!row || row.kind !== kind) throw new Error(`Unknown ${kind} challenge.`);
  if (row.consumed_at) throw new Error(`${kind} challenge was already consumed.`);
  if (String(row.expires_at) <= timestamp) throw new Error(`${kind} challenge expired.`);
  return {
    id: String(row.id),
    challenge: String(row.challenge),
    origin: String(row.origin),
    rpId: String(row.rp_id),
    action: row.action ? String(row.action) : undefined,
    actionDigest: row.action_digest ? String(row.action_digest) : undefined,
    targetHostId: row.target_host_id ? String(row.target_host_id) : undefined,
    authorizationRequestId: row.authorization_request_id
      ? String(row.authorization_request_id)
      : undefined,
    payloadDigest: row.payload_digest ? String(row.payload_digest) : undefined,
    payloadSalt: row.payload_salt ? String(row.payload_salt) : undefined,
  };
}

function consumeChallenge(db: Database, id: string, timestamp: string) {
  db.prepare("UPDATE human_control_challenges SET consumed_at = ? WHERE id = ?").run(timestamp, id);
}

type CredentialRow = {
  id: string;
  credentialId: string;
  publicKey: Uint8Array<ArrayBuffer>;
  counter: number;
  transports: string[];
  rpId: string;
  origin: string;
};

function credentialRows(db: Database): CredentialRow[] {
  return db
    .prepare("SELECT * FROM human_control_credentials ORDER BY created_at ASC")
    .all()
    .map((value) => {
      const row = value as Record<string, unknown>;
      return {
        id: String(row.id),
        credentialId: String(row.credential_id),
        publicKey: Uint8Array.from(
          Buffer.from(String(row.public_key_base64), "base64"),
        ) as Uint8Array<ArrayBuffer>,
        counter: Number(row.counter),
        transports: JSON.parse(String(row.transports_json)),
        rpId: String(row.rp_id),
        origin: String(row.origin),
      };
    });
}

function webAuthnCredential(row: CredentialRow): WebAuthnCredential {
  return {
    id: row.credentialId,
    publicKey: row.publicKey,
    counter: row.counter,
    transports: row.transports as WebAuthnCredential["transports"],
  };
}

function credentialFromRow(row: Record<string, unknown>): HumanControlCredentialRecord {
  return {
    id: String(row.id),
    credentialId: String(row.credential_id),
    label: String(row.label),
    rpId: String(row.rp_id),
    origin: String(row.origin),
    attestationFormat: String(row.attestation_format),
    deviceType: String(row.device_type) as HumanControlCredentialRecord["deviceType"],
    backedUp: Boolean(row.backed_up),
    createdAt: String(row.created_at),
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : undefined,
  };
}
