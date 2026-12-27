/** Read-only real Infisical + Linear MCP + native Claude plugin acceptance. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Database } from "bun:sqlite";
import type { SessionRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { validateMcpDefinitionRequest } from "../packages/daemon/src/library/mcp-definition-requests";
import { persistMcpDefinition } from "../packages/daemon/src/library/mcp-registry-store";
import { InfisicalHostRuntime } from "../packages/daemon/src/secrets/infisical-host-runtime";
import { secretCatalog } from "../packages/daemon/src/secrets/secret-catalog";
import {
  materializeSessionLibraryOverlay,
  sessionLibraryOverlayRuntime,
} from "../packages/daemon/src/sessions/session-library-overlay";
import { commandPath } from "../packages/daemon/src/system/commands";
import { linearSavedKeyRequest } from "../packages/control/src/fleet-control/mcp-saved-key-auth";

if (!process.argv.includes("--live"))
  throw new Error("Pass --live to use real Infisical and Linear.");
const exec = promisify(execFile);
const runtime = new InfisicalHostRuntime();
const root = await mkdtemp(join(tmpdir(), "ac-mcp-credentials-live-"));
const db = new Database(":memory:");
const claude = process.env.AGENT_CANVAS_CLAUDE_EXECUTABLE ?? commandPath("claude");
const reportIndex = process.argv.indexOf("--report");
const reportPath = reportIndex >= 0 ? process.argv[reportIndex + 1] : undefined;
const checks: string[] = [];
try {
  initializeDaemonDatabase(db);
  const catalog = await secretCatalog(runtime, async () => []);
  let reference;
  for (const scope of catalog.scopes) {
    const references = await runtime.listReferences(scope);
    assert(
      references.every(
        (ref) => Object.keys(ref).sort().join(",") === "connection,environment,key,path,projectId",
      ),
    );
    reference = references.find((ref) => ref.key === "LINEAR_API_KEY");
    if (reference) break;
  }
  assert(reference, "A saved LINEAR_API_KEY is required in a configured host scope.");
  checks.push("real-infisical-hidden-value-key-discovery");
  const imported = validateMcpDefinitionRequest({
    name: "linear-credential-acceptance",
    transport: "http",
    url: "https://mcp.linear.app/mcp/readonly",
    env: { LINEAR_API_KEY: "{{agent-canvas-secret:claude%3Aenv%3ALINEAR_API_KEY}}" },
  });
  const definition = validateMcpDefinitionRequest(linearSavedKeyRequest(imported, reference));
  assert.equal(definition.secretReferences?.["claude:env:LINEAR_API_KEY"]?.key, reference.key);
  checks.push("saved-key-user-action-builds-auth-header-and-binds-imported-key");
  persistMcpDefinition(db, definition);
  const identities: string[] = [];
  const env = { ...process.env };
  delete env.CLAUDECODE;
  for (const id of [crypto.randomUUID(), crypto.randomUUID()]) {
    const session = {
      id,
      hostId: "live-host",
      contextId: "live-context",
      runtimeAdapter: "claude-code",
      launchOptions: { libraryOverlay: { items: [{ kind: "mcp", assetId: definition.id }] } },
    } as SessionRecord;
    await materializeSessionLibraryOverlay({
      db,
      dataDir: root,
      session,
      transport: "claude-pty",
      secretRuntime: runtime,
      wtPath: "",
    });
    const overlay = sessionLibraryOverlayRuntime(root, session)!;
    const manifest = JSON.parse(
      await readFile(join(overlay.claudePluginDir!, ".claude-plugin/plugin.json"), "utf8"),
    );
    const name = `plugin:${manifest.name}:${definition.name}`;
    identities.push(name);
    // Native Claude discovers and connects this plugin's real remote MCP. No model turn or write tool runs.
    let output: string;
    try {
      const result = await exec(
        claude,
        ["--plugin-dir", overlay.claudePluginDir!, "mcp", "get", name],
        {
          cwd: root,
          env,
          timeout: 60_000,
          maxBuffer: 1024 * 1024,
        },
      );
      output = result.stdout;
    } catch {
      throw new Error(
        "Native Claude MCP connection failed; captured output withheld to protect credentials.",
      );
    }
    assert(
      /Connected|connected/.test(output),
      "Native Claude did not report a connected Linear MCP.",
    );
    assert(
      !/Needs authentication|Failed to connect/.test(output),
      "Linear authentication was not accepted.",
    );
    checks.push(`real-claude-linear-api-key-session-${identities.length}-connected`);
  }
  assert.equal(identities[0], identities[1]);
  checks.push("stable-native-plugin-server-identity-across-two-fresh-overlays");
  const versionOutput = (await exec(claude, ["--version"], { env, timeout: 30_000 })).stdout;
  const version = versionOutput.match(/\d+\.\d+\.\d+ \(Claude Code\)/)?.[0];
  assert(version, "Native Claude version could not be identified.");
  const report = {
    completedAt: new Date().toISOString(),
    providers: ["Infisical Cloud", "Linear official MCP (read-only endpoint)"],
    harness: "Claude Code native CLI",
    version,
    checks,
    passed: true,
    limits:
      "API-key authentication and native plugin discovery verified. Interactive OAuth sign-in/refresh reuse is not verified by this check.",
  };
  if (reportPath) await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
} finally {
  db.close();
  await rm(root, { recursive: true, force: true });
}
