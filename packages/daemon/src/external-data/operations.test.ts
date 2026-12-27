import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { runMigrations } from "../db/migrations";
import { createExternalDataOperations } from "./operations";
import { handleExternalDataHttpRoute } from "./http-routes";

test("records job outcomes and enforces exact, expiring, revocable write grants", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare(
    "INSERT INTO data_connections (id, kind, label, connector_host_id, non_secret_config_json, credential_binding_ref, sync_policy_json, status, last_checked_at, created_at, updated_at) VALUES ('conn', 'notion', 'Notion', 'main', '{}', NULL, '{}', 'active', NULL, '2026-07-17T00:00:00.000Z', '2026-07-17T00:00:00.000Z')",
  ).run();
  let clock = "2026-07-17T00:00:00.000Z";
  const operations = createExternalDataOperations({
    db,
    now: () => clock,
    assertLocalWritable: () => undefined,
  });
  expect(operations).not.toHaveProperty("createWriteGrant");

  const completed = await operations.execute({
    connectionId: "conn",
    kind: "capture",
    work: async () => 42,
  });
  expect(completed.result).toBe(42);
  expect(completed.job.state).toBe("succeeded");
  await expect(
    operations.execute({
      connectionId: "conn",
      kind: "capture",
      work: async () => {
        throw new Error("https://example.com/private?token=secret");
      },
    }),
  ).rejects.toThrow();
  const failed = operations.listJobs().find((job) => job.state === "failed")!;
  expect(failed.error).toBe("[url]");

  expect(() => operations.assertWriteAuthorized("conn", "page.update", "page:123")).toThrow(
    "denied",
  );
  const writeRequest = operations.requestWriteGrant({
    connectionId: "conn",
    capability: "page.update",
    resourceScope: "page:123",
    expiresAt: "2026-07-17T01:00:00.000Z",
  });
  expect(writeRequest.state).toBe("awaiting_user");
  const agentWriteRequest = operations.requestWriteGrant(
    {
      connectionId: "conn",
      capability: "page.update",
      resourceScope: "page:agent-request",
      expiresAt: "2026-07-17T00:30:00.000Z",
    },
    {
      sessionId: "session-1",
      contextCapabilityGrantId: "live-grant-1",
      setupPlanId: "plan-1",
      requestKeyDigest: "d".repeat(64),
    },
  );
  expect(agentWriteRequest).toMatchObject({
    requestedBySessionId: "session-1",
    contextCapabilityGrantId: "live-grant-1",
    setupPlanId: "plan-1",
  });
  expect(
    operations.requestWriteGrant(
      {
        connectionId: "conn",
        capability: "page.update",
        resourceScope: "page:agent-request",
        expiresAt: "2026-07-17T00:45:00.000Z",
      },
      {
        sessionId: "session-1",
        contextCapabilityGrantId: "live-grant-1",
        setupPlanId: "plan-1",
        requestKeyDigest: "d".repeat(64),
      },
    ).id,
  ).toBe(agentWriteRequest.id);
  expect(() =>
    operations.requestWriteGrant(
      {
        connectionId: "conn",
        capability: "page.delete",
        resourceScope: "page:agent-request",
        expiresAt: "2026-07-17T00:45:00.000Z",
      },
      {
        sessionId: "session-1",
        contextCapabilityGrantId: "live-grant-1",
        setupPlanId: "plan-1",
        requestKeyDigest: "d".repeat(64),
      },
    ),
  ).toThrow("idempotency key was already used for a different request");
  operations.setWriteGrantApprovalVerifier(async () => ({
    credentialId: "owner-touch-id",
    action: "issue_write_grant",
  }));
  const { grant } = await operations.approveWriteGrantRequest("http://localhost", writeRequest.id, {
    challengeId: "challenge",
    presenceResponse: {},
    actionDigest: "a".repeat(64),
    payloadDigest: "b".repeat(64),
    payloadSalt: "c".repeat(64),
  });
  expect(grant.approvedBy).toBe("human-control:owner-touch-id");
  operations.assertWriteAuthorized("conn", "page.update", "page:123");
  expect(() => operations.assertWriteAuthorized("conn", "page.update", "page:other")).toThrow(
    "denied",
  );
  operations.revokeWriteGrant(grant.id);
  expect(() => operations.assertWriteAuthorized("conn", "page.update", "page:123")).toThrow(
    "denied",
  );
  clock = "2026-07-19T00:00:00.000Z";
  expect(operations.listWriteGrants()).toHaveLength(1);

  const unused = {} as never;
  await expect(
    handleExternalDataHttpRoute({
      request: { method: "POST", headers: {}, socket: { remoteAddress: "127.0.0.1" } } as never,
      response: unused,
      url: new URL("http://localhost/api/provider-write-grants"),
      actions: unused,
      contentStore: unused,
      materializations: unused,
      distribution: unused,
      postgres: unused,
      notion: unused,
      telemetry: unused,
      sourceSearch: unused,
      operations,
      connectorHosts: unused,
      files: unused,
      linear: unused,
      betterStackUptime: unused,
      audit: unused,
      retention: unused,
      stats: unused,
      getTrustRecord: () => undefined,
      allowedOrigins: ["http://localhost"],
      db,
      derivatives: unused,
      fileImports: unused,
      sourceLifecycle: unused,
      sourceOrigins: unused,
      blobGarbageCollector: unused,
      sourceRevisionContent: unused,
      storagePressure: unused,
      workspaceTransfers: unused,
    }),
  ).rejects.toMatchObject({ status: 403 });
});

test("migrates existing write requests to retain agent session and setup provenance", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.exec(`
    DROP TABLE provider_write_grant_requests;
    CREATE TABLE provider_write_grant_requests (
      id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL,
      capability TEXT NOT NULL,
      resource_scope TEXT NOT NULL,
      state TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      approved_by TEXT,
      fulfilled_grant_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  db.exec("DELETE FROM schema_migrations WHERE id = '0024-provider-write-grant-columns'");
  runMigrations(db);

  const columns = db
    .prepare("PRAGMA table_info(provider_write_grant_requests)")
    .all()
    .map((row) => String((row as { name: unknown }).name));
  expect(columns).toContain("requested_by_session_id");
  expect(columns).toContain("context_capability_grant_id");
  expect(columns).toContain("setup_plan_id");
  expect(columns).toContain("request_key_digest");
});
