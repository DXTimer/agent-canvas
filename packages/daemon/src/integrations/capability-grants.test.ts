import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { SessionRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createIntegrationAuthorizations } from "./authorizations";
import { createContextCapabilityGrants } from "./capability-grants";
import { createIntegrationCatalog } from "./catalog";

const START = "2026-07-18T12:00:00.000Z";

function harness(
  runtimeAdapters?: Array<"claude" | "codex">,
  routeId: "mcp-postgresql" | "native-postgresql" = "mcp-postgresql",
) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let timestamp = START;
  const now = () => timestamp;
  const catalog = createIntegrationCatalog({
    db,
    hostId: "host-1",
    now,
    assertLocalWritable: () => undefined,
    inspectMcpBridge: (command) => ({
      command,
      executablePath: "/opt/agent-canvas/agent-canvas-daemon",
      sha256: "d".repeat(64),
      version: "test",
    }),
  });
  const authorizations = createIntegrationAuthorizations({
    db,
    catalog,
    now,
    assertLocalWritable: () => undefined,
  });
  const plan = catalog.proposeSetup({
    objective: "Session-scoped live reporting",
    definitionId: "postgresql",
    instanceLabel: "Reports MCP",
    routeId,
    runtimeAdapters,
    capabilityProfileIds: ["read-query"],
    config: { host: "db.internal", database: "reports" },
    requestSurface: "agent_mcp_api",
  });
  const requirement = authorizations.createRequest(plan.id).requirements[0];
  const instance = catalog.createInstance({
    definitionId: "postgresql",
    label: "Reports MCP",
    config: plan.config,
  });
  db.prepare(
    `INSERT INTO integration_authorization_bindings (
      id, integration_instance_id, requirement_id, authorization_profile_id,
      host_id, state, capabilities_json, scopes_json, subject_json, secret_ref,
      issued_at, created_at, updated_at
    ) VALUES ('binding-1', ?, ?, 'database-readonly', 'host-1', 'active',
      '["read-query"]', '[]', '{}', 'keychain:test', ?, ?, ?)`,
  ).run(instance.id, requirement.id, START, START, START);
  db.prepare(
    `INSERT INTO integration_setup_plan_binding_uses (
      setup_plan_id, binding_id, authorization_profile_id,
      approved_by_credential_id, created_at
    ) VALUES (?, 'binding-1', 'database-readonly', 'test-human', ?)`,
  ).run(plan.id, START);
  const session: SessionRecord = {
    id: "session-1",
    hostId: "host-1",
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "running",
    title: "Live report",
    prompt: "Inspect reports",
    createdAt: START,
    updatedAt: START,
  };
  db.prepare(
    `INSERT INTO sessions (
      id, host_id, context_id, runtime_adapter, status, title, prompt, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    session.id,
    session.hostId,
    session.contextId,
    session.runtimeAdapter,
    session.status,
    session.title,
    session.prompt,
    session.createdAt,
    session.updatedAt,
  );
  const grants = createContextCapabilityGrants({ db, hostId: "host-1", catalog, now });
  return {
    db,
    catalog,
    grants,
    instance,
    plan,
    session,
    setNow: (value: string) => (timestamp = value),
  };
}

describe("session capability grants", () => {
  test("lists only runtime-compatible capabilities backed by current authorization", () => {
    const { db, grants, instance, plan, setNow } = harness(["codex"]);
    expect(grants.listEligibleForRuntime("codex-cli")).toEqual([
      {
        hostId: "host-1",
        request: {
          integrationInstanceId: instance.id,
          capabilityProfileIds: ["read-query"],
          setupPlanId: plan.id,
        },
      },
    ]);
    expect(grants.listEligibleForRuntime("claude-code")).toEqual([]);

    db.prepare("UPDATE integration_authorization_bindings SET expires_at = ? WHERE id = ?").run(
      "2026-07-18T12:01:00.000Z",
      "binding-1",
    );
    setNow("2026-07-18T12:02:00.000Z");
    expect(grants.listEligibleForRuntime("codex-cli")).toEqual([]);
  });

  test("stores only a digest and authorizes the exact session, instance, profile, and operation", () => {
    const { db, grants, instance, plan, session } = harness();
    const issued = grants.issueForSession(session, "live", {
      integrationInstanceId: instance.id,
      capabilityProfileIds: ["read-query"],
      operations: ["read"],
    });
    const stored = db.prepare("SELECT * FROM context_capability_grants").get() as Record<
      string,
      unknown
    >;
    expect(JSON.stringify(stored)).not.toContain(issued.token);
    expect(String(stored.token_digest)).toHaveLength(64);
    expect(
      grants.authorize(issued.token, {
        integrationInstanceId: instance.id,
        capabilityProfileId: "read-query",
        operation: "read",
      }),
    ).toEqual({ grantId: issued.grant.id, sessionId: session.id, setupPlanId: plan.id });
    expect(() =>
      grants.authorize(issued.token, {
        integrationInstanceId: instance.id,
        capabilityProfileId: "read-query",
        operation: "capture",
      }),
    ).toThrow("does not authorize");
  });

  test("expires, revokes, and stops grants with their owning session", () => {
    const { db, grants, instance, session, setNow } = harness();
    const expiring = grants.issueForSession(session, "hybrid", {
      integrationInstanceId: instance.id,
      capabilityProfileIds: ["read-query"],
      ttlSeconds: 60,
    });
    setNow("2026-07-18T12:01:01.000Z");
    expect(() =>
      grants.authorize(expiring.token, {
        integrationInstanceId: instance.id,
        capabilityProfileId: "read-query",
        operation: "read",
      }),
    ).toThrow("expired");

    setNow("2026-07-18T12:02:00.000Z");
    const revoked = grants.issueForSession(session, "live", {
      integrationInstanceId: instance.id,
      capabilityProfileIds: ["read-query"],
    });
    grants.revokeSession(session.id);
    expect(() =>
      grants.authorize(revoked.token, {
        integrationInstanceId: instance.id,
        capabilityProfileId: "read-query",
        operation: "read",
      }),
    ).toThrow("unavailable or revoked");

    const stopped = grants.issueForSession(session, "live", {
      integrationInstanceId: instance.id,
      capabilityProfileIds: ["read-query"],
    });
    db.prepare("UPDATE sessions SET status = 'stopped' WHERE id = ?").run(session.id);
    expect(() =>
      grants.authorize(stopped.token, {
        integrationInstanceId: instance.id,
        capabilityProfileId: "read-query",
        operation: "read",
      }),
    ).toThrow("unavailable or revoked");
  });

  test("rejects live requests in pinned mode or without an active authorized plan", () => {
    const { db, grants, instance, session } = harness();
    expect(() =>
      grants.issueForSession(session, "pinned", {
        integrationInstanceId: instance.id,
        capabilityProfileIds: ["read-query"],
      }),
    ).toThrow("live or hybrid");
    db.prepare("UPDATE integration_authorization_bindings SET state = 'revoked'").run();
    expect(() =>
      grants.issueForSession(session, "live", {
        integrationInstanceId: instance.id,
        capabilityProfileIds: ["read-query"],
      }),
    ).toThrow("No active integration authorization");
  });

  test("accepts only resource scopes enforced by the selected connector", () => {
    const { grants, instance, session } = harness();
    expect(
      grants.issueForSession(session, "live", {
        integrationInstanceId: instance.id,
        capabilityProfileIds: ["read-query"],
        resourceScope: { database: "reports" },
      }).grant.resourceScope,
    ).toEqual({ database: "reports" });
    expect(() =>
      grants.issueForSession(session, "live", {
        integrationInstanceId: instance.id,
        capabilityProfileIds: ["read-query"],
        resourceScope: { schema: "public" },
      }),
    ).toThrow("not enforceable");
  });

  test("binds Better Stack live scope to the exact configured team", () => {
    const { db, catalog, grants, session } = harness();
    const authorizations = createIntegrationAuthorizations({
      db,
      catalog,
      now: () => START,
      assertLocalWritable: () => undefined,
    });
    const plan = catalog.proposeSetup({
      objective: "Capture one team's uptime context",
      definitionId: "better-stack",
      instanceLabel: "Product uptime",
      routeId: "mcp-better-stack-uptime",
      runtimeAdapters: ["codex"],
      capabilityProfileIds: ["read-uptime"],
      config: { teamName: "Product" },
      requestSurface: "agent_mcp_api",
    });
    const requirement = authorizations.createRequest(plan.id).requirements[0];
    const instance = catalog.createInstance({
      definitionId: "better-stack",
      label: "Product uptime",
      config: plan.config,
    });
    db.prepare(
      `INSERT INTO integration_authorization_bindings (
        id, integration_instance_id, requirement_id, authorization_profile_id,
        host_id, state, capabilities_json, scopes_json, subject_json, secret_ref,
        issued_at, created_at, updated_at
      ) VALUES ('binding-uptime', ?, ?, 'team-uptime-token', 'host-1', 'active',
        '["read-uptime"]', '["team:Product"]', '{}', 'keychain:uptime', ?, ?, ?)`,
    ).run(instance.id, requirement.id, START, START, START);
    db.prepare(
      `INSERT INTO integration_setup_plan_binding_uses (
        setup_plan_id, binding_id, authorization_profile_id,
        approved_by_credential_id, created_at
      ) VALUES (?, 'binding-uptime', 'team-uptime-token', 'test-human', ?)`,
    ).run(plan.id, START);

    expect(
      grants.issueForSession(session, "live", {
        integrationInstanceId: instance.id,
        capabilityProfileIds: ["read-uptime"],
        setupPlanId: plan.id,
        resourceScope: { team: "Product" },
      }).grant.resourceScope,
    ).toEqual({ team: "Product" });
    expect(() =>
      grants.issueForSession(session, "live", {
        integrationInstanceId: instance.id,
        capabilityProfileIds: ["read-uptime"],
        setupPlanId: plan.id,
        resourceScope: { team: "Another team" },
      }),
    ).toThrow("does not match the configured team");
    expect(() =>
      grants.issueForSession(session, "live", {
        integrationInstanceId: instance.id,
        capabilityProfileIds: ["read-uptime"],
        setupPlanId: plan.id,
        resourceScope: { team: "Product", resource: "monitors" },
      }),
    ).toThrow("not enforceable");
  });

  test("pins exact reproduction to the requested active setup plan", () => {
    const { grants, instance, plan, session } = harness();
    expect(
      grants.issueForSession(session, "live", {
        integrationInstanceId: instance.id,
        capabilityProfileIds: ["read-query"],
        setupPlanId: plan.id,
      }).grant.setupPlanId,
    ).toBe(plan.id);
    expect(() =>
      grants.issueForSession(session, "live", {
        integrationInstanceId: instance.id,
        capabilityProfileIds: ["read-query"],
        setupPlanId: "different-plan",
      }),
    ).toThrow("No active integration authorization");
  });

  test("automatically prefers an authorized MCP route while retaining exact route overrides", () => {
    const { db, catalog, grants, instance, plan, session } = harness(["codex"]);
    const nativePlan = catalog.proposeSetup({
      objective: "Also authorize native capture",
      definitionId: "postgresql",
      instanceLabel: "Reports MCP",
      routeId: "native-postgresql",
      capabilityProfileIds: ["read-query"],
      config: plan.config,
      requestSurface: "control_form",
    });
    db.prepare(
      `INSERT INTO integration_setup_plan_binding_uses (
        setup_plan_id, binding_id, authorization_profile_id,
        approved_by_credential_id, created_at
      ) VALUES (?, 'binding-1', 'database-readonly', 'touch-id-credential', ?)`,
    ).run(nativePlan.id, START);

    expect(
      grants.issueForSession(session, "live", {
        integrationInstanceId: instance.id,
        capabilityProfileIds: ["read-query"],
        operations: ["read"],
      }).grant.setupPlanId,
    ).toBe(plan.id);
    expect(
      grants.issueForSession(session, "live", {
        integrationInstanceId: instance.id,
        capabilityProfileIds: ["read-query"],
        setupPlanId: nativePlan.id,
        operations: ["read"],
      }).grant.setupPlanId,
    ).toBe(nativePlan.id);
  });

  test("denies an unapproved adapter and accepts the same binding only through its reused plan", () => {
    const { db, catalog, grants, instance, plan, session } = harness(["claude"]);
    expect(() =>
      grants.issueForSession(session, "live", {
        integrationInstanceId: instance.id,
        capabilityProfileIds: ["read-query"],
        setupPlanId: plan.id,
      }),
    ).toThrow("No active integration authorization");

    const codexPlan = catalog.proposeSetup({
      objective: "Authorize this source for Codex",
      definitionId: "postgresql",
      instanceLabel: "Reports MCP",
      routeId: "mcp-postgresql",
      runtimeAdapters: ["codex"],
      capabilityProfileIds: ["read-query"],
      config: plan.config,
      requestSurface: "control_form",
    });
    db.prepare(
      `INSERT INTO integration_setup_plan_binding_uses (
        setup_plan_id, binding_id, authorization_profile_id,
        approved_by_credential_id, created_at
      ) VALUES (?, 'binding-1', 'database-readonly', 'touch-id-credential', ?)`,
    ).run(codexPlan.id, START);

    const issued = grants.issueForSession(session, "live", {
      integrationInstanceId: instance.id,
      capabilityProfileIds: ["read-query"],
      setupPlanId: codexPlan.id,
    });
    expect(issued.grant.setupPlanId).toBe(codexPlan.id);
  });

  test("issues native grants without publishing a provider MCP and authorizes by agent session", () => {
    const { grants, instance, plan, session } = harness(undefined, "native-postgresql");
    const issued = grants.issueForSession(session, "live", {
      integrationInstanceId: instance.id,
      capabilityProfileIds: ["read-query"],
      operations: ["capture"],
    });
    expect(issued.grant.routeKind).toBe("native");
    expect(issued.libraryMcpDefinitionId).toBeUndefined();
    expect(
      grants.authorizeSession(session.id, {
        integrationInstanceId: instance.id,
        capabilityProfileId: "read-query",
        operation: "capture",
      }),
    ).toEqual({ grantId: issued.grant.id, sessionId: session.id, setupPlanId: plan.id });
    expect(() =>
      grants.authorizeSession(session.id, {
        integrationInstanceId: instance.id,
        capabilityProfileId: "read-query",
        operation: "discover",
      }),
    ).toThrow("no active live-context grant");
  });
});
