import type { AgentHarness, LibraryMcpDefinition } from "@agent-canvas/shared";
import { httpError } from "../http";
import { mcpConfigFromRawForHarness } from "./mcp-definitions";
import {
  assertPortableMcpConfig,
  portableizeMcpConfig,
  validateMcpSecretReferences,
} from "./mcp-secret-bindings";
import type { McpDefinitionWithRawConfigs } from "./records";

export type McpPayload = {
  definition: LibraryMcpDefinition;
};

function definitionTieBreakKey(definition: LibraryMcpDefinition) {
  return JSON.stringify({
    id: definition.id,
    name: definition.name,
    desc: definition.desc,
    transport: definition.transport,
    source: definition.source,
    repo: definition.repo,
    version: definition.version,
    command: definition.command,
    args: definition.args,
    url: definition.url,
    env: definition.env,
    headers: definition.headers,
    installCommand: definition.installCommand,
    secretReferences: Object.fromEntries(
      Object.entries(definition.secretReferences ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    ),
    templates: {
      claude: definition.templates?.claude,
      codex: definition.templates?.codex,
    },
    secretRequirements: [...(definition.secretRequirements ?? [])].sort((left, right) =>
      left.id.localeCompare(right.id),
    ),
    discoveredFrom: definition.discoveredFrom,
    createdAt: definition.createdAt,
  });
}

/** Returns true when candidate should replace current in a convergent fleet registry. */
export function isNewerMcpDefinition(
  candidate: LibraryMcpDefinition,
  current: LibraryMcpDefinition,
) {
  const updatedAt = candidate.updatedAt.localeCompare(current.updatedAt);
  if (updatedAt !== 0) return updatedAt > 0;
  const version = candidate.version.localeCompare(current.version);
  if (version !== 0) return version > 0;
  return definitionTieBreakKey(candidate).localeCompare(definitionTieBreakKey(current)) > 0;
}

export function portableMcpPayload(definition: McpDefinitionWithRawConfigs): McpPayload {
  const payload: McpPayload = {
    definition: {
      id: definition.id,
      name: definition.name,
      desc: definition.desc,
      transport: definition.transport,
      source: definition.source,
      repo: definition.repo,
      version: definition.version,
      command: definition.command,
      args: definition.args,
      url: definition.url,
      env: definition.env,
      headers: definition.headers,
      installCommand: definition.installCommand,
      templates: definition.rawConfigs ?? definition.templates ?? {},
      secretRequirements: definition.secretRequirements ?? [],
      secretReferences: validateMcpSecretReferences(definition.secretReferences),
      discoveredFrom: definition.discoveredFrom,
      createdAt: definition.createdAt,
      updatedAt: definition.updatedAt,
    },
  };
  const validated = definitionFromPortableMcpPayload(payload);
  return {
    definition: {
      ...payload.definition,
      command: validated.command,
      args: validated.args,
      url: validated.url,
      templates: validated.rawConfigs ?? {},
      secretRequirements: validated.secretRequirements ?? [],
    },
  };
}

export function definitionFromPortableMcpPayload(payload: McpPayload): McpDefinitionWithRawConfigs {
  const definition = payload?.definition;
  if (
    !definition?.id ||
    !definition.name ||
    !definition.desc ||
    !["stdio", "http", "sse"].includes(definition.transport) ||
    !["local", "github", "marketplace", "discovered"].includes(definition.source) ||
    !definition.version ||
    typeof definition.createdAt !== "string" ||
    typeof definition.updatedAt !== "string"
  ) {
    throw httpError(400, "Portable MCP definition is invalid.");
  }
  for (const [label, values] of [
    ["args", definition.args],
    ["env", definition.env],
    ["headers", definition.headers],
    ["discoveredFrom", definition.discoveredFrom],
  ] as const) {
    if (!Array.isArray(values) || !values.every((value) => typeof value === "string")) {
      throw httpError(400, `Portable MCP ${label} is invalid.`);
    }
  }
  if (
    (definition.repo !== null && typeof definition.repo !== "string") ||
    (definition.command !== undefined && typeof definition.command !== "string") ||
    (definition.url !== undefined && typeof definition.url !== "string") ||
    (definition.installCommand !== undefined && typeof definition.installCommand !== "string")
  ) {
    throw httpError(400, "Portable MCP string fields are invalid.");
  }
  if (
    !Array.isArray(definition.secretRequirements ?? []) ||
    !(definition.secretRequirements ?? []).every(
      (requirement) =>
        requirement &&
        typeof requirement.id === "string" &&
        requirement.id.length > 0 &&
        ["env", "header", "config"].includes(requirement.kind) &&
        typeof requirement.key === "string" &&
        requirement.key.length > 0,
    )
  ) {
    throw httpError(400, "Portable MCP secret requirements are invalid.");
  }
  const templates = definition.templates ?? {};
  if (!templates || typeof templates !== "object" || Array.isArray(templates)) {
    throw httpError(400, "Portable MCP templates are invalid.");
  }
  const requirements = new Map(
    (definition.secretRequirements ?? []).map((requirement) => [requirement.id, requirement]),
  );
  let summaryConfig: ReturnType<typeof portableizeMcpConfig>["template"] | undefined;
  for (const [harnessName, raw] of Object.entries(templates)) {
    if (harnessName !== "claude" && harnessName !== "codex") {
      throw httpError(400, `Unsupported MCP template harness: ${harnessName}`);
    }
    const config = mcpConfigFromRawForHarness(harnessName as AgentHarness, raw);
    if (!config) throw httpError(400, `Invalid ${harnessName} MCP template.`);
    const portable = portableizeMcpConfig(assertPortableMcpConfig(config));
    summaryConfig ??= portable.template;
    for (const requirement of portable.requirements) {
      requirements.set(requirement.id, requirement);
    }
  }
  const summary =
    summaryConfig ??
    portableizeMcpConfig({
      command: definition.command,
      args: definition.args,
      url: definition.url,
    }).template;
  return {
    ...definition,
    command: summary.command,
    args: summary.args ?? [],
    url: summary.url,
    templates,
    secretRequirements: [...requirements.values()].sort((left, right) =>
      left.id.localeCompare(right.id),
    ),
    rawConfigs: templates,
    secretReferences: validateMcpSecretReferences(definition.secretReferences),
  };
}
