import type { LibraryMcpActivation } from "@agent-canvas/shared";
import {
  mcpActivationFromRow,
  mcpDefinitionFromRow,
  type McpDefinitionWithRawConfigs,
} from "./records";
import { mcpConfigFromRawForHarness } from "./mcp-definitions";
import { portableizeMcpConfig, validateMcpSecretReferences } from "./mcp-secret-bindings";

type McpRegistryStatement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type McpRegistryDatabase = {
  prepare(sql: string): McpRegistryStatement;
};

export function listMcpDefinitions(db: McpRegistryDatabase) {
  const rows = db
    .prepare("SELECT * FROM library_mcp_definitions ORDER BY name COLLATE NOCASE")
    .all();
  return rows.map((row) => mcpDefinitionFromRow(row as Record<string, unknown>));
}

export function getMcpDefinition(db: McpRegistryDatabase, definitionId: string) {
  const row = db.prepare("SELECT * FROM library_mcp_definitions WHERE id = ?").get(definitionId);
  return row ? mcpDefinitionFromRow(row as Record<string, unknown>) : undefined;
}

export function persistMcpDefinition(
  db: McpRegistryDatabase,
  definition: McpDefinitionWithRawConfigs,
) {
  assertPortableDefinition(definition);
  db.prepare(
    `
    INSERT INTO library_mcp_definitions (
      id,
      name,
      desc,
      transport,
      source,
      repo,
      version,
      command,
      args_json,
      url,
      env_json,
      headers_json,
      install_command,
      raw_configs_json,
      secret_requirements_json,
      secret_references_json,
      discovered_from_json,
      created_at,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      desc = excluded.desc,
      transport = excluded.transport,
      source = excluded.source,
      repo = excluded.repo,
      version = excluded.version,
      command = excluded.command,
      args_json = excluded.args_json,
      url = excluded.url,
      env_json = excluded.env_json,
      headers_json = excluded.headers_json,
      install_command = excluded.install_command,
      raw_configs_json = excluded.raw_configs_json,
      secret_requirements_json = excluded.secret_requirements_json,
      secret_references_json = excluded.secret_references_json,
      discovered_from_json = excluded.discovered_from_json,
      updated_at = excluded.updated_at
  `,
  ).run(
    definition.id,
    definition.name,
    definition.desc,
    definition.transport,
    definition.source,
    definition.repo,
    definition.version,
    definition.command ?? null,
    JSON.stringify(definition.args),
    definition.url ?? null,
    JSON.stringify(definition.env),
    JSON.stringify(definition.headers),
    definition.installCommand ?? null,
    JSON.stringify(definition.rawConfigs ?? {}),
    JSON.stringify(definition.secretRequirements ?? []),
    JSON.stringify(validateMcpSecretReferences(definition.secretReferences)),
    JSON.stringify(definition.discoveredFrom),
    definition.createdAt,
    definition.updatedAt,
  );
}

export function listMcpActivations(db: McpRegistryDatabase, definitionId?: string) {
  const rows = definitionId
    ? db
        .prepare(
          "SELECT * FROM library_mcp_activations WHERE definition_id = ? ORDER BY harness, scope, path",
        )
        .all(definitionId)
    : db.prepare("SELECT * FROM library_mcp_activations ORDER BY harness, scope, path").all();
  return rows.map((row) => mcpActivationFromRow(row as Record<string, unknown>));
}

export function getMcpActivation(db: McpRegistryDatabase, activationId: string) {
  const row = db.prepare("SELECT * FROM library_mcp_activations WHERE id = ?").get(activationId);
  return row ? mcpActivationFromRow(row as Record<string, unknown>) : undefined;
}

export function persistMcpActivation(db: McpRegistryDatabase, activation: LibraryMcpActivation) {
  const raw = activation.rawConfig
    ? mcpConfigFromRawForHarness(activation.harness, activation.rawConfig)
    : undefined;
  const candidate = raw ?? {
    command: activation.command,
    args: activation.args,
    url: activation.url,
  };
  if (Object.keys(portableizeMcpConfig(candidate).values).length) {
    throw new Error("MCP activation persistence rejects literal credentials.");
  }
  db.prepare(
    `
    INSERT INTO library_mcp_activations (
      id,
      definition_id,
      name,
      harness,
      scope,
      host_id,
      context_id,
      path,
      project_path,
      transport,
      enabled,
      status,
      hash,
      env_json,
      headers_json,
      command,
      args_json,
      url,
      raw_config,
      last_error,
      created_at,
      last_seen_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      definition_id = excluded.definition_id,
      name = excluded.name,
      harness = excluded.harness,
      scope = excluded.scope,
      host_id = excluded.host_id,
      context_id = excluded.context_id,
      path = excluded.path,
      project_path = excluded.project_path,
      transport = excluded.transport,
      enabled = excluded.enabled,
      status = excluded.status,
      hash = excluded.hash,
      env_json = excluded.env_json,
      headers_json = excluded.headers_json,
      command = excluded.command,
      args_json = excluded.args_json,
      url = excluded.url,
      raw_config = excluded.raw_config,
      last_error = excluded.last_error,
      last_seen_at = excluded.last_seen_at
  `,
  ).run(
    activation.id,
    activation.definitionId,
    activation.name,
    activation.harness,
    activation.scope,
    activation.hostId,
    activation.contextId ?? null,
    activation.path,
    activation.projectPath ?? null,
    activation.transport,
    activation.enabled ? 1 : 0,
    activation.status,
    activation.hash,
    JSON.stringify(activation.env),
    JSON.stringify(activation.headers),
    activation.command ?? null,
    JSON.stringify(activation.args),
    activation.url ?? null,
    activation.rawConfig ?? "",
    activation.lastError ?? null,
    activation.createdAt,
    activation.lastSeenAt,
  );
}

function assertPortableDefinition(definition: McpDefinitionWithRawConfigs) {
  const summary = portableizeMcpConfig({
    command: definition.command,
    args: definition.args,
    url: definition.url,
  });
  if (Object.keys(summary.values).length) {
    throw new Error("MCP definition persistence rejects literal credentials.");
  }
  for (const [harness, raw] of Object.entries(definition.rawConfigs ?? {})) {
    if (harness !== "claude" && harness !== "codex") continue;
    const config = mcpConfigFromRawForHarness(harness, raw);
    if (config && Object.keys(portableizeMcpConfig(config).values).length) {
      throw new Error("MCP definition persistence rejects literal credentials.");
    }
  }
}

export function deleteMcpActivation(db: McpRegistryDatabase, activationId: string) {
  db.prepare("DELETE FROM library_mcp_activations WHERE id = ?").run(activationId);
}

export function deleteMcpDefinition(db: McpRegistryDatabase, definitionId: string) {
  db.prepare("DELETE FROM library_mcp_activations WHERE definition_id = ?").run(definitionId);
  db.prepare("DELETE FROM library_mcp_secret_bindings WHERE definition_id = ?").run(definitionId);
  db.prepare("DELETE FROM library_mcp_definitions WHERE id = ?").run(definitionId);
}
