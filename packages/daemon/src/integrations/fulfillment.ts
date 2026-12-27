import { createHash, randomUUID } from "node:crypto";
import { canonicalIntegrationCredentialRequirements } from "@agent-canvas/shared";
import type {
  ApproveAmbientIntegrationAuthorizationRequest,
  FulfillIntegrationAuthorizationRequest,
  FulfillIntegrationAuthorizationResponse,
  IntegrationAuthorizationBindingRecord,
  IntegrationAuthorizationRequirementRecord,
  IntegrationCredentialInputs,
  IntegrationCredentialRequirements,
} from "@agent-canvas/shared";
import type { createHumanControl } from "../auth/human-control";
import type { ExternalDataAuditRecorder } from "../external-data/audit";
import type { createIntegrationAuthorizations } from "./authorizations";
import type { createIntegrationCatalog } from "./catalog";
import type { SecretFields } from "./credential-broker";
import {
  validateCredentialInputs,
  type ManagedCredentialBroker,
} from "./managed-credential-broker";
import { integrationInstanceIdForPlan } from "./instance-id";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

type Database = {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
};

type FulfillmentOptions = {
  db: Database;
  hostId: string;
  catalog: ReturnType<typeof createIntegrationCatalog>;
  authorizations: ReturnType<typeof createIntegrationAuthorizations>;
  humanControl: ReturnType<typeof createHumanControl>;
  broker: ManagedCredentialBroker;
  now: () => string;
  assertLocalWritable: (action: string) => void;
  recordAudit?: ExternalDataAuditRecorder;
  onNeedsReauthentication?: (
    binding: IntegrationAuthorizationBindingRecord,
    reason: string,
  ) => void;
  onBindingStateChanged?: (binding: IntegrationAuthorizationBindingRecord) => void;
};

type Allocation = {
  requirement: IntegrationAuthorizationRequirementRecord;
  bindingId: string;
  secretRef: string;
  fields: IntegrationCredentialInputs;
};

/** The same binding lookup and broker boundary used by ordinary fulfillment consumers. */
export function createIntegrationBindingSecretAccess(
  options: Pick<FulfillmentOptions, "db" | "hostId" | "broker">,
) {
  const getBinding = (id: string): IntegrationAuthorizationBindingRecord | undefined => {
    const row = options.db
      .prepare("SELECT * FROM integration_authorization_bindings WHERE id = ?")
      .get(id);
    return row ? publicBinding(row as Record<string, unknown>) : undefined;
  };
  const readBindingSecret = async (id: string, allowPendingVerification = false) => {
    const row = options.db
      .prepare("SELECT * FROM integration_authorization_bindings WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row || String(row.host_id) !== options.hostId) throw new Error("Unknown local binding.");
    const state = String(row.state);
    if (state !== "active" && !(allowPendingVerification && state === "pending_verification"))
      throw new Error(`Authorization binding is not usable: ${state}.`);
    const secretRef = String(row.secret_ref);
    if (secretRef.startsWith("ambient:")) return {};
    return options.broker.read(secretRef);
  };
  return { getBinding, readBindingSecret };
}

export function createIntegrationFulfillment(options: FulfillmentOptions) {
  const listBindings = (integrationInstanceId?: string): IntegrationAuthorizationBindingRecord[] =>
    options.db
      .prepare(
        integrationInstanceId
          ? `SELECT * FROM integration_authorization_bindings
             WHERE integration_instance_id = ? ORDER BY created_at DESC, id DESC`
          : `SELECT * FROM integration_authorization_bindings
             ORDER BY created_at DESC, id DESC`,
      )
      .all(...(integrationInstanceId ? [integrationInstanceId] : []))
      .map((row) => publicBinding(row as Record<string, unknown>));

  const reconcileBrokerEntries = async () => {
    if (!options.broker.status().available) return { cleaned: 0, retained: 0 };
    const rows = options.db
      .prepare(
        `SELECT secret_ref FROM credential_broker_entries
         WHERE state IN ('staging', 'cleanup_pending')`,
      )
      .all() as Array<{ secret_ref: string }>;
    let cleaned = 0;
    let retained = 0;
    for (const row of rows) {
      try {
        await options.broker.delete(String(row.secret_ref));
        options.db
          .prepare("DELETE FROM credential_broker_entries WHERE secret_ref = ?")
          .run(row.secret_ref);
        cleaned += 1;
      } catch {
        options.db
          .prepare(
            "UPDATE credential_broker_entries SET state = 'cleanup_pending', updated_at = ? WHERE secret_ref = ?",
          )
          .run(options.now(), row.secret_ref);
        retained += 1;
      }
    }
    return { cleaned, retained };
  };

  const { getBinding, readBindingSecret } = createIntegrationBindingSecretAccess(options);

  const recordVerification = (
    id: string,
    result: {
      state: "active" | "pending_verification" | "invalid" | "needs_reauthentication";
      subject?: Record<string, string>;
      expiresAt?: string;
      reason?: string;
    },
  ) => {
    const existing = getBinding(id);
    if (!existing || existing.hostId !== options.hostId) throw new Error("Unknown local binding.");
    if (existing.state === "revoked") throw new Error("Revoked bindings cannot be verified.");
    if (result.state !== "active" && !result.reason?.trim()) {
      throw new Error("Invalid or expired bindings require a safe reauthentication reason.");
    }
    if (
      result.state === "active" &&
      result.expiresAt !== undefined &&
      result.expiresAt <= options.now()
    ) {
      throw new Error("An active binding cannot already be expired.");
    }
    const timestamp = options.now();
    options.db
      .prepare(
        `UPDATE integration_authorization_bindings
         SET state = ?, subject_json = ?, expires_at = ?, last_verified_at = ?,
             reauthentication_reason = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        result.state,
        JSON.stringify(result.subject ?? existing.subject),
        result.expiresAt ?? existing.expiresAt ?? null,
        timestamp,
        result.state === "active" ? null : result.reason!.trim(),
        timestamp,
        id,
      );
    const updated = getBinding(id)!;
    options.recordAudit?.({
      action: "integration.binding.verify",
      actorKind: "system",
      targetHostId: options.hostId,
      outcome: result.state === "active" ? "succeeded" : "failed",
      policyDecision: `binding state ${result.state}`,
      detail: {
        bindingId: id,
        instanceId: updated.integrationInstanceId,
        profileId: updated.authorizationProfileId,
        state: updated.state,
        reason: updated.reauthenticationReason,
      },
    });
    if (updated.state === "needs_reauthentication") {
      options.onNeedsReauthentication?.(updated, updated.reauthenticationReason!);
    }
    options.onBindingStateChanged?.(updated);
    return updated;
  };

  const refreshExpiredBindings = () => {
    const expired = options.db
      .prepare(
        `SELECT id FROM integration_authorization_bindings
         WHERE state = 'active' AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .all(options.now()) as Array<{ id: string }>;
    return expired.map((row) =>
      recordVerification(String(row.id), {
        state: "needs_reauthentication",
        reason: "Provider authorization expired.",
      }),
    );
  };

  const revokeBinding = async (id: string) => {
    options.assertLocalWritable("Revoke integration authorization binding");
    const row = options.db
      .prepare("SELECT * FROM integration_authorization_bindings WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row || String(row.host_id) !== options.hostId) throw new Error("Unknown local binding.");
    if (String(row.state) === "revoked") return publicBinding(row);
    const secretRef = String(row.secret_ref);
    const timestamp = options.now();
    options.db.exec("BEGIN IMMEDIATE");
    try {
      options.db
        .prepare(
          `UPDATE integration_authorization_bindings
           SET state = 'revoked', updated_at = ? WHERE id = ?`,
        )
        .run(timestamp, id);
      if (!secretRef.startsWith("ambient:")) {
        options.db
          .prepare(
            `UPDATE credential_broker_entries
             SET state = 'cleanup_pending', updated_at = ? WHERE secret_ref = ?`,
          )
          .run(timestamp, secretRef);
      }
      options.db.exec("COMMIT");
    } catch (error) {
      options.db.exec("ROLLBACK");
      throw error;
    }
    const cleanup = secretRef.startsWith("ambient:")
      ? { cleaned: 0, retained: 0 }
      : await cleanupRefs([secretRef], options);
    const revoked = getBinding(id)!;
    options.onBindingStateChanged?.(revoked);
    options.recordAudit?.({
      action: "integration.binding.revoke",
      actorKind: "user",
      targetHostId: options.hostId,
      outcome: "succeeded",
      policyDecision:
        cleanup.retained === 0
          ? "access revoked and host-local credential deleted"
          : "access revoked; host-local credential deletion queued for retry",
      detail: {
        bindingId: id,
        instanceId: revoked.integrationInstanceId,
        profileId: revoked.authorizationProfileId,
        cleanupPending: cleanup.retained,
      },
    });
    return revoked;
  };

  const fulfill = async (
    origin: string,
    authorizationRequestId: string,
    input: FulfillIntegrationAuthorizationRequest,
  ): Promise<FulfillIntegrationAuthorizationResponse> => {
    options.assertLocalWritable("Fulfill integration authorization");
    if (!options.broker.status().available) {
      throw new Error(options.broker.status().reason ?? "Host credential broker is unavailable.");
    }
    const request = options.authorizations.getRequest(authorizationRequestId);
    if (!request || request.state !== "awaiting_user") {
      throw new Error("Authorization request is not awaiting a human.");
    }
    const plan = options.catalog.getSetupPlan(request.setupPlanId);
    if (!plan) throw new Error("Authorization setup plan is unavailable.");
    if (plan.hostId !== options.hostId) {
      throw new Error("Authorization must be fulfilled on its target host.");
    }
    const requirements = options.authorizations
      .listRequirements(plan.id)
      .filter((requirement) => request.requirementIds.includes(requirement.id));
    const fields = validateFulfillmentFields(request.requirementIds, requirements, input);
    const brokerStatus = options.broker.status();
    const credentialBackendProfileId =
      input.credentialBackendProfileId ?? brokerStatus.defaultProfileId ?? "device-default";
    if (
      brokerStatus.profiles &&
      !brokerStatus.profiles.some(
        (profile) => profile.id === credentialBackendProfileId && profile.available,
      )
    ) {
      throw new Error("Selected credential backend profile is unavailable.");
    }
    const timestamp = options.now();

    const payloadDigest = secretPayloadDigest(
      input.payloadSalt,
      fields,
      credentialBackendProfileId,
    );
    const verifiedPresence = await options.humanControl.verifyPresence(origin, {
      challengeId: input.challengeId,
      response: input.presenceResponse,
      action: "fulfill_secret",
      authorizationRequestId,
      actionDigest: input.actionDigest,
      payloadDigest,
      payloadSalt: input.payloadSalt,
    });

    if (verifiedPresence.targetHostId !== options.hostId) {
      throw new Error("User presence was verified for another host.");
    }
    return persistFulfillment(
      authorizationRequestId,
      plan,
      requirements,
      fields,
      timestamp,
      verifiedPresence.credentialId,
      credentialBackendProfileId,
    );
  };

  const approveAmbient = async (
    origin: string,
    authorizationRequestId: string,
    input: ApproveAmbientIntegrationAuthorizationRequest,
  ): Promise<FulfillIntegrationAuthorizationResponse> => {
    options.assertLocalWritable("Approve ambient integration authorization");
    const request = options.authorizations.getRequest(authorizationRequestId);
    if (!request || request.state !== "awaiting_user") {
      throw new Error("Authorization request is not awaiting a human.");
    }
    const plan = options.catalog.getSetupPlan(request.setupPlanId);
    if (!plan || plan.hostId !== options.hostId) {
      throw new Error("Ambient setup plan is unavailable on this host.");
    }
    const requirements = options.authorizations
      .listRequirements(plan.id)
      .filter((requirement) => request.requirementIds.includes(requirement.id));
    if (
      requirements.length !== request.requirementIds.length ||
      requirements.length === 0 ||
      requirements.some(
        (requirement) => requirement.method !== "none_ambient" || requirement.fields.length > 0,
      )
    ) {
      throw new Error("Ambient authorization requirements no longer match the request.");
    }
    const expectedPayloadDigest = secretPayloadDigest(input.payloadSalt, {});
    if (input.payloadDigest !== expectedPayloadDigest) {
      throw new Error("Ambient approval payload digest does not match the request.");
    }
    const verifiedPresence = await options.humanControl.verifyPresence(origin, {
      challengeId: input.challengeId,
      response: input.presenceResponse,
      action: "approve_ambient",
      authorizationRequestId,
      actionDigest: input.actionDigest,
      payloadDigest: input.payloadDigest,
      payloadSalt: input.payloadSalt,
    });
    if (verifiedPresence.targetHostId !== options.hostId) {
      throw new Error("User presence was verified for another host.");
    }
    return persistAmbientAuthorization(
      authorizationRequestId,
      plan,
      requirements,
      options.now(),
      verifiedPresence.credentialId,
    );
  };

  const requestCredentialReplacement = (instanceId: string) => {
    options.assertLocalWritable("Replace integration credential");
    const instance = options.catalog.getInstance(instanceId);
    if (!instance || instance.hostId !== options.hostId) {
      throw new Error("Integration instance is unavailable on this host.");
    }
    const bindings = listBindings(instanceId).filter((binding) => binding.state !== "revoked");
    if (bindings.length === 0) {
      throw new Error("Integration has no replaceable credential binding.");
    }
    const requirements = options.authorizations.listRequirements();
    const setupPlanIds = new Set(
      bindings.map((binding) => {
        const requirement = requirements.find(
          (candidate) => candidate.id === binding.requirementId,
        );
        if (!requirement) throw new Error("Integration credential requirement is unavailable.");
        return requirement.setupPlanId;
      }),
    );
    if (setupPlanIds.size !== 1) {
      throw new Error("Integration credentials do not resolve to one setup plan.");
    }
    const setupPlanId = [...setupPlanIds][0]!;
    const plan = options.catalog.getSetupPlan(setupPlanId);
    if (
      !plan ||
      plan.hostId !== instance.hostId ||
      plan.definitionId !== instance.definitionId ||
      plan.definitionVersion !== instance.definitionVersion ||
      JSON.stringify(plan.config) !== JSON.stringify(instance.config)
    ) {
      throw new Error("Integration setup plan no longer matches the configured instance.");
    }
    const planRequirements = requirements.filter(
      (requirement) => requirement.setupPlanId === plan.id,
    );
    if (
      planRequirements.length === 0 ||
      planRequirements.some((requirement) => requirement.method === "none_ambient")
    ) {
      throw new Error("Integration does not use a replaceable credential method.");
    }
    const replacementObjective = `Replace credential for integration ${instance.id}`;
    const waiting = options.authorizations.listRequests().find((request) => {
      if (request.state !== "awaiting_user") return false;
      const candidate = options.catalog.getSetupPlan(request.setupPlanId);
      return (
        candidate?.objective === replacementObjective &&
        candidate.definitionId === plan.definitionId &&
        candidate.routeId === plan.routeId &&
        candidate.hostId === plan.hostId &&
        JSON.stringify(candidate.config) === JSON.stringify(plan.config)
      );
    });
    if (waiting) {
      return {
        request: waiting,
        requirements: options.authorizations.listRequirements(waiting.setupPlanId),
      };
    }
    const replacementPlan = options.catalog.proposeSetup({
      objective: replacementObjective,
      definitionId: plan.definitionId,
      instanceLabel: instance.label,
      hostId: plan.hostId,
      routeId: plan.routeId,
      capabilityProfileIds: plan.capabilityProfileIds,
      runtimeAdapters: plan.routeKind === "mcp" ? plan.runtimeAdapters : undefined,
      activationScope: plan.activationScope,
      projectPath: plan.projectPath,
      config: plan.config,
      requestSurface: "control_form",
    });
    return options.authorizations.createRequest(replacementPlan.id);
  };

  const persistAmbientAuthorization = (
    authorizationRequestId: string,
    plan: NonNullable<ReturnType<typeof options.catalog.getSetupPlan>>,
    requirements: IntegrationAuthorizationRequirementRecord[],
    timestamp: string,
    humanCredentialId: string,
  ): FulfillIntegrationAuthorizationResponse => {
    const instanceId = integrationInstanceIdForPlan(plan);
    const allocations = requirements.map((requirement) => ({
      requirement,
      bindingId: randomUUID(),
    }));
    let revokedBindingIds: string[] = [];
    options.db.exec("BEGIN IMMEDIATE");
    try {
      const currentRequest = options.db
        .prepare("SELECT setup_plan_id, state FROM integration_authorization_requests WHERE id = ?")
        .get(authorizationRequestId) as Record<string, unknown> | undefined;
      if (
        !currentRequest ||
        currentRequest.state !== "awaiting_user" ||
        currentRequest.setup_plan_id !== plan.id
      ) {
        throw new Error("Authorization request is no longer awaiting this ambient approval.");
      }
      const existing = options.catalog.getInstance(instanceId);
      if (existing) {
        if (
          existing.definitionId !== plan.definitionId ||
          existing.hostId !== plan.hostId ||
          JSON.stringify(existing.config) !== JSON.stringify(plan.config)
        ) {
          throw new Error("The planned integration instance conflicts with an existing instance.");
        }
      } else {
        options.catalog.createInstance({
          id: instanceId,
          definitionId: plan.definitionId,
          label: plan.instanceLabel,
          hostId: plan.hostId,
          config: plan.config,
        });
      }
      const requirementIds = requirements.map((requirement) => requirement.id);
      if (requirementIds.length > 0) {
        revokedBindingIds = (
          options.db
            .prepare(
              `SELECT id FROM integration_authorization_bindings
               WHERE requirement_id IN (${requirementIds.map(() => "?").join(",")})
                 AND state IN ('pending_verification', 'active', 'invalid', 'needs_reauthentication')`,
            )
            .all(...requirementIds) as Array<{ id: unknown }>
        ).map((row) => String(row.id));
        options.db
          .prepare(
            `UPDATE integration_authorization_bindings
             SET state = 'revoked', updated_at = ?
             WHERE requirement_id IN (${requirementIds.map(() => "?").join(",")})
               AND state IN ('pending_verification', 'active', 'invalid', 'needs_reauthentication')`,
          )
          .run(timestamp, ...requirementIds);
      }
      const insertBinding = options.db.prepare(
        `INSERT INTO integration_authorization_bindings (
          id, integration_instance_id, requirement_id, authorization_profile_id,
          host_id, state, capabilities_json, scopes_json, subject_json,
          secret_ref, issued_at, expires_at, last_verified_at, last_refresh_at,
          reauthentication_reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending_verification', ?, ?, '{}', ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
      );
      const insertUse = options.db.prepare(
        `INSERT INTO integration_setup_plan_binding_uses (
          setup_plan_id, binding_id, authorization_profile_id,
          approved_by_credential_id, created_at
        ) VALUES (?, ?, ?, ?, ?)`,
      );
      for (const allocation of allocations) {
        insertBinding.run(
          allocation.bindingId,
          instanceId,
          allocation.requirement.id,
          allocation.requirement.authorizationProfileId,
          options.hostId,
          JSON.stringify(plan.capabilityProfileIds),
          JSON.stringify(allocation.requirement.scopes),
          `ambient:${allocation.bindingId}`,
          timestamp,
          timestamp,
          timestamp,
        );
        insertUse.run(
          plan.id,
          allocation.bindingId,
          allocation.requirement.authorizationProfileId,
          humanCredentialId,
          timestamp,
        );
      }
      options.db
        .prepare(
          `UPDATE integration_authorization_requests
           SET state = 'fulfilled', updated_at = ?
           WHERE id = ? AND state = 'awaiting_user'`,
        )
        .run(timestamp, authorizationRequestId);
      options.db.exec("COMMIT");
    } catch (error) {
      options.db.exec("ROLLBACK");
      throw error;
    }
    options.authorizations.notifyRequestChanged(authorizationRequestId);
    for (const bindingId of revokedBindingIds) {
      const revoked = getBinding(bindingId);
      if (revoked) options.onBindingStateChanged?.(revoked);
    }
    const bindings = listBindings(instanceId).filter((binding) =>
      allocations.some((allocation) => allocation.bindingId === binding.id),
    );
    for (const binding of bindings) options.onBindingStateChanged?.(binding);
    options.recordAudit?.({
      action: "integration.ambient.approve",
      actorKind: "user",
      actorId: `human-control:${humanCredentialId}`,
      targetHostId: options.hostId,
      outcome: "succeeded",
      policyDecision: "fresh action-bound user presence for an exact ambient root",
      detail: {
        requestId: authorizationRequestId,
        setupPlanId: plan.id,
        instanceId,
        bindingIds: allocations.map((allocation) => allocation.bindingId),
        profileIds: requirements.map((requirement) => requirement.authorizationProfileId),
        routeId: plan.routeId,
        state: "pending_verification",
      },
    });
    return {
      request: options.authorizations.getRequest(authorizationRequestId)!,
      instance: options.catalog.getInstance(instanceId)!,
      bindings,
    };
  };

  const persistOAuth = async (input: {
    authorizationRequestId: string;
    requirementId: string;
    tokens: { access_token: string; refresh_token: string; token_type: string };
    subject: Record<string, string>;
    expiresAt: string;
    humanCredentialId: string;
  }): Promise<FulfillIntegrationAuthorizationResponse> => {
    options.assertLocalWritable("Complete integration OAuth authorization");
    const request = options.authorizations.getRequest(input.authorizationRequestId);
    if (!request || request.state !== "awaiting_user") {
      throw new Error("OAuth authorization request is not awaiting a human.");
    }
    const plan = options.catalog.getSetupPlan(request.setupPlanId);
    if (!plan || plan.hostId !== options.hostId) {
      throw new Error("OAuth setup plan is unavailable on this host.");
    }
    const requirements = options.authorizations
      .listRequirements(plan.id)
      .filter((requirement) => request.requirementIds.includes(requirement.id));
    if (
      requirements.length !== 1 ||
      requirements[0].id !== input.requirementId ||
      requirements[0].method !== "oauth_expiring"
    ) {
      throw new Error("OAuth requirements no longer match the authorization request.");
    }
    if (
      !input.tokens.access_token ||
      !input.tokens.refresh_token ||
      input.tokens.token_type.toLowerCase() !== "bearer" ||
      Object.values(input.tokens).some(
        (value) => typeof value !== "string" || !value || value.length > 128 * 1024,
      ) ||
      Date.parse(input.expiresAt) <= Date.parse(options.now())
    ) {
      throw new Error("OAuth provider returned invalid or already expired tokens.");
    }
    const response = await persistFulfillment(
      input.authorizationRequestId,
      plan,
      requirements,
      { [input.requirementId]: input.tokens },
      options.now(),
      input.humanCredentialId,
    );
    const binding = recordVerification(response.bindings[0].id, {
      state: "active",
      subject: input.subject,
      expiresAt: input.expiresAt,
    });
    return { ...response, bindings: [binding] };
  };

  const persistFulfillment = async (
    authorizationRequestId: string,
    plan: NonNullable<ReturnType<typeof options.catalog.getSetupPlan>>,
    requirements: IntegrationAuthorizationRequirementRecord[],
    fields: IntegrationCredentialRequirements,
    timestamp: string,
    humanCredentialId: string,
    credentialBackendProfileId = options.broker.status().defaultProfileId ?? "device-default",
  ): Promise<FulfillIntegrationAuthorizationResponse> => {
    if (plan.hostId !== options.hostId) {
      throw new Error("Integration credentials can only be fulfilled on their target host.");
    }
    const allocations: Allocation[] = requirements.map((requirement) => ({
      requirement,
      bindingId: randomUUID(),
      secretRef: options.broker.allocateRef(credentialBackendProfileId),
      fields: fields[requirement.id],
    }));
    options.db.exec("BEGIN IMMEDIATE");
    try {
      const insert = options.db.prepare(
        `INSERT INTO credential_broker_entries (
          secret_ref, state, binding_id, created_at, updated_at
        ) VALUES (?, 'staging', ?, ?, ?)`,
      );
      for (const allocation of allocations) {
        insert.run(allocation.secretRef, allocation.bindingId, timestamp, timestamp);
      }
      options.db.exec("COMMIT");
    } catch (error) {
      options.db.exec("ROLLBACK");
      throw error;
    }

    try {
      for (const allocation of allocations) {
        if (Object.values(allocation.fields).some((value) => typeof value !== "string")) {
          if (!options.broker.putInputs)
            throw new Error("This credential backend cannot use existing secret references.");
          await options.broker.putInputs(allocation.secretRef, allocation.fields);
        } else {
          await options.broker.put(allocation.secretRef, allocation.fields as SecretFields);
        }
      }
    } catch (error) {
      await cleanupAllocations(allocations, options);
      throw error;
    }

    const instanceId = integrationInstanceIdForPlan(plan);
    let cleanupOld: Array<{ id: string; secretRef: string }>;
    options.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = options.catalog.getInstance(instanceId);
      if (existing) {
        if (
          existing.definitionId !== plan.definitionId ||
          existing.hostId !== plan.hostId ||
          JSON.stringify(existing.config) !== JSON.stringify(plan.config)
        ) {
          throw new Error("The planned integration instance conflicts with an existing instance.");
        }
      } else {
        options.catalog.createInstance({
          id: instanceId,
          definitionId: plan.definitionId,
          label: plan.instanceLabel,
          hostId: plan.hostId,
          config: plan.config,
        });
      }

      const oldRows = options.db
        .prepare(
          `SELECT id, secret_ref FROM integration_authorization_bindings
           WHERE integration_instance_id = ?
             AND authorization_profile_id IN (${requirements.map(() => "?").join(",")})
             AND state IN ('pending_verification', 'active', 'invalid', 'needs_reauthentication')`,
        )
        .all(
          instanceId,
          ...requirements.map((requirement) => requirement.authorizationProfileId),
        ) as Array<{
        id: string;
        secret_ref: string;
      }>;
      cleanupOld = oldRows.map((row) => ({
        id: String(row.id),
        secretRef: String(row.secret_ref),
      }));
      if (cleanupOld.length > 0) {
        options.db
          .prepare(
            `UPDATE integration_authorization_bindings SET state = 'revoked', updated_at = ?
             WHERE id IN (${cleanupOld.map(() => "?").join(",")})
               AND state IN ('pending_verification', 'active', 'invalid', 'needs_reauthentication')`,
          )
          .run(timestamp, ...cleanupOld.map((binding) => binding.id));
        const markCleanup = options.db.prepare(
          `UPDATE credential_broker_entries
           SET state = 'cleanup_pending', updated_at = ? WHERE secret_ref = ?`,
        );
        for (const old of cleanupOld) markCleanup.run(timestamp, old.secretRef);
      }

      const insertBinding = options.db.prepare(
        `INSERT INTO integration_authorization_bindings (
          id, integration_instance_id, requirement_id, authorization_profile_id,
          host_id, state, capabilities_json, scopes_json, subject_json,
          secret_ref, issued_at, expires_at, last_verified_at, last_refresh_at,
          reauthentication_reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending_verification', ?, ?, '{}', ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
      );
      const activateJournal = options.db.prepare(
        `UPDATE credential_broker_entries
         SET state = 'active', binding_id = ?, updated_at = ? WHERE secret_ref = ?`,
      );
      for (const allocation of allocations) {
        insertBinding.run(
          allocation.bindingId,
          instanceId,
          allocation.requirement.id,
          allocation.requirement.authorizationProfileId,
          options.hostId,
          JSON.stringify(plan.capabilityProfileIds),
          JSON.stringify(allocation.requirement.scopes),
          allocation.secretRef,
          timestamp,
          timestamp,
          timestamp,
        );
        activateJournal.run(allocation.bindingId, timestamp, allocation.secretRef);
        options.db
          .prepare(
            `INSERT INTO integration_setup_plan_binding_uses (
              setup_plan_id, binding_id, authorization_profile_id,
              approved_by_credential_id, created_at
            ) VALUES (?, ?, ?, ?, ?)`,
          )
          .run(
            plan.id,
            allocation.bindingId,
            allocation.requirement.authorizationProfileId,
            humanCredentialId,
            timestamp,
          );
      }
      options.db
        .prepare(
          `UPDATE integration_authorization_requests
           SET state = 'fulfilled', updated_at = ?
           WHERE id = ? AND state = 'awaiting_user'`,
        )
        .run(timestamp, authorizationRequestId);
      options.db.exec("COMMIT");
    } catch (error) {
      options.db.exec("ROLLBACK");
      await cleanupAllocations(allocations, options);
      throw error;
    }

    options.authorizations.notifyRequestChanged(authorizationRequestId);

    for (const old of cleanupOld) {
      const revoked = getBinding(old.id);
      if (revoked) options.onBindingStateChanged?.(revoked);
    }
    await cleanupRefs(
      cleanupOld.map((old) => old.secretRef),
      options,
    );
    options.recordAudit?.({
      action: "integration.binding.fulfill",
      actorKind: "user",
      actorId: `human-control:${humanCredentialId}`,
      targetHostId: options.hostId,
      outcome: "succeeded",
      policyDecision: "fresh action-bound user presence",
      detail: {
        requestId: authorizationRequestId,
        setupPlanId: plan.id,
        instanceId,
        bindingIds: allocations.map((allocation) => allocation.bindingId),
        profileIds: requirements.map((requirement) => requirement.authorizationProfileId),
        routeId: plan.routeId,
        credentialBackendProfileId,
        state: "pending_verification",
      },
    });
    return {
      request: options.authorizations.getRequest(authorizationRequestId)!,
      instance: options.catalog.getInstance(instanceId)!,
      bindings: listBindings(instanceId).filter((binding) =>
        allocations.some((allocation) => allocation.bindingId === binding.id),
      ),
    };
  };

  return {
    brokerStatus: options.broker.status,
    requestCredentialReplacement,
    fulfill,
    approveAmbient,
    persistOAuth,
    getBinding,
    listBindings,
    readBindingSecret,
    recordVerification,
    refreshExpiredBindings,
    revokeBinding,
    reconcileBrokerEntries,
  };
}

export function secretPayloadDigest(
  salt: string,
  requirements: IntegrationCredentialRequirements,
  credentialBackendProfileId = "device-default",
) {
  if (!/^[a-f0-9]{64}$/i.test(salt)) throw new Error("Privileged payload salt is invalid.");
  const canonical = canonicalIntegrationCredentialRequirements(requirements);
  return createHash("sha256")
    .update(salt)
    .update("\0")
    .update(JSON.stringify({ credentialBackendProfileId, requirements: canonical }))
    .digest("hex");
}

function validateFulfillmentFields(
  requirementIds: string[],
  requirements: IntegrationAuthorizationRequirementRecord[],
  input: FulfillIntegrationAuthorizationRequest,
) {
  if (!input || typeof input !== "object" || !/^[a-f0-9]{64}$/i.test(input.actionDigest)) {
    throw new Error("Invalid authorization fulfillment request.");
  }
  if (!input.requirements || typeof input.requirements !== "object") {
    throw new Error("Authorization requirement values are missing.");
  }
  if (requirements.length !== requirementIds.length) {
    throw new Error("Authorization requirements no longer match the request.");
  }
  const suppliedIds = Object.keys(input.requirements).sort();
  if (JSON.stringify(suppliedIds) !== JSON.stringify([...requirementIds].sort())) {
    throw new Error("Authorization requirement values do not exactly match the request.");
  }
  for (const requirement of requirements) {
    const supplied = input.requirements[requirement.id];
    if (!supplied || typeof supplied !== "object" || Array.isArray(supplied)) {
      throw new Error(`Credential fields are missing for ${requirement.authorizationProfileId}.`);
    }
    const expectedFields = requirement.fields.map((field) => field.id).sort();
    if (JSON.stringify(Object.keys(supplied).sort()) !== JSON.stringify(expectedFields)) {
      throw new Error(`Credential fields do not match ${requirement.authorizationProfileId}.`);
    }
    validateCredentialInputs(supplied);
  }
  return input.requirements;
}

async function cleanupAllocations(allocations: Allocation[], options: FulfillmentOptions) {
  await cleanupRefs(
    allocations.map((allocation) => allocation.secretRef),
    options,
  );
}

async function cleanupRefs(secretRefs: string[], options: FulfillmentOptions) {
  let cleaned = 0;
  let retained = 0;
  for (const secretRef of secretRefs) {
    try {
      await options.broker.delete(secretRef);
      options.db
        .prepare("DELETE FROM credential_broker_entries WHERE secret_ref = ?")
        .run(secretRef);
      cleaned += 1;
    } catch {
      options.db
        .prepare(
          `UPDATE credential_broker_entries
           SET state = 'cleanup_pending', updated_at = ? WHERE secret_ref = ?`,
        )
        .run(options.now(), secretRef);
      retained += 1;
    }
  }
  return { cleaned, retained };
}

function publicBinding(row: Record<string, unknown>): IntegrationAuthorizationBindingRecord {
  return {
    id: String(row.id),
    integrationInstanceId: String(row.integration_instance_id),
    requirementId: String(row.requirement_id),
    authorizationProfileId: String(row.authorization_profile_id),
    hostId: String(row.host_id),
    state: String(row.state) as IntegrationAuthorizationBindingRecord["state"],
    capabilities: JSON.parse(String(row.capabilities_json)),
    scopes: JSON.parse(String(row.scopes_json)),
    subject: JSON.parse(String(row.subject_json)),
    issuedAt: row.issued_at ? String(row.issued_at) : undefined,
    expiresAt: row.expires_at ? String(row.expires_at) : undefined,
    lastVerifiedAt: row.last_verified_at ? String(row.last_verified_at) : undefined,
    lastRefreshAt: row.last_refresh_at ? String(row.last_refresh_at) : undefined,
    reauthenticationReason: row.reauthentication_reason
      ? String(row.reauthentication_reason)
      : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
