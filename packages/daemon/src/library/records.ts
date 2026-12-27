import type {
  AgentHarness,
  LibraryMcpActivation,
  LibraryMcpActivationStatus,
  LibraryMcpDefinition,
  LibrarySkillTranslation,
  LibrarySkillTranslationLink,
  LibrarySkillTranslationLinkStatus,
  LibrarySkillTranslationStatus,
  LibrarySkillVariant,
  McpTransport,
} from "@agent-canvas/shared";

export type McpDefinitionWithRawConfigs = LibraryMcpDefinition & {
  rawConfigs?: Record<string, string>;
};

export type McpActivationWithRawConfig = LibraryMcpActivation & {
  rawConfig: string;
};

export function mcpDefinitionFromRow(row: Record<string, unknown>): McpDefinitionWithRawConfigs {
  return {
    id: String(row.id),
    name: String(row.name),
    desc: String(row.desc),
    transport: String(row.transport) as McpTransport,
    source: String(row.source) as LibraryMcpDefinition["source"],
    repo: row.repo ? String(row.repo) : null,
    version: String(row.version),
    command: row.command ? String(row.command) : undefined,
    args: JSON.parse(String(row.args_json || "[]")) as string[],
    url: row.url ? String(row.url) : undefined,
    env: JSON.parse(String(row.env_json || "[]")) as string[],
    headers: JSON.parse(String(row.headers_json || "[]")) as string[],
    templates: JSON.parse(String(row.raw_configs_json || "{}")) as Record<string, string>,
    secretReferences: JSON.parse(
      String(row.secret_references_json || "{}"),
    ) as LibraryMcpDefinition["secretReferences"],
    secretRequirements: JSON.parse(
      String(row.secret_requirements_json || "[]"),
    ) as LibraryMcpDefinition["secretRequirements"],
    installCommand: row.install_command ? String(row.install_command) : undefined,
    discoveredFrom: JSON.parse(String(row.discovered_from_json || "[]")) as string[],
    rawConfigs: JSON.parse(String(row.raw_configs_json || "{}")) as Record<string, string>,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mcpActivationFromRow(row: Record<string, unknown>): McpActivationWithRawConfig {
  return {
    id: String(row.id),
    definitionId: String(row.definition_id),
    name: String(row.name),
    harness: String(row.harness) as AgentHarness,
    scope: String(row.scope) as "global" | "project",
    hostId: String(row.host_id),
    contextId: row.context_id ? String(row.context_id) : undefined,
    path: String(row.path),
    projectPath: row.project_path ? String(row.project_path) : undefined,
    transport: String(row.transport) as McpTransport,
    enabled: Number(row.enabled) === 1,
    status: String(row.status) as LibraryMcpActivationStatus,
    hash: String(row.hash),
    env: JSON.parse(String(row.env_json || "[]")) as string[],
    headers: JSON.parse(String(row.headers_json || "[]")) as string[],
    command: row.command ? String(row.command) : undefined,
    args: JSON.parse(String(row.args_json || "[]")) as string[],
    url: row.url ? String(row.url) : undefined,
    rawConfig: String(row.raw_config ?? ""),
    lastError: row.last_error ? String(row.last_error) : undefined,
    createdAt: String(row.created_at),
    lastSeenAt: String(row.last_seen_at),
  };
}

export function skillTranslationLinkFromRow(
  row: Record<string, unknown>,
): LibrarySkillTranslationLink {
  return {
    id: String(row.id),
    skillId: String(row.skill_id),
    sourceVariantId: String(row.source_variant_id),
    targetVariantId: String(row.target_variant_id),
    sourceHarness: String(row.source_harness) as AgentHarness,
    targetHarness: String(row.target_harness) as AgentHarness,
    hostId: String(row.host_id),
    sourceBaselineHash: String(row.source_baseline_hash),
    targetBaselineHash: String(row.target_baseline_hash),
    lastTranslationId: row.last_translation_id ? String(row.last_translation_id) : undefined,
    status: String(row.status) as LibrarySkillTranslationLinkStatus,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function translationLinkStatus(
  link: Pick<
    LibrarySkillTranslationLink,
    "sourceVariantId" | "targetVariantId" | "sourceBaselineHash" | "targetBaselineHash"
  >,
  variantsById: Map<string, LibrarySkillVariant>,
): LibrarySkillTranslationLinkStatus {
  const source = variantsById.get(link.sourceVariantId);
  const target = variantsById.get(link.targetVariantId);
  if (!target) return "missing_target";
  const sourceChanged = source ? source.hash !== link.sourceBaselineHash : false;
  const targetChanged = target.hash !== link.targetBaselineHash;
  if (sourceChanged && targetChanged) return "both_changed";
  if (sourceChanged) return "source_changed";
  if (targetChanged) return "target_changed";
  return "clean";
}

export function skillTranslationFromRow(row: Record<string, unknown>): LibrarySkillTranslation {
  return {
    id: String(row.id),
    skillId: String(row.skill_id),
    sourceHarness: String(row.source_harness) as AgentHarness,
    targetHarness: String(row.target_harness) as AgentHarness,
    sourceVariantId: row.source_variant_id ? String(row.source_variant_id) : undefined,
    targetVariantId: row.target_variant_id ? String(row.target_variant_id) : undefined,
    hostId: String(row.host_id),
    contextId: String(row.context_id),
    sourcePath: String(row.source_path),
    stagingPath: String(row.staging_path),
    targetPath: String(row.target_path),
    sourceHash: row.source_hash ? String(row.source_hash) : undefined,
    targetHash: row.target_hash ? String(row.target_hash) : undefined,
    outputHash: row.output_hash ? String(row.output_hash) : undefined,
    sessionId: row.session_id ? String(row.session_id) : undefined,
    status: String(row.status) as LibrarySkillTranslationStatus,
    error: row.error ? String(row.error) : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: row.completed_at ? String(row.completed_at) : undefined,
    promotedAt: row.promoted_at ? String(row.promoted_at) : undefined,
  };
}
