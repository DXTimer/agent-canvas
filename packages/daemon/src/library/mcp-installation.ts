import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentHarness, LibraryMcpActivationRequest } from "@agent-canvas/shared";
import { repoRoot } from "../config";
import { httpError } from "../http";
import { activationConfigForDefinition } from "./mcp-definitions";
import type { McpServerConfig } from "./mcp-config";
import {
  removeClaudeMcpServer,
  removeCodexMcpServer,
  writeClaudeMcpEntry,
  writeCodexMcpEntry,
} from "./mcp-config-writes";
import type { McpDefinitionWithRawConfigs } from "./records";

export type McpConfigPayload = {
  name: string;
  config: McpServerConfig;
};

function mcpConfigPath(harness: AgentHarness, scope: "global" | "project", projectPath?: string) {
  if (harness === "claude") {
    return scope === "global"
      ? join(homedir(), ".claude.json")
      : join(projectPath ?? repoRoot, ".mcp.json");
  }
  if (harness === "codex") {
    return scope === "global"
      ? join(homedir(), ".codex", "config.toml")
      : join(projectPath ?? repoRoot, ".codex", "config.toml");
  }
  throw httpError(400, `Unsupported MCP harness: ${harness}`);
}

function activationConfigPath(
  harness: AgentHarness,
  scope: "global" | "project",
  projectPath?: string,
  sourcePath?: string,
) {
  const defaultPath = mcpConfigPath(harness, scope, projectPath);
  if (!sourcePath || sourcePath === defaultPath) return { path: defaultPath };
  if (
    harness === "claude" &&
    scope === "project" &&
    projectPath &&
    sourcePath === join(homedir(), ".claude.json")
  ) {
    return { path: sourcePath, embeddedProjectPath: projectPath };
  }
  throw httpError(
    409,
    "The MCP placement has an unsupported config path. Refresh inventory first.",
  );
}

export function writeMcpPayload(
  payload: McpConfigPayload,
  harness: AgentHarness,
  scope: "global" | "project",
  projectPath?: string,
) {
  if (harness === "claude") {
    writeClaudeMcpEntry(mcpConfigPath(harness, scope, projectPath), payload.name, payload.config);
    return;
  }
  if (harness === "codex") {
    writeCodexMcpEntry(mcpConfigPath(harness, scope, projectPath), payload.name, payload.config);
    return;
  }
  throw httpError(400, `Unsupported MCP harness: ${harness}`);
}

export function removeMcpPayload(
  name: string,
  harness: AgentHarness,
  scope: "global" | "project",
  projectPath?: string,
  sourcePath?: string,
) {
  const { path, embeddedProjectPath } = activationConfigPath(
    harness,
    scope,
    projectPath,
    sourcePath,
  );
  if (harness === "claude") return removeClaudeMcpServer(path, name, embeddedProjectPath);
  if (harness === "codex") return removeCodexMcpServer(path, name);
  throw httpError(400, `Unsupported MCP harness: ${harness}`);
}

export function writeMcpActivationConfig(
  definition: McpDefinitionWithRawConfigs,
  request: LibraryMcpActivationRequest,
  sourcePath?: string,
) {
  const harness = request.harness;
  if (harness !== "claude" && harness !== "codex")
    throw httpError(400, `Unsupported MCP harness: ${harness}`);
  const scope = request.scope ?? "global";
  const { path, embeddedProjectPath } = activationConfigPath(
    harness,
    scope,
    request.projectPath,
    sourcePath,
  );
  const enabled = request.enabled !== false;
  const config = activationConfigForDefinition(definition, harness, enabled);
  if (definition.secretRequirements?.length) {
    throw httpError(
      409,
      "Secret-backed MCPs must be selected in an Agent Canvas session. Their resolved configuration is written only to that session's private runtime directory, not global or project configuration.",
    );
  }
  if (harness === "claude") writeClaudeMcpEntry(path, definition.name, config, embeddedProjectPath);
  else writeCodexMcpEntry(path, definition.name, config);
  return { path, scope, enabled, config };
}
