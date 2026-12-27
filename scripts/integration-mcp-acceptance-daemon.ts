import "reflect-metadata";
import { randomBytes, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { createIntegrationAuthorizations } from "../packages/daemon/src/integrations/authorizations";
import { createIntegrationBindingReuse } from "../packages/daemon/src/integrations/binding-reuse";
import { createIntegrationCatalog } from "../packages/daemon/src/integrations/catalog";
import { createHostCredentialBroker } from "../packages/daemon/src/integrations/credential-broker";
import {
  createIntegrationFulfillment,
  secretPayloadDigest,
} from "../packages/daemon/src/integrations/fulfillment";
import { inspectIntegrationMcpBridge } from "../packages/daemon/src/integrations/mcp-bridge";
import {
  inspectManagedPsql,
  runManagedPsqlQuery,
} from "../packages/daemon/src/integrations/managed-cli";
import { runPostgresQuery } from "../packages/daemon/src/external-data/postgresql";

const daemonVersion = "0.1.0-phase1";
const hostId = requiredEnv("AGENT_CANVAS_HOST_ID");
const dataDir = requiredEnv("AGENT_CANVAS_DATA_DIR");
const daemonBinary = requiredEnv("AGENT_CANVAS_V2_STANDARD_DAEMON_BINARY");
const keychainLibrary = requiredEnv("AGENT_CANVAS_V2_KEYCHAIN_LIBRARY");
const localFilesRoot = requiredEnv("AGENT_CANVAS_V2_LOCAL_FILES_ROOT");
const databasePath = `${dataDir}/agent-canvas.sqlite`;
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const iterator = lines[Symbol.asyncIterator]();

const first = await iterator.next();
if (first.done) throw new Error("V2 acceptance daemon did not receive initialization input.");
const initialization = parseCommand(first.value);
if (initialization.kind !== "initialize") {
  throw new Error("V2 acceptance daemon requires initialization before startup.");
}

const db = new Database(databasePath, { create: true });
initializeDaemonDatabase(db);
const now = () => new Date().toISOString();
const catalog = createIntegrationCatalog({
  db,
  hostId,
  now,
  assertLocalWritable: () => undefined,
  inspectMcpBridge: (command) => inspectIntegrationMcpBridge(command, daemonBinary, daemonVersion),
  inspectManagedCli: (command) => {
    if (command !== "psql") throw new Error(`Unexpected managed CLI: ${command}`);
    return inspectManagedPsql();
  },
});
const authorizations = createIntegrationAuthorizations({
  db,
  catalog,
  now,
  assertLocalWritable: () => undefined,
});
const broker = createHostCredentialBroker({ hostId, libraryPath: keychainLibrary });
if (!broker.status().available) {
  throw new Error(broker.status().reason ?? "V2 acceptance Keychain broker is unavailable.");
}
const fulfillment = createIntegrationFulfillment({
  db,
  hostId,
  catalog,
  authorizations,
  broker,
  now,
  assertLocalWritable: () => undefined,
  // Acceptance-only setup seam. This proves V2 provider/harness behavior, not
  // V1/V11 human presence, which retain their separate Touch ID boundary.
  humanControl: {
    verifyPresence: async () => ({
      targetHostId: hostId,
      credentialId: "v2-live-acceptance-fixture",
    }),
  } as never,
});
const bindingReuse = createIntegrationBindingReuse({
  db,
  hostId,
  catalog,
  authorizations,
  now,
  assertLocalWritable: () => undefined,
});
const planConfig = {
  host: requiredEnv("AGENT_CANVAS_V2_POSTGRES_HOST"),
  port: Number(requiredEnv("AGENT_CANVAS_V2_POSTGRES_PORT")),
  database: requiredEnv("AGENT_CANVAS_V2_POSTGRES_DATABASE"),
  sslMode: "disable",
};
const sourcePlan = catalog.proposeSetup({
  objective: "Verify one host-brokered MCP definition through the real Claude harness",
  definitionId: "postgresql",
  instanceLabel: "V2 real shared MCP",
  routeId: "mcp-postgresql",
  runtimeAdapters: ["claude"],
  capabilityProfileIds: ["read-query"],
  config: planConfig,
  requestSurface: "agent_mcp_api",
});
const codexPlan = catalog.proposeSetup({
  objective: "Authorize that same host binding for the real Codex harness",
  definitionId: "postgresql",
  instanceLabel: "V2 real shared MCP",
  routeId: "mcp-postgresql",
  runtimeAdapters: ["codex"],
  capabilityProfileIds: ["read-query"],
  config: planConfig,
  requestSurface: "control_form",
});
const nativePlan = catalog.proposeSetup({
  objective: "Verify native provider capture through the authenticated Agent Canvas MCP",
  definitionId: "postgresql",
  instanceLabel: "V2 real shared MCP",
  routeId: "native-postgresql",
  capabilityProfileIds: ["read-query"],
  config: planConfig,
  requestSurface: "agent_mcp_api",
});
const managedCliPlan = catalog.proposeSetup({
  objective: "Verify managed psql capture through the authenticated Agent Canvas MCP",
  definitionId: "postgresql",
  instanceLabel: "V2 real shared MCP",
  routeId: "psql-cli",
  capabilityProfileIds: ["read-query"],
  config: planConfig,
  requestSurface: "agent_mcp_api",
});
const localFilesPlan = catalog.proposeSetup({
  objective: "Verify local-file capture through the authenticated Agent Canvas MCP",
  definitionId: "local-files",
  instanceLabel: "V2 real local files",
  routeId: "native-files",
  capabilityProfileIds: ["capture"],
  config: { rootPath: localFilesRoot },
  requestSurface: "agent_mcp_api",
});
const unexpectedBlockers = [
  ...sourcePlan.blockers,
  ...codexPlan.blockers,
  ...nativePlan.blockers,
  ...managedCliPlan.blockers,
  ...localFilesPlan.blockers,
].filter((blocker) => blocker !== "human_authorization_required");
if (unexpectedBlockers.length) {
  throw new Error(`V2 acceptance plan is blocked: ${unexpectedBlockers.join(", ")}`);
}

let initial: Awaited<ReturnType<typeof fulfill>>;
const ambientRequest = authorizations.createRequest(localFilesPlan.id);
const ambientPayloadSalt = randomBytes(32).toString("hex");
const ambientPayloadDigest = secretPayloadDigest(ambientPayloadSalt, {});
const ambient = await fulfillment.approveAmbient(
  "http://localhost:5173",
  ambientRequest.request.id,
  {
    challengeId: `v2-live-${randomUUID()}`,
    presenceResponse: { acceptanceFixture: true },
    actionDigest: randomBytes(32).toString("hex"),
    payloadDigest: ambientPayloadDigest,
    payloadSalt: ambientPayloadSalt,
  },
);
try {
  initial = await fulfill(sourcePlan, initialization.username, initialization.password);
} finally {
  initialization.password = "";
}
reply(initialization.id, {
  ok: true,
  instanceId: initial.instance.id,
  bindingId: initial.bindings[0].id,
  sourceSetupPlanId: sourcePlan.id,
  codexSetupPlanId: codexPlan.id,
  nativeSetupPlanId: nativePlan.id,
  managedCliSetupPlanId: managedCliPlan.id,
  localFilesInstanceId: ambient.instance.id,
  localFilesBindingId: ambient.bindings[0].id,
  localFilesSetupPlanId: localFilesPlan.id,
});

await import("../packages/daemon/src/index");

let next = await iterator.next();
while (!next.done) {
  const value = next.value;
  const command = parseCommand(value);
  try {
    if (command.kind === "rotate") {
      const rotated = await fulfill(sourcePlan, command.username, command.password);
      command.password = "";
      reply(command.id, {
        ok: true,
        instanceId: rotated.instance.id,
        bindingId: rotated.bindings[0].id,
      });
    } else if (command.kind === "authorize-routes") {
      const native = await fulfill(nativePlan, command.username, command.password);
      const managedCli = await fulfill(managedCliPlan, command.username, command.password);
      await verifyRoutedBinding(native, nativePlan, command.username, command.password);
      await verifyRoutedBinding(managedCli, managedCliPlan, command.username, command.password);
      command.password = "";
      reply(command.id, {
        ok: true,
        nativeBindingId: native.bindings[0].id,
        managedCliBindingId: managedCli.bindings[0].id,
      });
    } else if (command.kind === "reuse") {
      const reused = bindingReuse.approve(
        codexPlan.id,
        [command.bindingId],
        "v2-live-acceptance-fixture",
      );
      reply(command.id, {
        ok: true,
        bindingId: reused.bindings[0].id,
        setupPlanId: codexPlan.id,
      });
    } else if (command.kind === "revoke") {
      const revoked = fulfillment.revokeBinding(command.bindingId);
      reply(command.id, { ok: true, bindingId: revoked.id, state: revoked.state });
    } else if (command.kind === "cleanup") {
      for (const binding of fulfillment.listBindings()) {
        if (binding.state !== "revoked") fulfillment.revokeBinding(binding.id);
      }
      reply(command.id, { ok: true, cleaned: true });
    } else {
      reply(command.id, { ok: false, error: "Unsupported V2 acceptance control command." });
    }
  } catch (error) {
    if ("password" in command) command.password = "";
    reply(command.id, {
      ok: false,
      error: error instanceof Error ? error.message : "V2 acceptance control command failed.",
    });
  }
  next = await iterator.next();
}

async function fulfill(plan: typeof sourcePlan, username: string, password: string) {
  const request = authorizations.createRequest(plan.id);
  if (request.requirements.length !== 1) {
    throw new Error("V2 acceptance expected one database authorization requirement.");
  }
  const requirement = request.requirements[0];
  return fulfillment.fulfill("http://localhost:5173", request.request.id, {
    challengeId: `v2-live-${randomUUID()}`,
    presenceResponse: { acceptanceFixture: true },
    actionDigest: randomBytes(32).toString("hex"),
    payloadSalt: randomBytes(32).toString("hex"),
    requirements: { [requirement.id]: { username, password } },
  });
}

async function verifyRoutedBinding(
  fulfilled: Awaited<ReturnType<typeof fulfill>>,
  plan: typeof sourcePlan,
  username: string,
  password: string,
) {
  const connection = {
    id: fulfilled.instance.id,
    kind: "postgresql" as const,
    label: fulfilled.instance.label,
    connectorHostId: hostId,
    config: {
      host: planConfig.host,
      port: planConfig.port,
      database: planConfig.database,
      username,
      tls: false,
    },
    credentialBindingRef: `integration-binding:${fulfilled.bindings[0].id}`,
    syncPolicy: {},
    status: "active" as const,
    createdAt: fulfilled.instance.createdAt,
    updatedAt: fulfilled.instance.updatedAt,
  };
  if (plan.routeKind === "managed_cli") {
    if (!plan.routeInventory) throw new Error("Managed psql acceptance inventory is unavailable.");
    await runManagedPsqlQuery(
      connection,
      password,
      "SELECT 1 AS agent_canvas_route_acceptance",
      { rowLimit: 1, timeoutMs: 10_000 },
      plan.routeInventory,
    );
  } else {
    await runPostgresQuery(connection, password, "SELECT 1 AS agent_canvas_route_acceptance", {
      rowLimit: 1,
      timeoutMs: 10_000,
    });
  }
  fulfillment.recordVerification(fulfilled.bindings[0].id, {
    state: "active",
    subject: {
      routeKind: plan.routeKind,
      ...(plan.routeInventory ? { executableSha256: plan.routeInventory.sha256 } : {}),
    },
  });
}

type ControlCommand =
  | {
      id: string;
      kind: "initialize" | "rotate" | "authorize-routes";
      username: string;
      password: string;
    }
  | { id: string; kind: "reuse" | "revoke"; bindingId: string }
  | { id: string; kind: "cleanup" };

function parseCommand(value: string): ControlCommand {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("V2 acceptance control input is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("V2 acceptance control input must be an object.");
  }
  const command = parsed as Record<string, unknown>;
  if (typeof command.id !== "string" || !/^[0-9a-f-]{36}$/i.test(command.id)) {
    throw new Error("V2 acceptance control command id is invalid.");
  }
  if (command.kind === "cleanup") return { id: command.id, kind: "cleanup" };
  if (command.kind === "reuse" || command.kind === "revoke") {
    if (typeof command.bindingId !== "string" || !/^[0-9a-f-]{36}$/i.test(command.bindingId)) {
      throw new Error("V2 acceptance binding id is invalid.");
    }
    return { id: command.id, kind: command.kind, bindingId: command.bindingId };
  }
  if (
    command.kind === "initialize" ||
    command.kind === "rotate" ||
    command.kind === "authorize-routes"
  ) {
    if (
      typeof command.username !== "string" ||
      !command.username ||
      typeof command.password !== "string" ||
      !command.password
    ) {
      throw new Error("V2 acceptance database credential is incomplete.");
    }
    return {
      id: command.id,
      kind: command.kind,
      username: command.username,
      password: command.password,
    };
  }
  throw new Error("V2 acceptance control command kind is invalid.");
}

function reply(id: string, result: Record<string, unknown>) {
  process.stdout.write(`ACCEPTANCE_CONTROL ${JSON.stringify({ id, ...result })}\n`);
}

function requiredEnv(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`V2 acceptance daemon requires ${name}.`);
  return value;
}
