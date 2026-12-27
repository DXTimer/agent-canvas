import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openCodeLibraryEnvironment } from "./generic-library-overlay";
import type { SessionLibraryOverlayRuntime } from "../session-library-overlay";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function overlay(): SessionLibraryOverlayRuntime {
  const root = mkdtempSync(join(tmpdir(), "canvas-generic-mcp-"));
  roots.push(root);
  return {
    root,
    harness: "generic",
    skillsDirectory: join(root, "skills"),
    processEnv: { AGENT_CANVAS_SESSION_CAPABILITY: "session-private-grant" },
    genericMcpServers: {
      local: {
        command: "mcp-command",
        args: ["serve"],
        env: { API_TOKEN: "private-stdio-secret" },
      },
      remote: {
        url: "http://127.0.0.1:4127/mcp/agent-canvas",
        headers: { authorization: "Bearer private-session-grant" },
      },
      disabled: { command: "disabled", enabled: false },
    },
  };
}
test("OpenCode private config uses native MCP and skills schemas without replacing process HOME", () => {
  const value = overlay();
  const env = openCodeLibraryEnvironment(value);
  expect(env.HOME).toBeUndefined();
  expect(env.CODEX_HOME).toBeUndefined();
  expect(env.AGENT_CANVAS_SESSION_CAPABILITY).toBe("session-private-grant");
  expect(statSync(env.OPENCODE_CONFIG!).mode & 0o777).toBe(0o600);
  const config = JSON.parse(readFileSync(env.OPENCODE_CONFIG!, "utf8"));
  expect(config.mcp.local).toEqual({
    type: "local",
    command: ["mcp-command", "serve"],
    environment: { API_TOKEN: "private-stdio-secret" },
    enabled: true,
  });
  expect(config.mcp.remote).toEqual({
    type: "remote",
    url: "http://127.0.0.1:4127/mcp/agent-canvas",
    headers: { authorization: "Bearer private-session-grant" },
    oauth: false,
    enabled: true,
  });
  expect(config.skills.paths).toEqual([value.skillsDirectory]);
  expect(config.mcp.disabled.enabled).toBe(false);
});
test("ambiguous command plus URL cannot bypass native MCP validation", () => {
  const value = overlay();
  value.genericMcpServers!.remote.command = "other";
  expect(() => openCodeLibraryEnvironment(value)).toThrow("exactly one command or URL");
});
