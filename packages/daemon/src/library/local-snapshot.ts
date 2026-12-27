import type {
  AgentHarness,
  HostRecord,
  LibraryMachine,
  LibraryManagedSkill,
  LibraryPreset,
  LibrarySetup,
  LibraryMcp,
  LibraryMcpActivation,
  LibraryMcpDefinition,
  LibraryMcpVariant,
  LibrarySkill,
  LibrarySkillTranslation,
  LibrarySkillTranslationLink,
  LibrarySkillVariant,
  LibrarySnapshotResponse,
} from "@agent-canvas/shared";
import type { SkillLocation } from "./local-discovery";
import { mergeSkillCatalog, skillContentCatalogId } from "./skill-catalog";
import { missingMcpSecretBindings, portableizeMcpConfig } from "./mcp-secret-bindings";
import { mcpConfigFromRawForHarness } from "./mcp-definitions";
import type { McpActivationWithRawConfig, McpDefinitionWithRawConfigs } from "./records";

export type LocalLibrarySnapshotOptions = {
  localHost: HostRecord;
  discoveredSkills: SkillLocation[];
  currentVariants: LibrarySkillVariant[];
  translationLinks: LibrarySkillTranslationLink[];
  translations: LibrarySkillTranslation[];
  definitions: McpDefinitionWithRawConfigs[];
  activations: McpActivationWithRawConfig[];
  currentMcpVariants: LibraryMcpVariant[];
  restartNeededMcpIds: Set<string>;
  managedSkills: LibraryManagedSkill[];
  setups: LibrarySetup[];
  presets: LibraryPreset[];
};

export function machineForHost(host: HostRecord): LibraryMachine {
  return {
    id: host.id,
    status: host.status === "offline" ? "offline" : "live",
  };
}

function publicMcpDefinition(definition: LibraryMcpDefinition): LibraryMcpDefinition {
  const summary = portableizeMcpConfig({
    command: definition.command,
    args: definition.args,
    url: definition.url,
  }).template;
  const templates = Object.fromEntries(
    Object.entries(definition.templates ?? {}).filter(([harness, raw]) => {
      if ((harness !== "claude" && harness !== "codex") || typeof raw !== "string") return false;
      const config = mcpConfigFromRawForHarness(harness, raw);
      return Boolean(config && !Object.keys(portableizeMcpConfig(config).values).length);
    }),
  );
  return {
    id: definition.id,
    name: definition.name,
    desc: definition.desc,
    transport: definition.transport,
    source: definition.source,
    repo: definition.repo,
    version: definition.version,
    command: summary.command,
    args: summary.args ?? [],
    url: summary.url,
    env: definition.env,
    headers: definition.headers,
    templates,
    secretRequirements: definition.secretRequirements ?? [],
    secretReferences: definition.secretReferences ?? {},
    installCommand: definition.installCommand,
    discoveredFrom: definition.discoveredFrom,
    createdAt: definition.createdAt,
    updatedAt: definition.updatedAt,
  };
}

function publicMcpActivation(activation: LibraryMcpActivation): LibraryMcpActivation {
  const summary = portableizeMcpConfig({
    command: activation.command,
    args: activation.args,
    url: activation.url,
  }).template;
  return {
    id: activation.id,
    definitionId: activation.definitionId,
    name: activation.name,
    harness: activation.harness,
    scope: activation.scope,
    hostId: activation.hostId,
    contextId: activation.contextId,
    path: activation.path,
    projectPath: activation.projectPath,
    transport: activation.transport,
    enabled: activation.enabled,
    status: activation.status,
    hash: activation.hash,
    env: activation.env,
    headers: activation.headers,
    command: summary.command,
    args: summary.args ?? [],
    url: summary.url,
    lastError: activation.lastError,
    createdAt: activation.createdAt,
    lastSeenAt: activation.lastSeenAt,
  };
}

function publicMcpVariant(variant: LibraryMcpVariant): LibraryMcpVariant {
  const summary = portableizeMcpConfig({
    command: variant.command,
    args: variant.args,
    url: variant.url,
  }).template;
  return {
    ...variant,
    command: summary.command,
    args: summary.args ?? [],
    url: summary.url,
  };
}

export function buildLocalLibrarySnapshot({
  localHost,
  discoveredSkills,
  currentVariants,
  translationLinks,
  translations,
  definitions,
  activations,
  currentMcpVariants,
  restartNeededMcpIds,
  managedSkills,
  setups,
  presets,
}: LocalLibrarySnapshotOptions): LibrarySnapshotResponse {
  const translationsBySkill = new Map<string, LibrarySkillTranslation[]>();
  for (const translation of translations) {
    translationsBySkill.set(translation.skillId, [
      ...(translationsBySkill.get(translation.skillId) ?? []),
      translation,
    ]);
  }
  const variantsBySkill = new Map<string, LibrarySkillVariant[]>();
  for (const variant of currentVariants) {
    variantsBySkill.set(variant.skillId, [
      ...(variantsBySkill.get(variant.skillId) ?? []),
      variant,
    ]);
  }
  const skillsById = new Map<string, SkillLocation[]>();
  for (const skill of discoveredSkills) {
    const catalogId = skillContentCatalogId(skill.skillId, skill.sha);
    skillsById.set(catalogId, [...(skillsById.get(catalogId) ?? []), skill]);
  }
  const skills: LibrarySkill[] = [...skillsById.entries()].map(([catalogId, locations]) => {
    const first = locations[0];
    const locationIds = new Set(locations.map((location) => location.id));
    const skillVariants = (variantsBySkill.get(first.skillId) ?? []).filter((variant) =>
      locationIds.has(variant.id),
    );
    const skillLinks = translationLinks.filter(
      (link) =>
        link.skillId === first.skillId &&
        (locationIds.has(link.sourceVariantId) || locationIds.has(link.targetVariantId)),
    );
    const hasLinkDrift = skillLinks.some((link) => link.status !== "clean");
    const harnesses = [...new Set(locations.map((location) => location.harness))];
    const versions = [...new Set(locations.map((location) => location.version))];
    const translatable = (["claude", "codex"] as AgentHarness[]).filter(
      (harness) => !harnesses.includes(harness),
    );
    return {
      catalogId,
      id: first.skillId,
      name: first.name,
      desc: first.desc,
      source: "local",
      repo: null,
      scope: locations.some((location) => location.scope === "project") ? "project" : "global",
      version: first.version,
      harnesses,
      translatable,
      update: null,
      plugin: null,
      isNew: false,
      versions: versions.map((ver) => ({ ver, pass: null })),
      files: first.files,
      presets: [],
      variants: skillVariants,
      translationLinks: skillLinks,
      translations: (translationsBySkill.get(first.skillId) ?? []).filter(
        (translation) =>
          !translation.sourceVariantId || locationIds.has(translation.sourceVariantId),
      ),
      nodes: {
        [localHost.id]: {
          state: hasLinkDrift ? "drift" : "synced",
          ver: first.version,
        },
      },
    };
  });
  for (const managed of managedSkills) {
    if (
      managed.ownerHostId !== localHost.id ||
      discoveredSkills.some(
        (skill) => skill.skillId === managed.skillId && skill.sha === managed.revision,
      )
    )
      continue;
    skills.push({
      catalogId: skillContentCatalogId(managed.skillId, managed.revision),
      id: managed.skillId,
      name: managed.name,
      desc: managed.desc,
      source: "local",
      repo: null,
      scope: "global",
      version: managed.revision,
      harnesses: [],
      translatable: ["claude", "codex"],
      update: null,
      plugin: null,
      isNew: false,
      versions: [{ ver: managed.revision, pass: null }],
      files: managed.files,
      presets: presets
        .filter((preset) =>
          preset.items.some((item) => item.kind === "skill" && item.assetId === managed.id),
        )
        .map((preset) => preset.id),
      variants: [],
      translationLinks: [],
      translations: translationsBySkill.get(managed.skillId) ?? [],
      nodes: { [localHost.id]: { state: "synced", ver: managed.revision } },
    });
  }
  const activationsByDefinition = new Map<string, LibraryMcpActivation[]>();
  for (const activation of activations) {
    activationsByDefinition.set(activation.definitionId, [
      ...(activationsByDefinition.get(activation.definitionId) ?? []),
      activation,
    ]);
  }
  const mcps: LibraryMcp[] = definitions.map((definition) => {
    const definitionActivations = activationsByDefinition.get(definition.id) ?? [];
    const shas = new Set(definitionActivations.map((activation) => activation.hash));
    const activeActivations = definitionActivations.filter(
      (activation) => activation.status === "active",
    );
    const yankedActivations = definitionActivations.filter(
      (activation) => activation.status === "yanked",
    );
    const status: LibraryMcp["status"] = definitionActivations.some(
      (activation) => activation.status === "invalid",
    )
      ? "invalid"
      : shas.size > 1
        ? "drift"
        : !definitionActivations.length
          ? "registry_only"
          : activeActivations.length
            ? "active"
            : yankedActivations.length === definitionActivations.length
              ? "yanked"
              : "disabled";
    const harnesses = [...new Set(definitionActivations.map((activation) => activation.harness))];
    const variants = currentMcpVariants
      .filter((variant) => variant.mcpId === definition.id)
      .map(publicMcpVariant);
    const missingSecrets = missingMcpSecretBindings(
      definition.secretRequirements ?? [],
      definition.secretReferences ?? {},
    );
    return {
      id: definition.id,
      name: definition.name,
      desc: definition.desc,
      transport: definition.transport,
      source: definition.source === "discovered" ? "local" : definition.source,
      repo: definition.repo,
      scope: definitionActivations.some((activation) => activation.scope === "project")
        ? "project"
        : "global",
      version: definition.version,
      harnesses,
      tools: 0,
      env: definition.env,
      update: null,
      plugin: null,
      runningIn: 0,
      needsRestart: restartNeededMcpIds.has(definition.id),
      status,
      definition: publicMcpDefinition(definition),
      activations: definitionActivations.map(publicMcpActivation),
      variants,
      definitionHostIds: [localHost.id],
      readiness: {
        [localHost.id]: {
          state: missingSecrets.length
            ? "missing_secrets"
            : definition.secretRequirements?.length
              ? "references_configured"
              : "ready",
          missing: missingSecrets,
        },
      },
      nodes: {
        [localHost.id]: {
          state: status === "drift" ? "drift" : "synced",
          ver: definition.version,
        },
      },
    };
  });
  return {
    machines: [machineForHost(localHost)],
    managedSkills,
    skills: mergeSkillCatalog(skills),
    mcps: mcps.sort((a, b) => a.name.localeCompare(b.name)),
    setups,
    presets,
    plugins: [],
  };
}
