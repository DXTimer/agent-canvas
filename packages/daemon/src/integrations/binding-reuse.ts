import { createHash } from "node:crypto";
import type {
  IntegrationAuthorizationBindingRecord,
  IntegrationBindingReuseCandidate,
  IntegrationBindingReuseResponse,
  IntegrationDefinitionRecord,
  IntegrationSetupPlanRecord,
} from "@agent-canvas/shared";
import type { ExternalDataAuditRecorder } from "../external-data/audit";
import type { createIntegrationAuthorizations } from "./authorizations";
import type { createIntegrationCatalog } from "./catalog";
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

type ReuseOptions = {
  db: Database;
  hostId: string;
  catalog: ReturnType<typeof createIntegrationCatalog>;
  authorizations: ReturnType<typeof createIntegrationAuthorizations>;
  now: () => string;
  assertLocalWritable: (action: string) => void;
  recordAudit?: ExternalDataAuditRecorder;
};

export function createIntegrationBindingReuse(options: ReuseOptions) {
  const review = (setupPlanId: string) => {
    const plan = requireReusablePlan(options, setupPlanId);
    const definition = options.catalog.getDefinition(plan.definitionId)!;
    const instanceId = integrationInstanceIdForPlan(plan);
    const instance = options.catalog.getInstance(instanceId);
    const candidates: IntegrationBindingReuseCandidate[] = [];
    if (
      instance?.status === "configured" &&
      instance.hostId === plan.hostId &&
      instance.definitionId === plan.definitionId &&
      instance.definitionVersion === plan.definitionVersion &&
      sameJson(instance.config, plan.config)
    ) {
      const rows = options.db
        .prepare(
          `SELECT binding.*, binding_use.setup_plan_id AS source_setup_plan_id
           FROM integration_authorization_bindings binding
           INNER JOIN integration_setup_plan_binding_uses binding_use
             ON binding_use.binding_id = binding.id
            AND binding_use.authorization_profile_id = binding.authorization_profile_id
           WHERE binding.integration_instance_id = ?
             AND binding.host_id = ?
             AND binding.state = 'active'
             AND (binding.expires_at IS NULL OR binding.expires_at > ?)
           ORDER BY binding_use.setup_plan_id, binding.authorization_profile_id, binding.id`,
        )
        .all(instanceId, options.hostId, options.now()) as Record<string, unknown>[];
      const bySourcePlan = new Map<string, Record<string, unknown>[]>();
      for (const row of rows) {
        const sourcePlanId = String(row.source_setup_plan_id);
        bySourcePlan.set(sourcePlanId, [...(bySourcePlan.get(sourcePlanId) ?? []), row]);
      }
      const byBindingSet = new Map<string, IntegrationBindingReuseCandidate>();
      for (const [sourcePlanId, sourceRows] of bySourcePlan) {
        const sourcePlan = options.catalog.getSetupPlan(sourcePlanId);
        if (!sourcePlan || !compatiblePlans(plan, sourcePlan)) continue;
        const candidate = compatibleCandidate(plan, definition, sourcePlanId, sourceRows);
        if (!candidate) continue;
        const key = candidate.bindingIds.join(",");
        const existing = byBindingSet.get(key);
        if (existing) {
          existing.sourceSetupPlanIds = [
            ...new Set([...existing.sourceSetupPlanIds, ...candidate.sourceSetupPlanIds]),
          ].sort();
        } else {
          byBindingSet.set(key, candidate);
        }
      }
      candidates.push(...[...byBindingSet.values()].sort(candidateOrder));
    }
    return {
      setupPlanId: plan.id,
      provider: definition.label,
      integrationLabel: plan.instanceLabel,
      targetHostId: plan.hostId,
      routeId: plan.routeId,
      runtimeAdapters: plan.runtimeAdapters,
      capabilityProfileIds: plan.capabilityProfileIds,
      authorizationProfileIds: plan.authorizationProfileIds,
      candidates,
    };
  };

  const approve = (
    setupPlanId: string,
    bindingIds: string[],
    humanCredentialId: string,
  ): IntegrationBindingReuseResponse => {
    options.assertLocalWritable("Reuse integration authorization binding");
    const selectedIds = normalizedIds(bindingIds);
    const timestamp = options.now();
    let reuseReview: ReturnType<typeof review>;
    let candidate: IntegrationBindingReuseCandidate;
    let cancelledRequestIds: string[];
    let replacedBindingIds: string[] = [];
    options.db.exec("BEGIN IMMEDIATE");
    try {
      reuseReview = review(setupPlanId);
      const selectedCandidate = reuseReview.candidates.find((item) =>
        sameJson(item.bindingIds, selectedIds),
      );
      if (!selectedCandidate) {
        throw new Error("The selected authorization binding is no longer compatible or active.");
      }
      candidate = selectedCandidate;
      const existingIds = (
        options.db
          .prepare(
            `SELECT binding_id FROM integration_setup_plan_binding_uses
             WHERE setup_plan_id = ? ORDER BY binding_id`,
          )
          .all(setupPlanId) as Array<{ binding_id: unknown }>
      ).map((row) => String(row.binding_id));
      if (existingIds.length && !sameJson(existingIds, selectedIds)) {
        const activeExisting = existingIds.some((bindingId) => {
          const binding = getBinding(options.db, bindingId);
          return (
            binding?.state === "active" &&
            (!binding.expiresAt || Date.parse(binding.expiresAt) > Date.parse(timestamp))
          );
        });
        if (activeExisting) {
          throw new Error(
            "The setup plan is already authorized by a different active binding set.",
          );
        }
        replacedBindingIds = existingIds;
        options.db
          .prepare("DELETE FROM integration_setup_plan_binding_uses WHERE setup_plan_id = ?")
          .run(setupPlanId);
      }
      const insert = options.db.prepare(
        `INSERT OR IGNORE INTO integration_setup_plan_binding_uses (
          setup_plan_id, binding_id, authorization_profile_id,
          approved_by_credential_id, created_at
        ) VALUES (?, ?, ?, ?, ?)`,
      );
      for (const bindingId of selectedIds) {
        const binding = getBinding(options.db, bindingId);
        if (!binding || binding.state !== "active" || binding.hostId !== options.hostId) {
          throw new Error("The selected authorization binding became unavailable.");
        }
        insert.run(
          setupPlanId,
          binding.id,
          binding.authorizationProfileId,
          humanCredentialId,
          timestamp,
        );
      }
      cancelledRequestIds = (
        options.db
          .prepare(
            `SELECT id FROM integration_authorization_requests
             WHERE setup_plan_id = ? AND state = 'awaiting_user'`,
          )
          .all(setupPlanId) as Array<{ id: unknown }>
      ).map((row) => String(row.id));
      options.db
        .prepare(
          `UPDATE integration_authorization_requests
           SET state = 'cancelled', cancelled_at = ?, updated_at = ?
           WHERE setup_plan_id = ? AND state = 'awaiting_user'`,
        )
        .run(timestamp, timestamp, setupPlanId);
      options.db.exec("COMMIT");
    } catch (error) {
      options.db.exec("ROLLBACK");
      throw error;
    }
    for (const requestId of cancelledRequestIds) {
      options.authorizations.notifyRequestChanged(requestId);
    }
    options.recordAudit?.({
      action: "integration.binding.reuse",
      actorKind: "user",
      actorId: `human-control:${humanCredentialId}`,
      targetHostId: options.hostId,
      outcome: "succeeded",
      policyDecision: "fresh action-bound approval for compatible binding reuse",
      detail: {
        setupPlanId,
        instanceId: candidate.integrationInstanceId,
        bindingIds: selectedIds,
        sourceSetupPlanIds: candidate.sourceSetupPlanIds,
        replacedBindingIds,
        runtimeAdapters: reuseReview.runtimeAdapters,
        capabilityProfileIds: reuseReview.capabilityProfileIds,
      },
    });
    return {
      review: review(setupPlanId),
      instance: options.catalog.getInstance(candidate.integrationInstanceId)!,
      bindings: selectedIds.map((id) => getBinding(options.db, id)!),
    };
  };

  return { review, approve };
}

export function bindingReusePayloadDigest(salt: string, setupPlanId: string, bindingIds: string[]) {
  if (!/^[a-f0-9]{64}$/i.test(salt)) throw new Error("Privileged payload salt is invalid.");
  return createHash("sha256")
    .update(salt)
    .update("\0")
    .update(JSON.stringify({ bindingIds: normalizedIds(bindingIds), setupPlanId }))
    .digest("hex");
}

function requireReusablePlan(options: ReuseOptions, setupPlanId: string) {
  const plan = options.catalog.getSetupPlan(setupPlanId);
  if (!plan || plan.hostId !== options.hostId) {
    throw new Error("Binding reuse setup plan is unavailable on this host.");
  }
  if (
    plan.blockers.includes("route_not_implemented") ||
    plan.blockers.includes("software_missing")
  ) {
    throw new Error("The selected integration route is not ready for binding reuse.");
  }
  if (!plan.blockers.includes("human_authorization_required")) {
    throw new Error("This setup plan does not require a reusable human authorization.");
  }
  const definition = options.catalog.getDefinition(plan.definitionId);
  if (!definition || definition.version !== plan.definitionVersion) {
    throw new Error("Binding reuse integration definition is unavailable or stale.");
  }
  return plan;
}

function compatiblePlans(target: IntegrationSetupPlanRecord, source: IntegrationSetupPlanRecord) {
  return (
    source.hostId === target.hostId &&
    source.definitionId === target.definitionId &&
    source.definitionVersion === target.definitionVersion &&
    source.routeId === target.routeId &&
    source.routeKind === target.routeKind &&
    sameJson(source.config, target.config) &&
    sameJson(source.routeInventory ?? null, target.routeInventory ?? null)
  );
}

function compatibleCandidate(
  target: IntegrationSetupPlanRecord,
  definition: IntegrationDefinitionRecord,
  sourceSetupPlanId: string,
  rows: Record<string, unknown>[],
): IntegrationBindingReuseCandidate | undefined {
  const requiredProfiles = [...target.authorizationProfileIds].sort();
  const profiles = rows.map((row) => String(row.authorization_profile_id)).sort();
  if (!sameJson(profiles, requiredProfiles) || new Set(profiles).size !== profiles.length) {
    return undefined;
  }
  const requiredCapabilities = new Set(target.capabilityProfileIds);
  for (const row of rows) {
    const capabilities = new Set(JSON.parse(String(row.capabilities_json)) as string[]);
    if ([...requiredCapabilities].some((id) => !capabilities.has(id))) return undefined;
    const profile = definition.authorizationProfiles.find(
      (item) => item.id === String(row.authorization_profile_id),
    );
    if (!profile || !sameJson(JSON.parse(String(row.scopes_json)), profile.scopes))
      return undefined;
  }
  const subject = Object.fromEntries(
    rows.flatMap((row) => {
      const profileId = String(row.authorization_profile_id);
      const values = JSON.parse(String(row.subject_json)) as Record<string, string>;
      return Object.entries(values).map(([key, value]) => [`${profileId}.${key}`, value]);
    }),
  );
  return {
    integrationInstanceId: String(rows[0].integration_instance_id),
    bindingIds: rows.map((row) => String(row.id)).sort(),
    authorizationProfileIds: profiles,
    subject,
    sourceSetupPlanIds: [sourceSetupPlanId],
  };
}

function normalizedIds(ids: string[]) {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 32) {
    throw new Error("A compatible authorization binding selection is required.");
  }
  const normalized = [...new Set(ids)].sort();
  if (
    normalized.length !== ids.length ||
    normalized.some(
      (id) =>
        typeof id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id),
    )
  ) {
    throw new Error("Authorization binding selection is invalid.");
  }
  return normalized;
}

function sameJson(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function candidateOrder(
  left: IntegrationBindingReuseCandidate,
  right: IntegrationBindingReuseCandidate,
) {
  return left.bindingIds.join(",").localeCompare(right.bindingIds.join(","));
}

function getBinding(db: Database, id: string): IntegrationAuthorizationBindingRecord | undefined {
  const row = db
    .prepare("SELECT * FROM integration_authorization_bindings WHERE id = ?")
    .get(id) as Record<string, unknown> | undefined;
  if (!row) return undefined;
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
