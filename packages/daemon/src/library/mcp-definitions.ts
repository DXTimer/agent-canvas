import type { AgentHarness } from "@agent-canvas/shared";
import { httpError } from "../http";
import {
  parseCodexMcpConfigBody,
  parseCodexMcpDocumentConfig,
  type McpServerConfig,
} from "./mcp-config";
import type { McpDefinitionWithRawConfigs } from "./records";
import {
  materializeMcpConfig,
  mcpSecretPlaceholder,
  portableizeMcpConfig,
  validateMcpSecretReferences,
} from "./mcp-secret-bindings";
import type { SecretReference, SecretScope } from "@agent-canvas/shared";
import type { InfisicalHostRuntime } from "../secrets/infisical-host-runtime";

export function validateMcpHarnesses(harnesses: AgentHarness[]) {
  const supported = harnesses.filter(
    (harness, index) =>
      (harness === "claude" || harness === "codex") && harnesses.indexOf(harness) === index,
  );
  if (!supported.length) throw httpError(400, "Select at least one supported MCP harness.");
  return supported;
}

function mcpConfigFromDefinition(definition: McpDefinitionWithRawConfigs): McpServerConfig {
  const config: McpServerConfig = {};
  if (definition.command) config.command = definition.command;
  if (definition.url) config.url = definition.url;
  if (definition.args.length) config.args = definition.args;
  if (definition.env.length)
    config.env = Object.fromEntries(
      definition.env.map((key) => [key, mcpSecretPlaceholder(`env:${key}`)]),
    );
  if (definition.headers.length) {
    config.headers = Object.fromEntries(
      definition.headers.map((key) => [key, mcpSecretPlaceholder(`header:${key}`)]),
    );
  }
  if (definition.transport === "sse") config.type = "sse";
  if (definition.transport === "http") config.type = "http";
  return config;
}

export function mcpConfigFromRawForHarness(
  harness: AgentHarness,
  rawConfig: string,
): McpServerConfig | null {
  if (!rawConfig.trim()) return null;
  if (harness === "claude") {
    try {
      const parsed = JSON.parse(rawConfig);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as McpServerConfig)
        : null;
    } catch {
      return null;
    }
  }
  if (harness === "codex") {
    return parseCodexMcpDocumentConfig(rawConfig) ?? parseCodexMcpConfigBody(rawConfig);
  }
  return null;
}

export function activationConfigForDefinition(
  definition: McpDefinitionWithRawConfigs,
  harness: AgentHarness,
  enabled: boolean,
) {
  const rawConfig = definition.rawConfigs?.[harness];
  const parsed = rawConfig
    ? mcpConfigFromRawForHarness(harness, rawConfig)
    : (Object.entries(definition.rawConfigs ?? {})
        .map(([sourceHarness, sourceRaw]) =>
          mcpConfigFromRawForHarness(sourceHarness as AgentHarness, sourceRaw),
        )
        .find((candidate): candidate is McpServerConfig => Boolean(candidate)) ?? null);
  // Static placements and registry records are always credential-free templates.
  const config = structuredClone(parsed ?? mcpConfigFromDefinition(definition));
  if (harness === "codex") config.enabled = enabled;
  if (harness === "claude") {
    if (enabled) delete config.enabled;
    else config.enabled = false;
  }
  return config;
}

/** One preparation operation, not a long-lived secret cache. Shared sources are fetched once. */
export function createMcpSecretResolver(runtime: Pick<InfisicalHostRuntime, "list">) {
  const sources = new Map<string, Promise<Map<string, string>>>();
  return async (reference: SecretReference) => {
    const { key, ...scope } = reference;
    const id = JSON.stringify([scope.connection, scope.projectId, scope.environment, scope.path]);
    let pending = sources.get(id);
    if (!pending) {
      pending = runtime
        .list(scope as SecretScope)
        .then((values) => new Map(values.map((value) => [value.secretKey, value.secretValue])));
      sources.set(id, pending);
    }
    const value = (await pending).get(key);
    if (value === undefined)
      throw httpError(409, `Infisical is missing the required MCP key: ${key}`);
    return value;
  };
}

export async function materializeMcpDefinition(
  definition: McpDefinitionWithRawConfigs,
  harness: AgentHarness,
  resolve: (reference: SecretReference) => Promise<string>,
) {
  const template = activationConfigForDefinition(definition, harness, true);
  const { requirements } = portableizeMcpConfig(template);
  const references = validateMcpSecretReferences(definition.secretReferences);
  const missing = requirements.filter((requirement) => !Object.hasOwn(references, requirement.id));
  if (missing.length)
    throw httpError(
      409,
      `MCP is missing Infisical secret references: ${missing.map((item) => item.id).join(", ")}`,
    );
  const values = Object.fromEntries(
    await Promise.all(
      requirements.map(async ({ id }) => [id, await resolve(references[id])] as const),
    ),
  );
  return materializeMcpConfig(template, values);
}
