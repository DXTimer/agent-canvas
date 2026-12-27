import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { CaptureSourceResponse, SessionRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createIntegrationAuthorizations } from "./authorizations";
import { createAgentSourceOrchestration } from "./agent-source-orchestration";
import { createContextCapabilityGrants } from "./capability-grants";
import { createIntegrationCatalog } from "./catalog";

const AT = "2026-07-18T20:00:00.000Z";

function harness(routeId: "native-postgresql" | "psql-cli" = "native-postgresql") {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const catalog = createIntegrationCatalog({
    db,
    hostId: "host-1",
    now: () => AT,
    assertLocalWritable: () => undefined,
    inspectManagedCli: (command) => ({
      command,
      executablePath: "/opt/homebrew/bin/psql",
      sha256: "b".repeat(64),
      version: "psql 18.0",
    }),
  });
  const authorizations = createIntegrationAuthorizations({
    db,
    catalog,
    now: () => AT,
    assertLocalWritable: () => undefined,
  });
  const plan = catalog.proposeSetup({
    objective: "Native agent capture",
    definitionId: "postgresql",
    instanceLabel: "Native reports",
    routeId,
    runtimeAdapters: ["codex"],
    capabilityProfileIds: ["read-query"],
    config: { host: "db.internal", port: 5432, database: "reports", sslMode: "require" },
    requestSurface: "agent_mcp_api",
  });
  const requirement = authorizations.createRequest(plan.id).requirements[0];
  const instance = catalog.createInstance({
    definitionId: "postgresql",
    label: "Native reports",
    config: plan.config,
  });
  db.prepare(
    `INSERT INTO integration_authorization_bindings (
       id, integration_instance_id, requirement_id, authorization_profile_id,
       host_id, state, capabilities_json, scopes_json, subject_json, secret_ref,
       issued_at, created_at, updated_at
     ) VALUES ('binding-native', ?, ?, 'database-readonly', 'host-1', 'active',
       '["read-query"]', '[]', '{}', 'keychain:native', ?, ?, ?)`,
  ).run(instance.id, requirement.id, AT, AT, AT);
  db.prepare(
    `INSERT INTO integration_setup_plan_binding_uses (
       setup_plan_id, binding_id, authorization_profile_id,
       approved_by_credential_id, created_at
     ) VALUES (?, 'binding-native', 'database-readonly', 'touch-id-test', ?)`,
  ).run(plan.id, AT);
  db.prepare(
    `INSERT INTO data_connections (
       id, kind, label, connector_host_id, non_secret_config_json,
       credential_binding_ref, sync_policy_json, status,
       last_checked_at, created_at, updated_at
     ) VALUES (?, 'postgresql', 'Native reports', 'host-1', ?,
       'integration-binding:binding-native', ?, 'active', ?, ?, ?)`,
  ).run(
    instance.id,
    JSON.stringify({
      host: "db.internal",
      port: 5432,
      database: "reports",
      username: "reader",
      tls: true,
      ...(routeId === "psql-cli"
        ? {
            integrationAccessRoute: "managed_cli",
            integrationRouteInventory: plan.routeInventory,
            integrationSetupPlanId: plan.id,
          }
        : {}),
    }),
    JSON.stringify({ _integrationInstanceId: instance.id }),
    AT,
    AT,
    AT,
  );
  const session = {
    id: "session-native",
    hostId: "host-1",
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "running",
    title: "Native source agent",
    prompt: "Capture reports",
    createdAt: AT,
    updatedAt: AT,
  } satisfies SessionRecord;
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
  const grants = createContextCapabilityGrants({ db, hostId: "host-1", catalog, now: () => AT });
  grants.issueForSession(session, "live", {
    integrationInstanceId: instance.id,
    capabilityProfileIds: ["read-query"],
    operations: ["capture"],
  });
  const calls: unknown[] = [];
  const routes: unknown[] = [];
  const sourceItems = new Map<string, import("@agent-canvas/shared").SourceItemRecord>();
  const sourceRevisions = new Map<string, import("@agent-canvas/shared").SourceRevisionRecord>();
  const writeGrantRequests: unknown[] = [];
  const captured = {
    item: { id: "source-native", title: "Native capture" },
    revision: { id: "revision-native", contentHash: "a".repeat(64), capturedAt: AT },
    blobs: [],
  } as unknown as CaptureSourceResponse;
  const orchestration = createAgentSourceOrchestration({
    db,
    catalog,
    grants,
    now: () => AT,
    searchNotion: async () => ({ items: [], hasMore: false }),
    searchLinear: async () => ({ items: [], hasMore: false }),
    capturePostgres: async (request, route) => {
      calls.push(request);
      routes.push(route);
      return captured;
    },
    captureNotion: async () => captured,
    captureLinear: async () => captured,
    capturePostHog: async () => captured,
    captureBetterStackLogs: async () => captured,
    captureLocalFile: async () => captured,
    captureLocalDirectory: async () => captured,
    getSourceItem: (id) => sourceItems.get(id),
    getSourceRevision: (id) => sourceRevisions.get(id),
    createProviderWriteGrantRequest: (request, provenance) => {
      writeGrantRequests.push({ request, provenance });
      return {
        id: "write-request-1",
        ...request,
        ...{
          requestedBySessionId: provenance.sessionId,
          contextCapabilityGrantId: provenance.contextCapabilityGrantId,
          setupPlanId: provenance.setupPlanId,
        },
        state: "awaiting_user",
        createdAt: AT,
        updatedAt: AT,
      };
    },
  });
  return {
    db,
    grants,
    instance,
    session,
    orchestration,
    calls,
    routes,
    captured,
    sourceItems,
    sourceRevisions,
    writeGrantRequests,
  };
}

describe("agent source orchestration", () => {
  test("requests exact provider write authority with session, live-grant, and plan provenance", () => {
    const state = harness();
    const liveGrant = state.grants.list(state.session.id)[0];

    expect(() =>
      state.orchestration.requestProviderWriteGrant(state.session.id, {
        integrationInstanceId: state.instance.id,
        capabilityProfileId: "read-query",
        capability: "row.update",
        resourceScope: "table:public.review_queue",
        idempotencyKey: "   ",
      }),
    ).toThrow("idempotency key must be between 1 and 128 characters");
    expect(state.grants.list(state.session.id)[0]?.lastUsedAt).toBeUndefined();
    expect(state.writeGrantRequests).toHaveLength(0);

    expect(
      state.orchestration.requestProviderWriteGrant(state.session.id, {
        integrationInstanceId: state.instance.id,
        capabilityProfileId: "read-query",
        capability: "row.update",
        resourceScope: "table:public.review_queue",
        idempotencyKey: "review-queue-update",
        ttlSeconds: 600,
      }),
    ).toMatchObject({
      id: "write-request-1",
      state: "awaiting_user",
      expiresAt: "2026-07-18T20:10:00.000Z",
      requestedBySessionId: state.session.id,
      contextCapabilityGrantId: liveGrant.id,
      setupPlanId: liveGrant.setupPlanId,
    });
    expect(state.writeGrantRequests).toEqual([
      {
        request: {
          connectionId: state.instance.id,
          capability: "row.update",
          resourceScope: "table:public.review_queue",
          expiresAt: "2026-07-18T20:10:00.000Z",
        },
        provenance: {
          sessionId: state.session.id,
          contextCapabilityGrantId: liveGrant.id,
          setupPlanId: liveGrant.setupPlanId,
          requestKeyDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      },
    ]);

    state.grants.revokeSession(state.session.id);
    expect(() =>
      state.orchestration.requestProviderWriteGrant(state.session.id, {
        integrationInstanceId: state.instance.id,
        capabilityProfileId: "read-query",
        capability: "row.update",
        resourceScope: "table:public.review_queue",
        idempotencyKey: "review-queue-update-after-revoke",
      }),
    ).toThrow("Provider write request is unavailable");
    expect(state.writeGrantRequests).toHaveLength(1);
  });

  test("refreshes an existing source only through its session grant and exact route", async () => {
    const state = harness();
    state.sourceItems.set("source-1", {
      id: "source-1",
      connectionId: state.instance.id,
      externalId: "query-1",
      kind: "postgresql-query-snapshot",
      title: "Original report",
      currentRevisionId: "revision-1",
    } as import("@agent-canvas/shared").SourceItemRecord);
    state.sourceRevisions.set("revision-1", {
      id: "revision-1",
      metadata: {},
    } as import("@agent-canvas/shared").SourceRevisionRecord);

    expect(
      await state.orchestration.refreshSource(state.session.id, {
        sourceItemId: "source-1",
        capabilityProfileId: "read-query",
        query: "SELECT 2",
      }),
    ).toBe(state.captured);
    expect(state.calls).toEqual([
      expect.objectContaining({
        connectionId: state.instance.id,
        title: "Original report",
        query: "SELECT 2",
        sensitivity: "confidential",
      }),
    ]);
    expect(state.routes).toEqual([
      expect.objectContaining({ setupPlanId: expect.any(String), bindingId: "binding-native" }),
    ]);

    state.grants.revokeSession(state.session.id);
    await expect(
      state.orchestration.refreshSource(state.session.id, {
        sourceItemId: "source-1",
        capabilityProfileId: "read-query",
      }),
    ).rejects.toThrow("Source refresh is unavailable");
    await expect(
      state.orchestration.refreshSource(state.session.id, {
        sourceItemId: "does-not-exist",
        capabilityProfileId: "read-query",
      }),
    ).rejects.toThrow("Source refresh is unavailable");
  });

  test("captures local files only through the exact approved root and live grant", async () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const catalog = createIntegrationCatalog({
      db,
      hostId: "host-1",
      now: () => AT,
      assertLocalWritable: () => undefined,
    });
    const authorizations = createIntegrationAuthorizations({
      db,
      catalog,
      now: () => AT,
      assertLocalWritable: () => undefined,
    });
    const plan = catalog.proposeSetup({
      objective: "Capture approved project files",
      definitionId: "local-files",
      instanceLabel: "Project files",
      capabilityProfileIds: ["capture"],
      config: { rootPath: "/workspace/project" },
      requestSurface: "agent_mcp_api",
    });
    const requirement = authorizations.createRequest(plan.id).requirements[0];
    const instance = catalog.createInstance({
      definitionId: "local-files",
      label: plan.instanceLabel,
      config: plan.config,
    });
    db.prepare(
      `INSERT INTO integration_authorization_bindings (
         id, integration_instance_id, requirement_id, authorization_profile_id,
         host_id, state, capabilities_json, scopes_json, subject_json, secret_ref,
         issued_at, created_at, updated_at
       ) VALUES ('binding-files', ?, ?, 'ambient-filesystem', 'host-1', 'active',
         '["capture"]', '["approved-root:read"]', '{"rootPath":"/workspace/project"}', 'ambient:binding-files', ?, ?, ?)`,
    ).run(instance.id, requirement.id, AT, AT, AT);
    db.prepare(
      `INSERT INTO integration_setup_plan_binding_uses (
         setup_plan_id, binding_id, authorization_profile_id,
         approved_by_credential_id, created_at
       ) VALUES (?, 'binding-files', 'ambient-filesystem', 'touch-id-test', ?)`,
    ).run(plan.id, AT);
    db.prepare(
      `INSERT INTO data_connections (
         id, kind, label, connector_host_id, non_secret_config_json,
         credential_binding_ref, sync_policy_json, status,
         last_checked_at, created_at, updated_at
       ) VALUES (?, 'local-files', 'Project files', 'host-1', ?,
         'integration-binding:binding-files', ?, 'active', ?, ?, ?)`,
    ).run(
      instance.id,
      JSON.stringify({
        root: "/workspace/project",
        approvedRootInput: "/workspace/project",
      }),
      JSON.stringify({ _integrationInstanceId: instance.id }),
      AT,
      AT,
      AT,
    );
    const session = {
      id: "session-files",
      hostId: "host-1",
      contextId: "context-1",
      runtimeAdapter: "codex-cli",
      status: "running",
      title: "File source agent",
      prompt: "Capture a brief",
      createdAt: AT,
      updatedAt: AT,
    } satisfies SessionRecord;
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
    const grants = createContextCapabilityGrants({ db, hostId: "host-1", catalog, now: () => AT });
    grants.issueForSession(session, "live", {
      integrationInstanceId: instance.id,
      capabilityProfileIds: ["capture"],
      operations: ["capture"],
    });
    const calls: unknown[] = [];
    const captured = {
      item: { id: "source-file", title: "brief.md" },
      revision: { id: "revision-file", contentHash: "d".repeat(64), capturedAt: AT },
      blobs: [],
    } as unknown as CaptureSourceResponse;
    const orchestration = createAgentSourceOrchestration({
      db,
      catalog,
      grants,
      now: () => AT,
      searchNotion: async () => ({ items: [], hasMore: false }),
      searchLinear: async () => ({ items: [], hasMore: false }),
      capturePostgres: async () => captured,
      captureNotion: async () => captured,
      captureLinear: async () => captured,
      capturePostHog: async () => captured,
      captureBetterStackLogs: async () => captured,
      captureLocalFile: async (request, route) => {
        calls.push({ request, route });
        return captured;
      },
      captureLocalDirectory: async () => captured,
      getSourceItem: () => undefined,
      getSourceRevision: () => undefined,
      createProviderWriteGrantRequest: () => {
        throw new Error("not used");
      },
    });

    expect(
      await orchestration.captureLocalFile(session.id, {
        integrationInstanceId: instance.id,
        capabilityProfileId: "capture",
        path: "/workspace/project/brief.md",
      }),
    ).toBe(captured);
    expect(calls).toEqual([
      {
        request: {
          connectionId: instance.id,
          path: "/workspace/project/brief.md",
          sensitivity: "confidential",
        },
        route: expect.objectContaining({
          setupPlanId: plan.id,
          bindingId: "binding-files",
          routeKind: "native",
        }),
      },
    ]);

    db.prepare("UPDATE data_connections SET non_secret_config_json = ? WHERE id = ?").run(
      JSON.stringify({
        root: "/workspace/other",
        approvedRootInput: "/workspace/project",
      }),
      instance.id,
    );
    await expect(
      orchestration.captureLocalFile(session.id, {
        integrationInstanceId: instance.id,
        capabilityProfileId: "capture",
        path: "/workspace/project/other.md",
      }),
    ).rejects.toThrow("drifted");
    expect(calls).toHaveLength(1);
  });

  test("captures through the exact native plan and records bounded provenance", async () => {
    const { db, instance, session, orchestration, calls, captured } = harness();
    expect(
      await orchestration.capturePostgres(session.id, {
        integrationInstanceId: instance.id,
        capabilityProfileId: "read-query",
        title: "Native capture",
        query: "SELECT 1",
        sensitivity: "restricted",
      }),
    ).toBe(captured);
    expect(calls).toEqual([
      {
        connectionId: instance.id,
        title: "Native capture",
        query: "SELECT 1",
        sensitivity: "restricted",
      },
    ]);
    const audit = db
      .prepare("SELECT * FROM external_data_audit WHERE action = ?")
      .get("integration.agent.capture.postgresql") as Record<string, unknown>;
    expect(audit).toMatchObject({
      actor_kind: "session",
      actor_id: session.id,
      connection_id: instance.id,
      source_item_id: "source-native",
      source_revision_id: "revision-native",
      outcome: "succeeded",
    });
    expect(String(audit.detail_json)).not.toContain("SELECT 1");
  });

  test("fails before provider execution on drift, wrong provider, or missing grant", async () => {
    const { db, grants, instance, session, orchestration, calls } = harness();
    db.prepare("UPDATE data_connections SET non_secret_config_json = ? WHERE id = ?").run(
      JSON.stringify({
        host: "redirected.internal",
        port: 5432,
        database: "reports",
        username: "reader",
        tls: true,
      }),
      instance.id,
    );
    await expect(
      orchestration.capturePostgres(session.id, {
        integrationInstanceId: instance.id,
        capabilityProfileId: "read-query",
        title: "Drifted",
        query: "SELECT 1",
      }),
    ).rejects.toThrow("drifted");
    await expect(
      orchestration.captureNotion(session.id, {
        integrationInstanceId: instance.id,
        capabilityProfileId: "read-query",
        pageId: "page-1",
      }),
    ).rejects.toThrow(/grant|authorization|not supported/);
    grants.revokeSession(session.id);
    await expect(
      orchestration.capturePostgres(session.id, {
        integrationInstanceId: instance.id,
        capabilityProfileId: "read-query",
        title: "Revoked",
        query: "SELECT 1",
      }),
    ).rejects.toThrow("no active live-context grant");
    expect(calls).toHaveLength(0);
  });

  test("raises the default provider-data sensitivity to confidential", async () => {
    const { instance, session, orchestration, calls } = harness();
    await orchestration.capturePostgres(session.id, {
      integrationInstanceId: instance.id,
      capabilityProfileId: "read-query",
      title: "Default sensitivity",
      query: "SELECT 1",
    });
    expect(calls).toEqual([
      expect.objectContaining({ connectionId: instance.id, sensitivity: "confidential" }),
    ]);
  });

  test("binds managed psql execution to the setup plan's exact executable inventory", async () => {
    const { db, instance, session, orchestration, calls, routes } = harness("psql-cli");
    const connection = db
      .prepare("SELECT non_secret_config_json FROM data_connections WHERE id = ?")
      .get(instance.id) as { non_secret_config_json: string };
    const config = JSON.parse(connection.non_secret_config_json);
    config.integrationRouteInventory = {
      ...config.integrationRouteInventory,
      sha256: "c".repeat(64),
    };
    db.prepare("UPDATE data_connections SET non_secret_config_json = ? WHERE id = ?").run(
      JSON.stringify(config),
      instance.id,
    );
    db.prepare("UPDATE data_connections SET credential_binding_ref = ? WHERE id = ?").run(
      "integration-binding:a-different-active-route-binding",
      instance.id,
    );
    await orchestration.capturePostgres(session.id, {
      integrationInstanceId: instance.id,
      capabilityProfileId: "read-query",
      title: "Managed capture",
      query: "SELECT 1",
    });
    expect(calls).toHaveLength(1);
    expect(routes).toEqual([
      expect.objectContaining({
        routeKind: "managed_cli",
        routeInventory: expect.objectContaining({ sha256: "b".repeat(64) }),
      }),
    ]);
  });
});
