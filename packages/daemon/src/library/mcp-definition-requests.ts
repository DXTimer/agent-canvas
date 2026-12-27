import type { LibraryMcpDefinitionRequest } from "@agent-canvas/shared";
import { httpError } from "../http";
import { now, stableId } from "../system/ids";
import { slugId } from "./skill-files";
import type { McpDefinitionWithRawConfigs } from "./records";
import type { McpServerConfig } from "./mcp-config";
import { portableizeMcpConfig, validateMcpSecretReferences } from "./mcp-secret-bindings";
import { mcpRawConfigForHarness } from "./variant-mappers";

export function mcpDefinitionVersion(
  definition: Pick<
    McpDefinitionWithRawConfigs,
    "name" | "transport" | "templates" | "secretReferences"
  >,
) {
  return stableId(
    `mcp-definition:${JSON.stringify([definition.name, definition.transport, definition.templates, definition.secretReferences])}`,
  );
}

export function validateMcpDefinitionRequest(
  request: LibraryMcpDefinitionRequest,
): McpDefinitionWithRawConfigs {
  const name = slugId(request.name);
  if (!name) throw httpError(400, "MCP server name must contain a letter or number.");
  const envKeys = Object.keys(request.env ?? {}).filter((key) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw httpError(400, `Invalid env key: ${key}`);
    }
    return true;
  });
  const headerKeys = Object.keys(request.headers ?? {});
  const args = (request.args ?? []).filter((arg) => typeof arg === "string" && arg.length > 0);
  if (request.transport === "stdio") {
    if (!request.command?.trim()) throw httpError(400, "stdio MCP servers require a command.");
  } else {
    if (!request.url?.trim())
      throw httpError(400, `${request.transport} MCP servers require a URL.`);
  }
  const timestamp = now();
  const config: McpServerConfig = {
    command: request.command?.trim() || undefined,
    args,
    url: request.url?.trim() || undefined,
    env: request.env,
    headers: request.headers,
  };
  if (request.transport !== "stdio") config.type = request.transport;
  const portable = portableizeMcpConfig(config);
  if (Object.keys(portable.values).length) {
    throw httpError(
      400,
      "Literal MCP credentials are not accepted. Use named placeholders and Infisical secret references.",
    );
  }
  const templates = {
    claude: mcpRawConfigForHarness("claude", portable.template),
    codex: mcpRawConfigForHarness("codex", portable.template),
  };
  const secretReferences = validateMcpSecretReferences(request.secretReferences);
  return {
    id: name,
    name,
    desc: request.desc?.trim() || "MCP server registry definition.",
    transport: request.transport,
    source: "local",
    repo: null,
    version: mcpDefinitionVersion({
      name,
      transport: request.transport,
      templates,
      secretReferences,
    }),
    command: portable.template.command,
    args: portable.template.args ?? [],
    url: portable.template.url,
    env: envKeys.sort(),
    headers: headerKeys.sort(),
    templates,
    secretRequirements: portable.requirements,
    secretReferences,
    installCommand: request.installCommand?.trim() || undefined,
    discoveredFrom: [],
    rawConfigs: templates,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}
