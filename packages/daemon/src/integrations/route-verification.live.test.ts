import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { IntegrationAuthorizationBindingRecord } from "@agent-canvas/shared";
import { userInfo } from "node:os";
import { initializeDaemonDatabase } from "../db/schema";
import { createIntegrationAuthorizations } from "./authorizations";
import { createIntegrationCatalog } from "./catalog";
import { createIntegrationRouteVerification } from "./route-verification";
import { inspectManagedPsql } from "./managed-cli";

const liveTest = process.env.AGENT_CANVAS_POSTGRES_LIVE === "1" ? test : test.skip;

for (const route of [
  { id: "native-postgresql", kind: "native" },
  { id: "psql-cli", kind: "managed_cli" },
] as const) {
  liveTest(`activates ${route.kind} against an actual PostgreSQL server`, async () => {
    const now = () => new Date().toISOString();
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const catalog = createIntegrationCatalog({
      db,
      hostId: "host-live",
      now,
      assertLocalWritable: () => undefined,
      inspectManagedCli: inspectManagedPsql,
    });
    const authorizations = createIntegrationAuthorizations({
      db,
      catalog,
      now,
      assertLocalWritable: () => undefined,
    });
    const plan = catalog.proposeSetup({
      objective: "Verify an actual read-only PostgreSQL route",
      definitionId: "postgresql",
      instanceLabel: "Live route verification",
      routeId: route.id,
      capabilityProfileIds: ["read-query"],
      config: {
        host: process.env.AGENT_CANVAS_POSTGRES_HOST ?? "127.0.0.1",
        port: Number(process.env.AGENT_CANVAS_POSTGRES_PORT ?? 5432),
        database: process.env.AGENT_CANVAS_POSTGRES_DATABASE ?? "postgres",
        sslMode: process.env.AGENT_CANVAS_POSTGRES_TLS === "1" ? "require" : "disable",
      },
      requestSurface: "agent_mcp_api",
    });
    const requirement = authorizations.createRequest(plan.id).requirements[0];
    const instance = catalog.createInstance({
      definitionId: plan.definitionId,
      label: plan.instanceLabel,
      hostId: plan.hostId,
      config: plan.config,
    });
    let binding: IntegrationAuthorizationBindingRecord = {
      id: "binding-live",
      integrationInstanceId: instance.id,
      requirementId: requirement.id,
      authorizationProfileId: requirement.authorizationProfileId,
      hostId: "host-live",
      state: "pending_verification",
      capabilities: ["read-query"],
      scopes: [],
      subject: {},
      createdAt: now(),
      updatedAt: now(),
    };
    const username = process.env.AGENT_CANVAS_POSTGRES_USER ?? userInfo().username;
    const verification = createIntegrationRouteVerification({
      hostId: "host-live",
      catalog,
      authorizations,
      fulfillment: {
        listBindings: () => [binding],
        readBindingSecret: async () => ({
          username,
          password: process.env.AGENT_CANVAS_POSTGRES_PASSWORD ?? "unused-under-trust-auth",
        }),
        recordVerification: (_id, result) => {
          binding = { ...binding, state: result.state, updatedAt: now() };
          return binding;
        },
      },
      now,
    });

    const result = await verification.verify(instance.id);

    expect(result).toMatchObject({
      instanceId: instance.id,
      routeId: route.id,
      routeKind: route.kind,
      status: "active",
    });
    expect(binding.state).toBe("active");
    expect(JSON.stringify(result)).not.toContain(username);
  });
}
