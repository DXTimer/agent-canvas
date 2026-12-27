import type {
  LibraryActionResponse,
  LibraryMcpActivation,
  LibraryAppliedAssetRef,
  LibraryManagedSkill,
  LibrarySetup,
  LibrarySetupApplyRequest,
  LibrarySnapshotResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { stableId } from "../system/ids";
import { previewLibraryComposition } from "./composition-actions";
import type { SkillLocation, SkillPayload } from "./local-discovery";
import { skillPayloadFromLocation } from "./local-discovery";
import { readManagedSkillPayload } from "./managed-skill-files";
import type { McpLocation, McpServerConfig } from "./mcp-config";
import { mcpSha, mcpTransport } from "./mcp-config";
import { removeMcpPayload, writeMcpActivationConfig, writeMcpPayload } from "./mcp-installation";
import type { McpActivationWithRawConfig, McpDefinitionWithRawConfigs } from "./records";
import { mcpRawConfigForHarness } from "./variant-mappers";

type SetupRegistry = {
  getSetup: (id: string) => LibrarySetup | undefined;
  persistSetup: (setup: LibrarySetup) => void;
};

type McpRegistry = {
  getDefinition: (id: string) => McpDefinitionWithRawConfigs | undefined;
  listActivations: (definitionId?: string) => LibraryMcpActivation[];
  persistActivation: (activation: LibraryMcpActivation) => void;
  deleteActivation: (activationId: string) => void;
};

type Rollback = () => void;

function skillAtTarget(
  locations: SkillLocation[],
  hostId: string,
  setup: LibrarySetup,
  name: string,
  skillId?: string,
) {
  return locations.find(
    (location) =>
      (location.name === name || (skillId && location.skillId === skillId)) &&
      location.harness === setup.target.harness &&
      location.scope === setup.target.scope &&
      (setup.target.scope === "global" ||
        location.contextId === setup.target.contextId ||
        location.projectPath === setup.target.projectPath ||
        Boolean(setup.target.projectPath && location.dir.startsWith(setup.target.projectPath))) &&
      hostId === setup.target.hostId,
  );
}

function mcpAtTarget(locations: McpLocation[], hostId: string, setup: LibrarySetup, name: string) {
  return locations.find(
    (location) =>
      location.name === name &&
      location.harness === setup.target.harness &&
      location.scope === setup.target.scope &&
      (setup.target.scope === "global" ||
        location.contextId === setup.target.contextId ||
        location.projectPath === setup.target.projectPath) &&
      hostId === setup.target.hostId,
  );
}

function activationAtTarget(
  activations: LibraryMcpActivation[],
  setup: LibrarySetup,
  name: string,
) {
  return activations.find(
    (activation) =>
      activation.name === name &&
      activation.hostId === setup.target.hostId &&
      activation.harness === setup.target.harness &&
      activation.scope === setup.target.scope &&
      (setup.target.scope === "global" ||
        activation.contextId === setup.target.contextId ||
        activation.projectPath === setup.target.projectPath),
  );
}

function cloneConfig(config: McpServerConfig): McpServerConfig {
  return structuredClone(config);
}

export function createLibrarySetupApplyActions({
  hostId,
  dataDir,
  now,
  registry,
  mcpRegistry,
  restartNeededMcpIds,
  listManagedSkills,
  discoverLocalSkills,
  discoverLocalMcps,
  writeSkillPayload,
  removeSkillPayload,
  fleetLibrary,
}: {
  hostId: string;
  dataDir: string;
  now: () => string;
  registry: SetupRegistry;
  mcpRegistry: McpRegistry;
  restartNeededMcpIds: Set<string>;
  listManagedSkills: () => LibraryManagedSkill[];
  discoverLocalSkills: () => SkillLocation[];
  discoverLocalMcps: () => McpLocation[];
  writeSkillPayload: (
    payload: SkillPayload,
    harness: LibrarySetup["target"]["harness"],
    scope: LibrarySetup["target"]["scope"],
    projectPath?: string,
    replace?: boolean,
  ) => void;
  removeSkillPayload: (
    name: string,
    harness: LibrarySetup["target"]["harness"],
    scope: LibrarySetup["target"]["scope"],
    projectPath?: string,
  ) => boolean;
  fleetLibrary: () => Promise<LibrarySnapshotResponse>;
}) {
  async function applySetup(
    id: string,
    request: LibrarySetupApplyRequest = {},
  ): Promise<LibraryActionResponse> {
    const setup = registry.getSetup(id);
    if (!setup) throw httpError(404, `Unknown setup: ${id}`);
    if (setup.target.hostId !== hostId)
      throw httpError(400, "Setup must be applied on its target host.");
    if (request.expectedUpdatedAt && request.expectedUpdatedAt !== setup.updatedAt) {
      throw httpError(
        409,
        "Setup changed after it was reviewed. Preview it again before applying.",
      );
    }

    const library = await fleetLibrary();
    const preview = previewLibraryComposition(library, {
      name: setup.name,
      target: setup.target,
      items: setup.items,
    });
    const missing = preview.changes.filter((change) => change.action === "missing");
    if (missing.length) {
      throw httpError(
        409,
        `Setup has missing assets: ${missing.map((change) => change.name).join(", ")}`,
      );
    }
    const conflicts = preview.changes.filter((change) => change.action === "conflict");
    if (conflicts.length && !request.overwriteConflicts) {
      throw httpError(
        409,
        `Setup has conflicts: ${conflicts.map((change) => change.name).join(", ")}. Confirm overwrite first.`,
      );
    }

    const managedSkills = listManagedSkills();
    const desiredSkills = new Map(
      setup.items
        .filter((item) => item.kind === "skill")
        .map((item) => [item.assetId, managedSkills.find((asset) => asset.id === item.assetId)]),
    );
    for (const [assetId, asset] of desiredSkills) {
      if (!asset) {
        throw httpError(
          409,
          `Skill ${assetId} is owned by another host. Import it on ${hostId} before applying this setup.`,
        );
      }
      readManagedSkillPayload(dataDir, asset);
    }
    const desiredMcps = new Map(
      setup.items
        .filter((item) => item.kind === "mcp")
        .map((item) => [item.assetId, mcpRegistry.getDefinition(item.assetId)]),
    );
    for (const [assetId, definition] of desiredMcps) {
      if (!definition) {
        throw httpError(
          409,
          `MCP ${assetId} is not registered on ${hostId}. Import its definition before applying this setup.`,
        );
      }
    }

    const rollbacks: Rollback[] = [];
    try {
      for (const change of preview.changes) {
        if (change.action === "keep") continue;
        if (change.action === "remove") {
          const applied = setup.appliedItems.find(
            (item) => item.kind === change.item.kind && item.assetId === change.item.assetId,
          );
          if (applied) removeAppliedItem(setup, applied, request, rollbacks);
          continue;
        }
        if (change.item.kind === "skill") {
          installSkill(setup, desiredSkills.get(change.item.assetId)!, rollbacks);
        } else {
          installMcp(setup, desiredMcps.get(change.item.assetId)!, rollbacks);
        }
      }

      const appliedItems = appliedBaseline(setup, desiredSkills, desiredMcps);
      const timestamp = now();
      const appliedSetup: LibrarySetup = {
        ...setup,
        appliedItems,
        status: "applied",
        lastAppliedAt: timestamp,
        updatedAt: timestamp,
      };
      registry.persistSetup(appliedSetup);
      return { library: await fleetLibrary(), setup: appliedSetup, preview };
    } catch (error) {
      const rollbackErrors: string[] = [];
      for (const rollback of rollbacks.reverse()) {
        try {
          rollback();
        } catch (rollbackError) {
          rollbackErrors.push(
            rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
          );
        }
      }
      if (rollbackErrors.length) {
        registry.persistSetup({ ...setup, status: "drift", updatedAt: now() });
        throw httpError(
          500,
          `Setup apply failed and rollback was incomplete: ${rollbackErrors.join("; ")}`,
        );
      }
      throw error;
    }
  }

  function installSkill(setup: LibrarySetup, asset: LibraryManagedSkill, rollbacks: Rollback[]) {
    const existing = skillAtTarget(discoverLocalSkills(), hostId, setup, asset.name, asset.skillId);
    const previous = existing ? skillPayloadFromLocation(existing) : undefined;
    const payload = readManagedSkillPayload(dataDir, asset);
    writeSkillPayload(
      payload,
      setup.target.harness,
      setup.target.scope,
      setup.target.projectPath,
      Boolean(existing),
    );
    rollbacks.push(() => {
      if (previous) {
        writeSkillPayload(
          previous,
          setup.target.harness,
          setup.target.scope,
          setup.target.projectPath,
          true,
        );
      } else {
        removeSkillPayload(
          asset.name,
          setup.target.harness,
          setup.target.scope,
          setup.target.projectPath,
        );
      }
    });
  }

  function installMcp(
    setup: LibrarySetup,
    definition: McpDefinitionWithRawConfigs,
    rollbacks: Rollback[],
  ) {
    const existing = mcpAtTarget(discoverLocalMcps(), hostId, setup, definition.name);
    const previousConfig = existing ? cloneConfig(existing.config) : undefined;
    const previousActivation = activationAtTarget(
      mcpRegistry.listActivations(definition.id),
      setup,
      definition.name,
    );
    const { path, scope, enabled, config } = writeMcpActivationConfig(definition, {
      harness: setup.target.harness,
      scope: setup.target.scope,
      projectPath: setup.target.projectPath,
      enabled: true,
    });
    const timestamp = now();
    const activation: McpActivationWithRawConfig = {
      id: stableId(
        `mcp-activation:${hostId}:${setup.target.harness}:${scope}:${path}:${definition.name}`,
      ),
      definitionId: definition.id,
      name: definition.name,
      harness: setup.target.harness,
      scope,
      hostId,
      contextId: setup.target.contextId,
      path,
      projectPath: setup.target.projectPath,
      transport: mcpTransport(config, config.type ?? config.transport),
      enabled,
      status: "active",
      hash: mcpSha(config),
      env: Object.keys(config.env ?? {}),
      headers: Object.keys(config.headers ?? {}),
      command: config.command,
      args: config.args ?? [],
      url: config.url,
      rawConfig: mcpRawConfigForHarness(setup.target.harness, config),
      createdAt: previousActivation?.createdAt ?? timestamp,
      lastSeenAt: timestamp,
    };
    mcpRegistry.persistActivation(activation);
    restartNeededMcpIds.add(definition.id);
    rollbacks.push(() => {
      if (previousConfig) {
        writeMcpPayload(
          { name: definition.name, config: previousConfig },
          setup.target.harness,
          setup.target.scope,
          setup.target.projectPath,
        );
      } else {
        removeMcpPayload(
          definition.name,
          setup.target.harness,
          setup.target.scope,
          setup.target.projectPath,
        );
      }
      if (previousActivation) mcpRegistry.persistActivation(previousActivation);
      else mcpRegistry.deleteActivation(activation.id);
    });
  }

  function removeAppliedItem(
    setup: LibrarySetup,
    applied: LibraryAppliedAssetRef,
    request: LibrarySetupApplyRequest,
    rollbacks: Rollback[],
  ) {
    if (applied.kind === "skill") {
      const asset = listManagedSkills().find((candidate) => candidate.id === applied.assetId);
      const existing = skillAtTarget(
        discoverLocalSkills(),
        hostId,
        setup,
        applied.name,
        asset?.skillId,
      );
      if (!existing) return;
      if (existing.sha !== applied.revision && !request.overwriteConflicts) {
        throw httpError(409, `${applied.name} changed after the setup applied it.`);
      }
      const previous = skillPayloadFromLocation(existing);
      removeSkillPayload(
        applied.name,
        setup.target.harness,
        setup.target.scope,
        setup.target.projectPath,
      );
      rollbacks.push(() =>
        writeSkillPayload(
          previous,
          setup.target.harness,
          setup.target.scope,
          setup.target.projectPath,
          true,
        ),
      );
      return;
    }

    const existing = mcpAtTarget(discoverLocalMcps(), hostId, setup, applied.name);
    if (!existing) return;
    if (existing.sha !== applied.revision && !request.overwriteConflicts) {
      throw httpError(409, `${applied.name} changed after the setup applied it.`);
    }
    const previousConfig = cloneConfig(existing.config);
    const previousActivation = activationAtTarget(
      mcpRegistry.listActivations(applied.assetId),
      setup,
      applied.name,
    );
    removeMcpPayload(
      applied.name,
      setup.target.harness,
      setup.target.scope,
      setup.target.projectPath,
    );
    if (previousActivation) {
      mcpRegistry.persistActivation({
        ...previousActivation,
        enabled: false,
        status: "yanked",
        lastSeenAt: now(),
      });
    }
    restartNeededMcpIds.add(applied.assetId);
    rollbacks.push(() => {
      writeMcpPayload(
        { name: applied.name, config: previousConfig },
        setup.target.harness,
        setup.target.scope,
        setup.target.projectPath,
      );
      if (previousActivation) mcpRegistry.persistActivation(previousActivation);
    });
  }

  function appliedBaseline(
    setup: LibrarySetup,
    desiredSkills: Map<string, LibraryManagedSkill | undefined>,
    desiredMcps: Map<string, McpDefinitionWithRawConfigs | undefined>,
  ): LibraryAppliedAssetRef[] {
    const skills = discoverLocalSkills();
    const mcps = discoverLocalMcps();
    return setup.items.map((item) => {
      if (item.kind === "skill") {
        const asset = desiredSkills.get(item.assetId)!;
        const location = skillAtTarget(skills, hostId, setup, asset.name, asset.skillId);
        if (!location) throw httpError(500, `Applied skill could not be verified: ${asset.name}`);
        return {
          kind: "skill",
          assetId: item.assetId,
          revision: location.sha,
          name: asset.name,
        };
      }
      const definition = desiredMcps.get(item.assetId)!;
      const location = mcpAtTarget(mcps, hostId, setup, definition.name);
      if (!location) throw httpError(500, `Applied MCP could not be verified: ${definition.name}`);
      return {
        kind: "mcp",
        assetId: item.assetId,
        revision: location.sha,
        name: definition.name,
      };
    });
  }

  return { applySetup };
}
