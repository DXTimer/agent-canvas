import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeCodexMcpSection } from "./codex-mcp-toml";
import { discoverCodexMcpFile, mcpSha } from "./mcp-config";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("Codex MCP discovery preserves nested env and header tables", () => {
  const root = join(tmpdir(), `agent-canvas-mcp-config-${crypto.randomUUID()}`);
  const path = join(root, "config.toml");
  mkdirSync(root, { recursive: true });
  roots.push(root);
  writeFileSync(
    path,
    `[mcp_servers.node_repl]\ncommand = "node_repl"\nargs = ["serve"]\nstartup_timeout_sec = 30\nenabled_tools = []\n\n[mcp_servers.node_repl.env]\nTOKEN = "secret"\n\n[mcp_servers.node_repl.http_headers]\n"X-API-Key" = "secret-key"\nAuthorization = "Bearer secret"\n\n[mcp_servers.node_repl.env_http_headers]\n"X-Account" = "ACCOUNT_ENV"\n`,
  );
  const [location] = discoverCodexMcpFile(path, "global");
  expect(location.config.env).toEqual({ TOKEN: "secret" });
  expect(location.config.headers).toEqual({
    "X-API-Key": "secret-key",
    Authorization: "Bearer secret",
  });
  expect(location.config.startup_timeout_sec).toBe(30);
  expect(location.config.enabled_tools).toEqual([]);
  expect(location.config.env_http_headers).toEqual({ "X-Account": "ACCOUNT_ENV" });
  expect(location.rawConfig).toContain('[mcp_servers."node_repl".env]');
  expect(location.rawConfig).toContain('[mcp_servers."node_repl".http_headers]');
  expect(location.rawConfig).toContain('X-API-Key = "secret-key"');
});

test("removing a Codex MCP removes its nested tables without touching the next server", () => {
  const content = `[mcp_servers.node_repl]\ncommand = "node_repl"\n[mcp_servers.node_repl.env]\nTOKEN = "secret"\n[mcp_servers.keep]\ncommand = "keep"\n`;
  const next = removeCodexMcpSection(content, "node_repl");
  expect(next).not.toContain("node_repl");
  expect(next).toContain("[mcp_servers.keep]");
});

test("MCP hashes retain semantically meaningful empty tool filters", () => {
  expect(mcpSha({ command: "server", enabled_tools: [] })).not.toBe(mcpSha({ command: "server" }));
  expect(mcpSha({ command: "server", args: [] })).toBe(mcpSha({ command: "server" }));
});
