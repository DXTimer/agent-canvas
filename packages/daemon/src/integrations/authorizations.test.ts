import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { initializeDaemonDatabase } from "../db/schema";
import { createIntegrationCatalog } from "./catalog";
import { createIntegrationAuthorizations } from "./authorizations";

function harness(at = "2026-07-17T12:00:00.000Z", ttl = 60_000) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let currentTime = at;
  const catalog = createIntegrationCatalog({
    db,
    hostId: "host-1",
    now: () => currentTime,
    assertLocalWritable: () => undefined,
  });
  const authorizations = createIntegrationAuthorizations({
    db,
    catalog,
    now: () => currentTime,
    assertLocalWritable: () => undefined,
    requestTtlMs: ttl,
  });
  return {
    db,
    catalog,
    authorizations,
    setTime(value: string) {
      currentTime = value;
    },
  };
}

function postgresPlan(catalog: ReturnType<typeof createIntegrationCatalog>) {
  return catalog.proposeSetup({
    objective: "Capture a bounded report",
    definitionId: "postgresql",
    instanceLabel: "Reports DB",
    capabilityProfileIds: ["read-query"],
    config: { host: "db.internal", database: "reports" },
    requestSurface: "agent_mcp_api",
  });
}

describe("integration authorization requests", () => {
  test("materializes safe requirements and an awaiting-user request", () => {
    const { catalog, authorizations, db } = harness();
    const plan = postgresPlan(catalog);
    const result = authorizations.createRequest(plan.id);

    expect(result.request).toMatchObject({
      setupPlanId: plan.id,
      requestSurface: "agent_mcp_api",
      state: "awaiting_user",
      expiresAt: "2026-07-17T12:01:00.000Z",
    });
    expect(result.requirements).toEqual([
      {
        id: result.request.requirementIds[0],
        setupPlanId: plan.id,
        authorizationProfileId: "database-readonly",
        method: "static_secret",
        risk: "task_scoped",
        fields: [
          { id: "username", label: "Username", secret: true },
          { id: "password", label: "Password", secret: true },
        ],
        scopes: [],
        hostId: "host-1",
        createdAt: "2026-07-17T12:00:00.000Z",
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("must-not-leak");
    expect(
      Number(
        (
          db.prepare("SELECT COUNT(*) AS count FROM integration_authorization_bindings").get() as {
            count: number;
          }
        ).count,
      ),
    ).toBe(0);
  });

  test("is idempotent while awaiting the human and creates no fulfillment authority", () => {
    const { catalog, authorizations } = harness();
    const plan = postgresPlan(catalog);
    const first = authorizations.createRequest(plan.id);
    const second = authorizations.createRequest(plan.id);

    expect(second).toEqual(first);
    expect(authorizations.listRequests()).toHaveLength(1);
  });

  test("lets only the human CLI requester cancel with its unguessable ownership handle", () => {
    const state = harness();
    const plan = state.catalog.proposeSetup({
      objective: "Capture a bounded report",
      definitionId: "postgresql",
      instanceLabel: "CLI reports DB",
      capabilityProfileIds: ["read-query"],
      config: { host: "db.internal", database: "reports" },
      requestSurface: "human_cli",
    });
    const handle = "a".repeat(43);
    const digest = new Bun.CryptoHasher("sha256").update(handle).digest("hex");
    const created = state.authorizations.createRequest(plan.id, { cancelHandleDigest: digest });

    expect(created.cancelHandleAccepted).toBe(true);
    expect(() => state.authorizations.cancelRequest(created.request.id, "b".repeat(43))).toThrow(
      "cannot be cancelled with this handle",
    );
    expect(state.authorizations.getRequest(created.request.id)?.state).toBe("awaiting_user");
    expect(state.authorizations.cancelRequest(created.request.id, handle)).toMatchObject({
      id: created.request.id,
      state: "cancelled",
      cancelledAt: "2026-07-17T12:00:00.000Z",
    });
  });

  test("does not attach a CLI cancellation handle to a control-form request", () => {
    const state = harness();
    const plan = state.catalog.proposeSetup({
      objective: "Capture a bounded report",
      definitionId: "postgresql",
      instanceLabel: "Control reports DB",
      capabilityProfileIds: ["read-query"],
      config: { host: "db.internal", database: "reports" },
      requestSurface: "control_form",
    });
    const handle = "a".repeat(43);
    const digest = new Bun.CryptoHasher("sha256").update(handle).digest("hex");
    const created = state.authorizations.createRequest(plan.id, { cancelHandleDigest: digest });

    expect(created.cancelHandleAccepted).toBe(false);
    expect(() => state.authorizations.cancelRequest(created.request.id, handle)).toThrow(
      "cannot be cancelled with this handle",
    );
    expect(state.authorizations.getRequest(created.request.id)?.state).toBe("awaiting_user");
  });

  test("expires an unfulfilled request without creating a binding", () => {
    const state = harness();
    const plan = postgresPlan(state.catalog);
    const created = state.authorizations.createRequest(plan.id);
    state.setTime("2026-07-17T12:02:00.000Z");

    expect(state.authorizations.getRequest(created.request.id)?.state).toBe("expired");
    expect(
      state.db.prepare("SELECT COUNT(*) AS count FROM integration_authorization_bindings").get(),
    ).toEqual({ count: 0 });
  });

  test("creates a credential-free human approval request for an ambient filesystem plan", () => {
    const { catalog, authorizations } = harness();
    const plan = catalog.proposeSetup({
      objective: "Capture approved files",
      definitionId: "local-files",
      instanceLabel: "Project files",
      capabilityProfileIds: ["capture"],
      config: { rootPath: "/workspace" },
      requestSurface: "agent_mcp_api",
    });

    const result = authorizations.createRequest(plan.id);
    expect(result.request.state).toBe("awaiting_user");
    expect(result.requirements).toEqual([
      expect.objectContaining({
        authorizationProfileId: "ambient-filesystem",
        method: "none_ambient",
        fields: [],
      }),
    ]);
  });
});
