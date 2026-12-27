import type {
  AgentHarness,
  LibraryMcpVariant,
  LibrarySkillVariant,
  RuntimeAdapter,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { stableId } from "../system/ids";
import { codexMcpBlock } from "./codex-mcp-toml";
import type { SkillLocation } from "./local-discovery";
import {
  mcpConfigSummary,
  mcpLocationIdentity,
  type McpLocation,
  type McpServerConfig,
} from "./mcp-config";
import { portableizeMcpConfig } from "./mcp-secret-bindings";
import { slugId, uniquePaths } from "./skill-files";

export function projectPathsFromLocations(
  locations: Array<{ scope: string; projectPath?: string }>,
) {
  return uniquePaths(
    locations
      .filter((location) => location.scope === "project" && location.projectPath)
      .map((location) => location.projectPath as string),
  );
}

export function runtimeAdapterForHarness(harness: AgentHarness): RuntimeAdapter {
  if (harness === "claude") return "claude-code";
  if (harness === "codex") return "codex-cli";
  throw httpError(400, `Unsupported translation target harness: ${harness}`);
}

export function skillVariantFromLocation(
  hostId: string,
  location: SkillLocation,
  seenAt: string,
): LibrarySkillVariant {
  return {
    id: location.id,
    skillId: location.skillId,
    name: location.name,
    harness: location.harness,
    source: location.source,
    scope: location.scope,
    hostId,
    contextId: location.contextId,
    locator: location.locator,
    path: location.dir,
    version: location.version,
    hash: location.sha,
    files: location.files,
    createdAt: seenAt,
    lastSeenAt: seenAt,
  };
}

export function mcpVariantFromLocation(
  hostId: string,
  location: McpLocation,
  seenAt: string,
): LibraryMcpVariant {
  const summary = mcpConfigSummary(portableizeMcpConfig(location.config).template);
  return {
    id: stableId(
      `mcp-variant:${hostId}:${location.harness}:${location.scope}:${mcpLocationIdentity(location)}:${location.name}`,
    ),
    mcpId: slugId(location.name),
    name: location.name,
    harness: location.harness,
    scope: location.scope,
    hostId,
    contextId: location.contextId,
    path: location.path,
    projectPath: location.projectPath,
    transport: location.transport,
    version: location.sha,
    hash: location.sha,
    env: location.env,
    command: summary.command,
    args: summary.args,
    url: summary.url,
    createdAt: seenAt,
    lastSeenAt: seenAt,
  };
}

export function mcpRawConfigForHarness(harness: AgentHarness, config: McpServerConfig) {
  if (harness === "codex") return codexMcpBlock("__name__", config);
  return JSON.stringify(config);
}
