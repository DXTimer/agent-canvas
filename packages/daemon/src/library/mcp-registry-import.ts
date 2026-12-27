import { stableId } from "../system/ids";
import { mcpLocationIdentity, mcpSha, type McpLocation } from "./mcp-config";
import { mcpConfigFromRawForHarness } from "./mcp-definitions";
import { mcpRawConfigForHarness } from "./variant-mappers";
import { portableizeMcpConfig, remapMcpSecretSlots } from "./mcp-secret-bindings";
import type { McpActivationWithRawConfig, McpDefinitionWithRawConfigs } from "./records";
import { slugId } from "./skill-files";

type McpRegistryImportOptions = {
  locations: McpLocation[];
  hostId: string;
  seenAt: string;
  getDefinition: (definitionId: string) => McpDefinitionWithRawConfigs | undefined;
  persistDefinition: (definition: McpDefinitionWithRawConfigs) => void;
  persistActivation: (activation: McpActivationWithRawConfig) => void;
};

export function importMcpLocationsToRegistry({
  locations,
  hostId,
  seenAt,
  getDefinition,
  persistDefinition,
  persistActivation,
}: McpRegistryImportOptions) {
  for (const location of locations) {
    const definitionId = slugId(location.name);
    const existing = getDefinition(definitionId);
    const extracted = portableizeMcpConfig(location.config);
    // Harness-native configs can legitimately use different credentials for the
    // same env/header name. Keep discovered bindings exact instead of letting the
    // last scanned harness silently overwrite another harness's value.
    const portable = remapMcpSecretSlots(
      extracted.template,
      extracted.requirements,
      extracted.values,
      (slot) => `${location.harness}:${slot}`,
    );
    const portableRawConfig = mcpRawConfigForHarness(location.harness, portable.template);
    // Explicit Library edits own the portable definition. Native discovery still
    // tracks placements, but must not replace templates or Infisical bindings.
    const managed = existing && existing.source !== "discovered";
    const rawConfigs = managed
      ? (existing.rawConfigs ?? existing.templates ?? {})
      : {
          ...(existing?.rawConfigs ?? {}),
          [location.harness]: portableRawConfig,
        };
    const discoveredFrom = [
      ...new Set([
        ...(existing?.discoveredFrom ?? []),
        `${location.harness}:${mcpLocationIdentity(location)}`,
      ]),
    ];
    const secretRequirements = Object.entries(rawConfigs)
      .flatMap(([harness, raw]) => {
        if (harness !== "claude" && harness !== "codex") return [];
        const config = mcpConfigFromRawForHarness(harness, raw);
        return config ? portableizeMcpConfig(config).requirements : [];
      })
      .filter(
        (requirement, index, all) =>
          all.findIndex((candidate) => candidate.id === requirement.id) === index,
      )
      .sort((left, right) => left.id.localeCompare(right.id));
    persistDefinition(
      managed
        ? { ...existing, discoveredFrom }
        : {
            id: definitionId,
            name: location.name,
            desc: existing?.desc ?? `MCP server discovered in ${location.harness} config.`,
            transport: location.transport,
            source: existing?.source ?? "discovered",
            repo: existing?.repo ?? null,
            version: mcpSha(portable.template),
            command: portable.template.command ?? existing?.command,
            args: portable.template.args ?? existing?.args ?? [],
            url: portable.template.url ?? existing?.url,
            env: [...new Set([...(existing?.env ?? []), ...location.env])].sort(),
            headers: [...new Set([...(existing?.headers ?? []), ...location.headers])].sort(),
            templates: rawConfigs,
            secretRequirements,
            secretReferences: existing?.secretReferences ?? {},
            installCommand: existing?.installCommand,
            discoveredFrom,
            rawConfigs,
            createdAt: existing?.createdAt ?? seenAt,
            updatedAt: seenAt,
          },
    );
    persistActivation({
      id: stableId(
        `mcp-activation:${hostId}:${location.harness}:${location.scope}:${mcpLocationIdentity(location)}:${location.name}`,
      ),
      definitionId,
      name: location.name,
      harness: location.harness,
      scope: location.scope,
      hostId,
      contextId: location.contextId,
      path: location.path,
      projectPath: location.projectPath,
      transport: location.transport,
      enabled: location.enabled,
      status: location.enabled ? "active" : "disabled",
      hash: location.sha,
      env: location.env,
      headers: location.headers,
      command: portable.template.command,
      args: portable.template.args ?? [],
      url: portable.template.url,
      rawConfig: portableRawConfig,
      createdAt: seenAt,
      lastSeenAt: seenAt,
    });
  }
}
