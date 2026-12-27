import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataAudit } from "../external-data/audit";
import { createIntegrationAuthorizations } from "./authorizations";
import { bindingReusePayloadDigest, createIntegrationBindingReuse } from "./binding-reuse";
import { createIntegrationCatalog } from "./catalog";

const NOW = "2026-07-18T12:00:00.000Z";
const BINDING_ID = "11111111-1111-4111-8111-111111111111";

function harness() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const catalog = createIntegrationCatalog({
    db,
    hostId: "host-1",
    now: () => NOW,
    assertLocalWritable: () => undefined,
    inspectMcpBridge: (command) => ({
      command,
      executablePath: "/opt/agent-canvas/agent-canvas-daemon",
      sha256: "a".repeat(64),
      version: "test",
    }),
  });
  const authorizations = createIntegrationAuthorizations({
    db,
    catalog,
    now: () => NOW,
    assertLocalWritable: () => undefined,
  });
  const sourcePlan = catalog.proposeSetup({
    objective: "Use PostgreSQL from Claude",
    definitionId: "postgresql",
    instanceLabel: "Shared reports",
    routeId: "mcp-postgresql",
    runtimeAdapters: ["claude"],
    capabilityProfileIds: ["read-query"],
    config: { host: "db.internal", database: "reports" },
    requestSurface: "agent_mcp_api",
  });
  const sourceRequirement = authorizations.createRequest(sourcePlan.id).requirements[0];
  const instance = catalog.createInstance({
    definitionId: sourcePlan.definitionId,
    label: sourcePlan.instanceLabel,
    config: sourcePlan.config,
  });
  db.prepare(
    `INSERT INTO integration_authorization_bindings (
      id, integration_instance_id, requirement_id, authorization_profile_id,
      host_id, state, capabilities_json, scopes_json, subject_json, secret_ref,
      issued_at, created_at, updated_at
    ) VALUES (?, ?, ?, 'database-readonly', 'host-1', 'active',
      '["read-query"]', '[]', '{"database":"reports"}', 'keychain:shared', ?, ?, ?)`,
  ).run(BINDING_ID, instance.id, sourceRequirement.id, NOW, NOW, NOW);
  db.prepare(
    `INSERT INTO integration_setup_plan_binding_uses (
      setup_plan_id, binding_id, authorization_profile_id,
      approved_by_credential_id, created_at
    ) VALUES (?, ?, 'database-readonly', 'source-human', ?)`,
  ).run(sourcePlan.id, BINDING_ID, NOW);
  const targetPlan = catalog.proposeSetup({
    objective: "Use the same PostgreSQL source from Codex",
    definitionId: "postgresql",
    instanceLabel: "Shared reports",
    routeId: "mcp-postgresql",
    runtimeAdapters: ["codex"],
    capabilityProfileIds: ["read-query"],
    config: sourcePlan.config,
    requestSurface: "control_form",
  });
  const targetRequest = authorizations.createRequest(targetPlan.id).request;
  const audits: Array<Record<string, unknown>> = [];
  const audit = createExternalDataAudit({ db, hostId: "host-1", now: () => NOW });
  const bindingReuse = createIntegrationBindingReuse({
    db,
    hostId: "host-1",
    catalog,
    authorizations,
    now: () => NOW,
    assertLocalWritable: () => undefined,
    recordAudit: (input) => {
      const recorded = audit.record(input);
      audits.push(recorded as unknown as Record<string, unknown>);
      return recorded;
    },
  });
  return {
    db,
    catalog,
    authorizations,
    bindingReuse,
    sourcePlan,
    targetPlan,
    targetRequest,
    instance,
    audits,
  };
}

describe("integration binding reuse", () => {
  test("reuses one active host binding across explicitly different adapters without copying it", () => {
    const {
      db,
      authorizations,
      bindingReuse,
      sourcePlan,
      targetPlan,
      targetRequest,
      instance,
      audits,
    } = harness();
    const review = bindingReuse.review(targetPlan.id);
    expect(review.runtimeAdapters).toEqual(["codex"]);
    expect(review.candidates).toEqual([
      expect.objectContaining({
        integrationInstanceId: instance.id,
        bindingIds: [BINDING_ID],
        sourceSetupPlanIds: [sourcePlan.id],
      }),
    ]);

    const approved = bindingReuse.approve(targetPlan.id, [BINDING_ID], "touch-id-credential");
    expect(approved.instance.id).toBe(instance.id);
    expect(approved.bindings.map((binding) => binding.id)).toEqual([BINDING_ID]);
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM integration_authorization_bindings").get(),
    ).toEqual({ count: 1 });
    expect(
      db
        .prepare(
          `SELECT approved_by_credential_id FROM integration_setup_plan_binding_uses
           WHERE setup_plan_id = ? AND binding_id = ?`,
        )
        .get(targetPlan.id, BINDING_ID),
    ).toEqual({ approved_by_credential_id: "touch-id-credential" });
    expect(authorizations.getRequest(targetRequest.id)?.state).toBe("cancelled");
    expect(audits).toEqual([
      expect.objectContaining({
        action: "integration.binding.reuse",
        outcome: "succeeded",
        actorId: "human-control:touch-id-credential",
      }),
    ]);
    expect(JSON.stringify(audits)).not.toContain("keychain:shared");
  });

  test("rejects stale, revoked, capability-incompatible, and changed-config candidates", () => {
    const { db, bindingReuse, catalog, targetPlan } = harness();
    db.prepare("UPDATE integration_authorization_bindings SET expires_at = ? WHERE id = ?").run(
      "2026-07-18T11:59:59.000Z",
      BINDING_ID,
    );
    expect(bindingReuse.review(targetPlan.id).candidates).toEqual([]);

    db.prepare(
      "UPDATE integration_authorization_bindings SET expires_at = NULL, state = 'revoked' WHERE id = ?",
    ).run(BINDING_ID);
    expect(bindingReuse.review(targetPlan.id).candidates).toEqual([]);

    db.prepare(
      `UPDATE integration_authorization_bindings
       SET state = 'active', capabilities_json = '[]' WHERE id = ?`,
    ).run(BINDING_ID);
    expect(bindingReuse.review(targetPlan.id).candidates).toEqual([]);

    db.prepare(
      `UPDATE integration_authorization_bindings
       SET capabilities_json = '["read-query"]' WHERE id = ?`,
    ).run(BINDING_ID);
    const changedConfigPlan = catalog.proposeSetup({
      objective: "Read a different database",
      definitionId: "postgresql",
      instanceLabel: "Shared reports",
      routeId: "mcp-postgresql",
      runtimeAdapters: ["codex"],
      capabilityProfileIds: ["read-query"],
      config: { host: "db.internal", database: "other" },
      requestSurface: "control_form",
    });
    expect(bindingReuse.review(changedConfigPlan.id).candidates).toEqual([]);
  });

  test("binds approval to the exact selected candidate and digest", () => {
    const { bindingReuse, targetPlan } = harness();
    expect(() =>
      bindingReuse.approve(targetPlan.id, ["33333333-3333-4333-8333-333333333333"], "human"),
    ).toThrow("no longer compatible");
    const salt = "a".repeat(64);
    expect(bindingReusePayloadDigest(salt, targetPlan.id, [BINDING_ID])).toHaveLength(64);
    expect(() => bindingReusePayloadDigest("bad", targetPlan.id, [BINDING_ID])).toThrow(
      "salt is invalid",
    );
  });

  test("replaces a revoked reused binding after fresh approval but never switches an active set", () => {
    const { db, catalog, authorizations, bindingReuse, sourcePlan, targetPlan } = harness();
    bindingReuse.approve(targetPlan.id, [BINDING_ID], "first-touch-id");
    const replacementSourcePlan = catalog.proposeSetup({
      objective: "Rotate the credential for Claude",
      definitionId: "postgresql",
      instanceLabel: "Shared reports",
      routeId: "mcp-postgresql",
      runtimeAdapters: ["claude"],
      capabilityProfileIds: ["read-query"],
      config: sourcePlan.config,
      requestSurface: "agent_mcp_api",
    });
    const replacementRequirement = authorizations.createRequest(replacementSourcePlan.id)
      .requirements[0];
    const replacementBindingId = "22222222-2222-4222-8222-222222222222";
    db.prepare(
      `INSERT INTO integration_authorization_bindings (
        id, integration_instance_id, requirement_id, authorization_profile_id,
        host_id, state, capabilities_json, scopes_json, subject_json, secret_ref,
        issued_at, created_at, updated_at
      ) SELECT ?, integration_instance_id, ?, authorization_profile_id,
        host_id, 'active', capabilities_json, scopes_json, subject_json,
        'keychain:rotated', ?, ?, ?
        FROM integration_authorization_bindings WHERE id = ?`,
    ).run(replacementBindingId, replacementRequirement.id, NOW, NOW, NOW, BINDING_ID);
    db.prepare(
      `INSERT INTO integration_setup_plan_binding_uses (
        setup_plan_id, binding_id, authorization_profile_id,
        approved_by_credential_id, created_at
      ) VALUES (?, ?, 'database-readonly', 'rotation-human', ?)`,
    ).run(replacementSourcePlan.id, replacementBindingId, NOW);

    expect(() =>
      bindingReuse.approve(targetPlan.id, [replacementBindingId], "second-touch-id"),
    ).toThrow("different active binding set");
    db.prepare("UPDATE integration_authorization_bindings SET state = 'revoked' WHERE id = ?").run(
      BINDING_ID,
    );
    bindingReuse.approve(targetPlan.id, [replacementBindingId], "second-touch-id");
    expect(
      db
        .prepare(
          `SELECT binding_id, approved_by_credential_id
           FROM integration_setup_plan_binding_uses WHERE setup_plan_id = ?`,
        )
        .all(targetPlan.id),
    ).toEqual([
      {
        binding_id: replacementBindingId,
        approved_by_credential_id: "second-touch-id",
      },
    ]);
  });
});
