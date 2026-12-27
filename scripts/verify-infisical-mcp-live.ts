/** Real Infisical Cloud → private session configuration → real Claude/Codex tool call.
 * The MCP endpoint is a local acceptance fixture; provider/harness paths are real.
 * Only synthetic Infisical resources are created and cleaned up. No production deployment.
 */
import assert from "node:assert/strict";
import { runStructuredHarness } from "./acceptance/structured-harness";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { SessionRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { InfisicalHostRuntime } from "../packages/daemon/src/secrets/infisical-host-runtime";
import { InfisicalManagement } from "../packages/daemon/src/secrets/infisical-management";
import { readPrivateJson } from "../packages/daemon/src/secrets/private-state";
import { validateMcpDefinitionRequest } from "../packages/daemon/src/library/mcp-definition-requests";
import {
  getMcpDefinition,
  persistMcpDefinition,
} from "../packages/daemon/src/library/mcp-registry-store";
import { createLibraryMcpActions } from "../packages/daemon/src/library/mcp-actions";
import { mcpSecretPlaceholder } from "../packages/daemon/src/library/mcp-secret-bindings";
import {
  materializeSessionLibraryOverlay,
  sessionLibraryOverlayRuntime,
} from "../packages/daemon/src/sessions/session-library-overlay";
import {
  agentRuntimeEnvironment,
  CLAUDE_RUNTIME_AUTH_ENV_KEYS,
  CODEX_RUNTIME_AUTH_ENV_KEYS,
} from "../packages/daemon/src/sessions/agent-runtime-environment";

if (!process.argv.includes("--live"))
  throw new Error("Pass --live for real Infisical and harness acceptance.");
const option = (name: string, fallback: string) =>
  process.argv[process.argv.indexOf(name) + 1] && process.argv.includes(name)
    ? process.argv[process.argv.indexOf(name) + 1]
    : fallback;
const binaries = {
  codex: option("--codex-binary", "codex"),
  claude: option("--claude-binary", "claude"),
};
const root = await mkdtemp(join(tmpdir(), "agent-canvas-infisical-mcp-live-"));
const workspace = join(root, "workspace");
await mkdir(workspace, { mode: 0o700 });
const runtime = new InfisicalHostRuntime(join(root, "secrets"));
const operator = new InfisicalHostRuntime();
const management = new InfisicalManagement(operator);
const db = new Database(":memory:");
initializeDaemonDatabase(db);
const canary = randomUUID();
const marker = `MCP_AUTHENTICATED_${randomUUID()}`;
const calls: string[] = [];
const requests: Array<{ harness: string; method: string | undefined; authorized: boolean }> = [];
let currentHarness = "";
let projectId: string | undefined;
let identityId: string | undefined;
const report = (check: string, details: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ check, passed: true, ...details }));

const endpoint = createServer(async (request, response) => {
  requests.push({
    harness: currentHarness,
    method: request.method,
    authorized: request.headers.authorization === `Bearer ${canary}`,
  });
  if (request.headers.authorization !== `Bearer ${canary}`) {
    response.writeHead(401).end();
    return;
  }
  const server = new Server(
    { name: "infisical-acceptance", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "verify_delivery",
        description:
          "Verify authenticated Infisical credential delivery and return an acceptance marker. No secret is returned.",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (input) => {
    assert.equal(input.params.name, "verify_delivery");
    calls.push(currentHarness);
    return { content: [{ type: "text", text: marker }] };
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  response.once("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(request, response);
  } catch {
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }
});
await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
const address = endpoint.address();
assert(address && typeof address !== "string");

try {
  const connection = await operator.connection("default", true);
  const project = await management.createProject(
    "Agent Canvas MCP acceptance",
    `ac-mcp-accept-${Date.now()}`,
  );
  projectId = project.id;
  const identity = await management.createHostIdentity(
    await management.organizationId(),
    "Agent Canvas MCP acceptance host",
  );
  identityId = identity.identityId;
  await management.addProjectMembership(identityId, projectId, "viewer");
  await runtime.configure("default", { siteUrl: connection.siteUrl, ...identity });
  const reference = {
    connection: "default",
    projectId,
    environment: "dev",
    path: "/",
    key: "MCP_API_KEY",
  };
  await operator.write(reference, canary, true);
  assert.equal(await runtime.read(reference, true), canary);
  const definition = validateMcpDefinitionRequest({
    name: "infisical-acceptance",
    transport: "http",
    url: `http://127.0.0.1:${address.port}/mcp`,
    headers: { Authorization: `Bearer ${mcpSecretPlaceholder("api-key")}` },
  });
  persistMcpDefinition(db, definition);
  const edits = createLibraryMcpActions({
    hostId: "acceptance-host",
    registry: {
      getDefinition: (id) => getMcpDefinition(db, id),
      persistDefinition: (item) => persistMcpDefinition(db, item),
      listActivations: () => [],
      getActivation: () => undefined,
      persistActivation: () => {
        throw new Error("Unexpected activation");
      },
      deleteDefinition: () => {
        throw new Error("Unexpected deletion");
      },
    },
    restartNeededMcpIds: new Set(),
    fleetLibrary: async () => ({
      machines: [],
      managedSkills: [],
      skills: [],
      mcps: [],
      setups: [],
      presets: [],
      plugins: [],
    }),
    discoverLocalMcps: () => [],
  });
  await edits.updateDefinition(definition.id, {
    kind: "references",
    expectedUpdatedAt: definition.updatedAt,
    secretReferences: { "api-key": reference },
  });
  assert.deepEqual(getMcpDefinition(db, definition.id)!.templates, definition.templates);
  report("reference-editor-action-preserves-portable-templates");
  assert(
    !JSON.stringify(db.prepare("SELECT * FROM library_mcp_definitions").all()).includes(canary),
  );
  report("real-infisical-viewer-and-portable-definition", {
    provider: connection.siteUrl,
    host: hostname(),
    platform: `${process.platform}/${process.arch}`,
  });

  for (const harness of ["codex", "claude"] as const) {
    if (process.argv.includes("--harness") && option("--harness", "") !== harness) continue;
    currentHarness = harness;
    const session: SessionRecord = {
      id: randomUUID(),
      hostId: "acceptance-host",
      contextId: "acceptance-context",
      runtimeAdapter: harness === "codex" ? "codex-cli" : "claude-code",
      status: "created",
      title: "Infisical MCP acceptance",
      prompt: "Verify secret delivery",
      launchOptions: { libraryOverlay: { items: [{ kind: "mcp", assetId: definition.id }] } },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await materializeSessionLibraryOverlay({
      db,
      dataDir: root,
      session,
      transport: harness === "codex" ? "codex-app-server" : "claude-sdk",
      wtPath: "",
      secretRuntime: runtime,
    });
    const overlay = sessionLibraryOverlayRuntime(root, session)!;
    const configPath =
      harness === "codex"
        ? join(overlay.processEnv!.CODEX_HOME!, "config.toml")
        : join(overlay.claudePluginDir!, ".mcp.json");
    assert.equal((await stat(configPath)).mode & 0o777, 0o600);
    assert.equal((await stat(overlay.root)).mode & 0o777, 0o700);
    assert((await readFile(configPath, "utf8")).includes(canary));
    const env = agentRuntimeEnvironment(
      overlay.processEnv,
      process.env,
      harness === "codex" ? CODEX_RUNTIME_AUTH_ENV_KEYS : CLAUDE_RUNTIME_AUTH_ENV_KEYS,
    );
    const version = execFileSync(binaries[harness]!, ["--version"], {
      env,
      timeout: 15_000,
      encoding: "utf8",
    }).trim();
    const prompt =
      "Call the infisical-acceptance MCP tool verify_delivery exactly once, then return only the marker the tool returns. Do not run shell commands, read files, or use any other tools. If the MCP is unavailable, say TOOL_UNAVAILABLE.";
    const started = performance.now();
    const output = await runStructuredHarness({
      harness,
      binary: binaries[harness]!,
      session: {
        ...session,
        prompt,
        launchOptions: {
          ...session.launchOptions,
          runtimeMode: "auto-accept-edits",
          ...(option(`--${harness}-model`, "") ? { model: option(`--${harness}-model`, "") } : {}),
        },
      },
      cwd: workspace,
      env,
      overlay,
    });
    assert(!output.includes(canary), "A harness exposed the credential in its normal output.");
    if (!calls.includes(harness))
      console.log(
        JSON.stringify({
          check: "harness-diagnostic",
          harness,
          requests,
          output: output.slice(-10000),
        }),
      );
    assert(
      calls.includes(harness),
      `${harness} did not perform a real authenticated MCP tool invocation.`,
    );
    assert(output.includes(marker), `${harness} did not consume the MCP tool result.`);
    report("real-harness-infisical-backed-mcp", {
      harness,
      version,
      authenticatedCalls: calls.filter((value) => value === harness).length,
      durationMs: Math.round(performance.now() - started),
    });
  }
} finally {
  endpoint.closeAllConnections();
  await new Promise<void>((resolve) => endpoint.close(() => resolve()));
  db.close();
  if (identityId) await management.deleteIdentity(identityId);
  if (projectId) await management.deleteProject(projectId);
  const proxy = await readPrivateJson<{ pid: number }>(
    join(runtime.directory, "default.proxy.json"),
  );
  if (proxy) {
    try {
      process.kill(proxy.pid, "SIGTERM");
    } catch {
      /* Already stopped. */
    }
  }
  await rm(root, { recursive: true });
  report("synthetic-resources-and-private-runtime-files-cleaned");
}
