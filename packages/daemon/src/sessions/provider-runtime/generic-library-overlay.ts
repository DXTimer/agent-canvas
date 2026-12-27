import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config, McpLocalConfig, McpRemoteConfig } from "@opencode-ai/sdk/v2";
import type { SessionLibraryOverlayRuntime } from "../session-library-overlay";

/** A private config belongs to one owned OpenCode server, never a shared baseUrl. */
export function openCodeLibraryEnvironment(
  overlay?: SessionLibraryOverlayRuntime,
): NodeJS.ProcessEnv {
  if (!overlay) return {};
  const mcp: Record<string, McpLocalConfig | McpRemoteConfig> = {};
  for (const [name, config] of Object.entries(overlay.genericMcpServers ?? {})) {
    if (config.command && !config.url) {
      mcp[name] = {
        type: "local",
        command: [config.command, ...(config.args ?? [])],
        environment: config.env,
        enabled: config.enabled !== false,
      };
    } else if (config.url && !config.command) {
      mcp[name] = {
        type: "remote",
        url: config.url,
        headers: config.headers,
        oauth: false,
        enabled: config.enabled !== false,
      };
    } else throw new Error(`Library MCP server "${name}" requires exactly one command or URL.`);
  }
  const config: Config = {
    mcp,
    ...(overlay.skillsDirectory ? { skills: { paths: [overlay.skillsDirectory] } } : {}),
  };
  const path = join(overlay.root, "opencode.json");
  writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
  chmodSync(path, 0o600);
  return { ...overlay.processEnv, OPENCODE_CONFIG: path };
}
