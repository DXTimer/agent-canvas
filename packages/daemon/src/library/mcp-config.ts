import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import type { AgentHarness, McpTransport } from "@agent-canvas/shared";
import {
  codexMcpBlock,
  parseTomlBoolean,
  parseTomlInlineEnv,
  parseTomlString,
  parseTomlStringArray,
} from "./codex-mcp-toml";

export type McpServerConfig = {
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  type?: string;
  transport?: string;
  enabled?: boolean;
  [key: string]: unknown;
};

export type McpLocation = {
  harness: AgentHarness;
  scope: "global" | "project";
  path: string;
  projectPath?: string;
  contextId?: string;
  name: string;
  transport: McpTransport;
  env: string[];
  headers: string[];
  enabled: boolean;
  rawConfig: string;
  config: McpServerConfig;
  sha: string;
};

/** A Claude user config can contain the same server in several project scopes. */
export function mcpLocationIdentity(
  location: Pick<McpLocation, "harness" | "scope" | "path" | "projectPath">,
) {
  return location.harness === "claude" &&
    location.scope === "project" &&
    basename(location.path) === ".claude.json"
    ? `${location.path}:${location.projectPath}`
    : location.path;
}

export function mcpSha(config: McpServerConfig) {
  return createHash("sha256")
    .update(JSON.stringify(canonicalMcpConfig(config)))
    .digest("hex")
    .slice(0, 12);
}

/**
 * Hash the operational MCP configuration rather than incidental serialized defaults.
 * Both harnesses treat an omitted `enabled` flag as enabled, and an omitted empty
 * collection the same as an explicitly empty one.
 */
function canonicalMcpConfig(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) {
    const values = value.map((item) => canonicalMcpConfig(item));
    return values.length || key !== "args" ? values : undefined;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(
        ([entryKey, entryValue]) => [entryKey, canonicalMcpConfig(entryValue, entryKey)] as const,
      )
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    if (entries.length) return Object.fromEntries(entries);
    return key === "env" || key === "headers" ? undefined : {};
  }
  if (value === undefined || (key === "enabled" && value === true)) return undefined;
  return value;
}

export function mcpConfigSummary(config: McpServerConfig) {
  return {
    command: config.command,
    args: config.args ?? [],
    url: config.url,
  };
}

export function mcpTransport(config: McpServerConfig, explicit?: unknown): McpTransport {
  if (explicit === "sse") return "sse";
  if (config.url) return "http";
  return "stdio";
}

function stringMap(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

function codexConfigFromValue(value: Record<string, unknown>): McpServerConfig {
  const config: McpServerConfig = {
    ...value,
    command: typeof value.command === "string" ? value.command : undefined,
    args: Array.isArray(value.args)
      ? value.args.filter((item): item is string => typeof item === "string")
      : undefined,
    url: typeof value.url === "string" ? value.url : undefined,
    enabled: typeof value.enabled === "boolean" ? value.enabled : undefined,
    env: stringMap(value.env),
    headers: stringMap(value.http_headers ?? value.headers),
  };
  delete config.http_headers;
  return config;
}

function codexServersFromDocument(content: string) {
  const parsed = Bun.TOML.parse(content) as Record<string, unknown>;
  const servers = parsed.mcp_servers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
  return Object.entries(servers as Record<string, unknown>)
    .filter(
      (entry): entry is [string, Record<string, unknown>] =>
        Boolean(entry[1]) && typeof entry[1] === "object" && !Array.isArray(entry[1]),
    )
    .map(([name, value]) => ({ name, config: codexConfigFromValue(value) }));
}

/** Parse the complete canonical Codex block stored by current Library records. */
export function parseCodexMcpDocumentConfig(content: string): McpServerConfig | null {
  try {
    return codexServersFromDocument(content)[0]?.config ?? null;
  } catch {
    return null;
  }
}

export function discoverClaudeMcpFile(
  path: string,
  scope: "global" | "project",
  projectPath?: string,
  contextId?: string,
): McpLocation[] {
  if (!existsSync(path)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
  return claudeMcpLocations(parsed, path, scope, projectPath, contextId);
}

export function discoverClaudeProjectMcps(
  path: string,
  contexts: ReadonlyMap<string, string | undefined> = new Map(),
): McpLocation[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !isRecord(parsed.projects)) return [];
  return Object.entries(parsed.projects).flatMap(([projectPath, project]) =>
    claudeMcpLocations(project, path, "project", projectPath, contexts.get(projectPath)),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function claudeMcpLocations(
  parsed: unknown,
  path: string,
  scope: "global" | "project",
  projectPath?: string,
  contextId?: string,
): McpLocation[] {
  if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) return [];
  return Object.entries(parsed.mcpServers)
    .filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]))
    .map(([name, value]) => {
      const config: McpServerConfig = {
        ...value,
        command: typeof value.command === "string" ? value.command : undefined,
        args: Array.isArray(value.args)
          ? value.args.filter((item): item is string => typeof item === "string")
          : undefined,
        url: typeof value.url === "string" ? value.url : undefined,
        type: typeof value.type === "string" ? value.type : undefined,
        transport: typeof value.transport === "string" ? value.transport : undefined,
        enabled: typeof value.enabled === "boolean" ? value.enabled : undefined,
        env:
          value.env && typeof value.env === "object"
            ? Object.fromEntries(
                Object.entries(value.env as Record<string, unknown>)
                  .filter(([, envValue]) => typeof envValue === "string")
                  .map(([key, envValue]) => [key, envValue as string]),
              )
            : undefined,
        headers:
          value.headers && typeof value.headers === "object"
            ? Object.fromEntries(
                Object.entries(value.headers as Record<string, unknown>)
                  .filter(([, headerValue]) => typeof headerValue === "string")
                  .map(([key, headerValue]) => [key, headerValue as string]),
              )
            : undefined,
      };
      return {
        harness: "claude",
        scope,
        path,
        projectPath,
        contextId,
        name,
        transport: mcpTransport(config, value.type ?? value.transport),
        env: Object.keys(config.env ?? {}),
        headers: Object.keys(config.headers ?? {}),
        enabled: config.enabled !== false,
        rawConfig: JSON.stringify(value),
        config,
        sha: mcpSha(config),
      };
    });
}

export function discoverCodexMcpFile(
  path: string,
  scope: "global" | "project",
  projectPath?: string,
  contextId?: string,
): McpLocation[] {
  if (!existsSync(path)) return [];
  const content = readFileSync(path, "utf8");
  if (!content) return [];
  let servers: Array<{ name: string; config: McpServerConfig }>;
  try {
    servers = codexServersFromDocument(content);
  } catch {
    return [];
  }
  return servers.map(({ name, config }) => {
    return {
      harness: "codex",
      scope,
      path,
      projectPath,
      contextId,
      name,
      transport: mcpTransport(config),
      env: Object.keys(config.env ?? {}),
      headers: Object.keys(config.headers ?? {}),
      enabled: config.enabled !== false,
      rawConfig: codexMcpBlock(name, config),
      config,
      sha: mcpSha(config),
    };
  });
}

/** Parse the body of one `[mcp_servers.<name>]` section, preserving secret env values. */
export function parseCodexMcpConfigBody(body: string): McpServerConfig {
  const config: McpServerConfig = {};
  let nestedTable: "env" | "headers" | null = null;
  for (const line of body.split(/\r?\n/)) {
    const nestedHeader = line.match(/^\s*\[mcp_servers\..+\.(env|http_headers)]\s*$/);
    if (nestedHeader) {
      nestedTable = nestedHeader[1] === "env" ? "env" : "headers";
      continue;
    }
    if (/^\s*\[/.test(line)) {
      nestedTable = null;
      continue;
    }
    const field = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*$/);
    if (!field) continue;
    if (nestedTable) {
      const value = parseTomlString(field[2]);
      if (value !== undefined) {
        if (nestedTable === "env") config.env = { ...(config.env ?? {}), [field[1]]: value };
        else config.headers = { ...(config.headers ?? {}), [field[1]]: value };
      }
      continue;
    }
    if (field[1] === "command") config.command = parseTomlString(field[2]);
    if (field[1] === "url") config.url = parseTomlString(field[2]);
    if (field[1] === "args") config.args = parseTomlStringArray(field[2]);
    if (field[1] === "env") config.env = parseTomlInlineEnv(field[2]);
    if (field[1] === "enabled") config.enabled = parseTomlBoolean(field[2]);
    if (field[1] === "type" || field[1] === "transport") {
      const parsed = parseTomlString(field[2]);
      if (field[1] === "type") config.type = parsed;
      else config.transport = parsed;
    }
  }
  return config;
}
