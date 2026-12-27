import { homedir } from "node:os";
import { join } from "node:path";
import type { LocalLibraryDiscoveryOptions } from "./local-discovery";
import {
  discoverClaudeMcpFile,
  discoverClaudeProjectMcps,
  discoverCodexMcpFile,
  type McpLocation,
} from "./mcp-config";

export function discoverLocalMcps(options: LocalLibraryDiscoveryOptions): McpLocation[] {
  const home = options.homeDir ?? homedir();
  const projectMcps = options.deployments.flatMap((deployment) => [
    ...discoverClaudeMcpFile(
      join(deployment.path, ".mcp.json"),
      "project",
      deployment.path,
      deployment.contextId,
    ),
    ...discoverCodexMcpFile(
      join(deployment.path, ".codex", "config.toml"),
      "project",
      deployment.path,
      deployment.contextId,
    ),
  ]);
  const fallbackProjectMcps = [
    ...discoverClaudeMcpFile(join(options.repoRoot, ".mcp.json"), "project", options.repoRoot),
    ...discoverCodexMcpFile(
      join(options.repoRoot, ".codex", "config.toml"),
      "project",
      options.repoRoot,
    ),
  ].filter(
    (location) =>
      !projectMcps.some(
        (candidate) => candidate.harness === location.harness && candidate.path === location.path,
      ),
  );
  return [
    ...projectMcps,
    ...fallbackProjectMcps,
    ...discoverClaudeMcpFile(join(home, ".claude.json"), "global"),
    ...discoverClaudeProjectMcps(
      join(home, ".claude.json"),
      new Map(options.deployments.map((deployment) => [deployment.path, deployment.contextId])),
    ),
    ...discoverCodexMcpFile(join(home, ".codex", "config.toml"), "global"),
  ];
}
