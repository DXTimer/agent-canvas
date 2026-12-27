import type {
  FilesystemContextRecord,
  HostRecord,
  LibraryActionResponse,
  LibrarySkillSyncRequest,
  LibrarySkillImportRequest,
  LibraryPresetRequest,
  LibrarySetupRequest,
  LibrarySetupApplyRequest,
  LibraryTakeUnderManagementRequest,
  LibrarySkillTranslationLinkSyncRequest,
  LibrarySkillTranslateRequest,
  LibraryMcpActivationRequest,
  ProjectDeploymentRecord,
  SessionRecord,
  LibraryAssetRef,
  StartSessionRequest,
  StartSessionResponse,
} from "@agent-canvas/shared";
import { createLibraryMcpActions } from "./mcp-actions";
import {
  definitionFromPortableMcpPayload,
  isNewerMcpDefinition,
  portableMcpPayload,
  type McpPayload,
} from "./mcp-portable-payload";
import { syncMcpPayloadToRemoteHost } from "./remote-sync-actions";
import { createLibraryPayloadSyncActions } from "./payload-sync-actions";
import { createSkillTranslationActionRouter } from "./skill-translation-action-router";
import { createSkillTranslationLocalActions } from "./skill-translation-local-actions";
import type { SkillPayload } from "./local-discovery";
import { httpError } from "../http";
import { createDaemonLibrarySnapshotActions } from "./daemon-library-snapshots";
import { createManagedSkillActions } from "./managed-skill-actions";
import { createLibraryCompositionActions } from "./composition-actions";
import { createLibrarySetupApplyActions } from "./setup-apply-actions";
import { createLibraryRemoteHostResolvers } from "./daemon-library-remote-hosts";
import { createDaemonLibraryMcpPublicActions } from "./daemon-library-mcp-public-actions";
import {
  createDaemonLibraryLocalAccess,
  type LibraryActionDatabase,
} from "./daemon-library-local-access";
import {
  sourceMcpPayload as resolveSourceMcpPayload,
  sourceSkillPayload as resolveSourceSkillPayload,
} from "./source-payloads";

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

type CreateDaemonLibraryActionsOptions = {
  skillsManagerEnabled?: boolean;
  db: LibraryActionDatabase;
  hostId: string;
  dataDir: string;
  repoRoot: string;
  restartNeededMcpIds: Set<string>;
  localProjectDeployments: () => ProjectDeploymentRecord[];
  listHosts: () => HostRecord[];
  upsertHost: () => HostRecord;
  pairedRemoteHosts: () => HostRecord[];
  markHostFetchFailed: (host: HostRecord) => void;
  fetchSignedJson: FetchSignedJson;
  persistContext: (context: FilesystemContextRecord) => void;
  createLocalSession: (request: StartSessionRequest) => Promise<StartSessionResponse>;
  getSession: (sessionId: string) => SessionRecord | undefined;
  now: () => string;
};

export function createDaemonLibraryActions({
  skillsManagerEnabled,
  db,
  hostId,
  dataDir,
  repoRoot,
  restartNeededMcpIds,
  localProjectDeployments,
  listHosts,
  upsertHost,
  pairedRemoteHosts,
  markHostFetchFailed,
  fetchSignedJson,
  persistContext,
  createLocalSession,
  getSession,
  now,
}: CreateDaemonLibraryActionsOptions) {
  const localAccess = createDaemonLibraryLocalAccess({
    db,
    hostId,
    dataDir,
    repoRoot,
    localProjectDeployments,
    getSession,
    now,
  });
  const {
    mcpRegistry,
    managedSkills,
    compositions,
    skillTranslationLocations,
    discoverLocalSkills,
    writeSkillPayload,
    removeSkillPayload,
    removeSkillLocation,
    discoverLocalMcps,
    persistSkillVariant,
    upsertSkillVariantsFromLocations,
    upsertMcpVariantsFromLocations,
    listMcpDefinitions,
    listMcpActivations,
    importMcpLocationsToRegistry,
    listLocalSkillTranslationLinks,
    persistSkillTranslationLink,
    refreshSkillTranslationLinkStatuses,
    listLocalSkillTranslations,
    persistSkillTranslation,
    updateSkillTranslation,
    updateDerivedSkillTranslationStatuses,
  } = localAccess;
  const librarySnapshots = createDaemonLibrarySnapshotActions({
    restartNeededMcpIds,
    updateDerivedSkillTranslationStatuses,
    upsertHost,
    discoverLocalSkills,
    discoverLocalMcps,
    upsertSkillVariantsFromLocations,
    upsertMcpVariantsFromLocations,
    importMcpLocationsToRegistry,
    refreshSkillTranslationLinkStatuses,
    listLocalSkillTranslations,
    listMcpDefinitions,
    listMcpActivations,
    listManagedSkills: managedSkills.list,
    listSetups: compositions.listSetups,
    listPresets: compositions.listPresets,
    pairedRemoteHosts,
    fetchSignedJson,
  });
  const { localLibrarySnapshot, fleetLibrary } = librarySnapshots;
  const {
    remoteHostForLibrarySkill,
    remoteHostForSkillTranslation,
    remoteHostForSkillTranslationLink,
  } = createLibraryRemoteHostResolvers({
    pairedRemoteHosts,
    fetchSignedJson,
    markHostFetchFailed,
  });
  const libraryMcpActions = createLibraryMcpActions({
    hostId,
    registry: mcpRegistry,
    restartNeededMcpIds,
    fleetLibrary,
    discoverLocalMcps,
  });
  const managedSkillActions = createManagedSkillActions({
    hostId,
    dataDir,
    now,
    registry: managedSkills,
    discoverLocalSkills,
    fleetLibrary,
    removeSkillLocation,
  });
  const compositionActions = createLibraryCompositionActions({
    hostId,
    now,
    registry: compositions,
    fleetLibrary,
  });
  const setupApplyActions = createLibrarySetupApplyActions({
    hostId,
    dataDir,
    now,
    registry: compositions,
    mcpRegistry,
    restartNeededMcpIds,
    listManagedSkills: managedSkills.list,
    discoverLocalSkills,
    discoverLocalMcps,
    writeSkillPayload,
    removeSkillPayload,
    fleetLibrary,
  });
  const libraryPayloadSyncActions = createLibraryPayloadSyncActions({
    currentHostId: hostId,
    listHosts,
    fleetLibrary,
    fetchSignedJson,
    sourceSkillPayload,
    sourceMcpPayload,
    discoverLocalSkills,
    persistMcpPayload: persistMcpPayloadIfNewer,
    writeSkillPayload,
  });
  const skillTranslationLocalActions = createSkillTranslationLocalActions({
    hostId,
    dataDir,
    now,
    locations: skillTranslationLocations,
    discoverLocalSkills,
    upsertSkillVariantsFromLocations,
    persistSkillVariant,
    listLocalSkillTranslations,
    persistSkillTranslation,
    updateSkillTranslation,
    listLocalSkillTranslationLinks,
    persistSkillTranslationLink,
    refreshSkillTranslationLinkStatuses,
    updateDerivedSkillTranslationStatuses,
    persistContext,
    createLocalSession,
    fleetLibrary,
  });
  const skillTranslationActionRouter = createSkillTranslationActionRouter({
    hasLocalSource: (skillId, request) =>
      Boolean(skillTranslationLocations.chooseSourceLocation(skillId, request)),
    hasLocalTranslation: (translationId) =>
      listLocalSkillTranslations().some((translation) => translation.id === translationId),
    hasLocalTranslationLink: (linkId) =>
      listLocalSkillTranslationLinks().some((link) => link.id === linkId),
    createLocalTranslation: createLocalSkillTranslation,
    promoteLocalTranslation: promoteLocalSkillTranslation,
    syncLocalTranslationLink: syncLocalSkillTranslationLink,
    remoteHostForLibrarySkill,
    remoteHostForSkillTranslation,
    remoteHostForSkillTranslationLink,
    fetchSignedJson,
    fleetLibrary,
  });
  const libraryMcpPublicActions = createDaemonLibraryMcpPublicActions({
    libraryMcpActions,
    libraryPayloadSyncActions,
    discoverLocalMcps,
    importMcpLocationsToRegistry,
    fleetLibrary,
  });

  function sourceSkillPayload(skillId: string, provided?: SkillPayload, sourceVariantId?: string) {
    return resolveSourceSkillPayload({
      skillId,
      provided,
      sourceVariantId,
      discoverLocalSkills,
    });
  }

  function persistMcpPayloadIfNewer(payload: McpPayload) {
    const incoming = definitionFromPortableMcpPayload(payload);
    const existing = mcpRegistry.getDefinition(incoming.id);
    if (!existing || isNewerMcpDefinition(incoming, existing)) {
      mcpRegistry.persistDefinition(incoming);
    }
  }

  async function sourceMcpPayload(mcpId: string, provided?: McpPayload) {
    if (provided) {
      return resolveSourceMcpPayload({
        mcpId,
        provided,
        getDefinition: mcpRegistry.getDefinition,
      });
    }
    const fleetDefinition = (await fleetLibrary()).mcps.find(
      (candidate) => candidate.id === mcpId,
    )?.definition;
    if (fleetDefinition) {
      return portableMcpPayload(definitionFromPortableMcpPayload({ definition: fleetDefinition }));
    }
    return resolveSourceMcpPayload({ mcpId, getDefinition: mcpRegistry.getDefinition });
  }

  async function createLocalSkillTranslation(
    skillId: string,
    request: LibrarySkillTranslateRequest,
  ): Promise<LibraryActionResponse> {
    return skillTranslationLocalActions.createTranslation(skillId, request);
  }

  async function promoteLocalSkillTranslation(
    translationId: string,
  ): Promise<LibraryActionResponse> {
    return skillTranslationLocalActions.promoteTranslation(translationId);
  }

  async function syncLocalSkillTranslationLink(
    linkId: string,
    request: LibrarySkillTranslationLinkSyncRequest = {},
  ): Promise<LibraryActionResponse> {
    return skillTranslationLocalActions.syncTranslationLink(linkId, request);
  }

  async function syncLibrarySkill(
    skillId: string,
    request: LibrarySkillSyncRequest & { source?: SkillPayload } = {},
  ): Promise<LibraryActionResponse> {
    const hasLocalSource =
      Boolean(request.source) ||
      discoverLocalSkills().some(
        (location) =>
          location.skillId === skillId &&
          (!request.sourceVariantId || location.id === request.sourceVariantId),
      );
    if (!hasLocalSource) {
      const remote = await remoteHostForLibrarySkill(skillId, request.sourceVariantId);
      if (!remote) {
        throw httpError(404, `Unknown skill source: ${request.sourceVariantId ?? skillId}`);
      }
      const response = await fetchSignedJson<LibraryActionResponse>(
        remote,
        `${remote.address}/api/library/skills/${encodeURIComponent(skillId)}/sync`,
        30_000,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
        },
      );
      return { ...response, library: await fleetLibrary() };
    }
    return libraryPayloadSyncActions.syncSkill(skillId, request);
  }

  async function importLibrarySkill(
    skillId: string,
    request: LibrarySkillImportRequest,
  ): Promise<LibraryActionResponse> {
    const hasLocalSource = discoverLocalSkills().some(
      (location) => location.skillId === skillId && location.id === request.sourceVariantId,
    );
    if (!hasLocalSource) {
      const remote = await remoteHostForLibrarySkill(skillId, request.sourceVariantId);
      if (!remote) throw httpError(404, `Unknown skill source: ${request.sourceVariantId}`);
      await fetchSignedJson<LibraryActionResponse>(
        remote,
        `${remote.address}/api/library/skills/${encodeURIComponent(skillId)}/import`,
        30_000,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
        },
      );
      return { library: await fleetLibrary() };
    }
    if (skillsManagerEnabled)
      throw httpError(
        409,
        "Import this skill from Library → Skills on its owning host. Skills Manager owns the canonical Library.",
      );
    return managedSkillActions.importSkill(skillId, request);
  }

  async function previewLibrarySetup(request: LibrarySetupRequest): Promise<LibraryActionResponse> {
    return compositionActions.previewSetup(request);
  }

  async function saveLibrarySetup(request: LibrarySetupRequest): Promise<LibraryActionResponse> {
    await ensureMcpDefinitionsOnHost(request.items, request.target.hostId);
    if (request.target.hostId === hostId) return compositionActions.saveSetup(request);
    const remote = listHosts().find(
      (host) => host.id === request.target.hostId && host.pairing?.state === "paired",
    );
    if (!remote) throw httpError(404, `Unknown setup host: ${request.target.hostId}`);
    await fetchSignedJson<LibraryActionResponse>(
      remote,
      `${remote.address}/api/library/setups`,
      30_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
    return { library: await fleetLibrary() };
  }

  async function ensureMcpDefinitionsOnHost(items: LibraryAssetRef[], targetHostId: string) {
    const mcpIds = items.filter((item) => item.kind === "mcp").map((item) => item.assetId);
    if (!mcpIds.length) return;
    const library = await fleetLibrary();
    const definitions = mcpIds.map((mcpId) => {
      const mcp = library.mcps.find((candidate) => candidate.id === mcpId);
      if (!mcp) throw httpError(409, `MCP definition is unavailable: ${mcpId}`);
      return mcp.definition;
    });
    if (targetHostId === hostId) {
      for (const definition of definitions) {
        persistMcpPayloadIfNewer({ definition });
      }
      return;
    }
    const target = listHosts().find(
      (candidate) => candidate.id === targetHostId && candidate.pairing?.state === "paired",
    );
    if (!target) throw httpError(404, `Unknown Library host: ${targetHostId}`);
    for (const definition of definitions) {
      await syncMcpPayloadToRemoteHost(fetchSignedJson, target, definition.id, { definition });
    }
  }

  async function prepareSessionLibraryAssets(request: StartSessionRequest) {
    const overlay = request.launchOptions?.libraryOverlay;
    if (!overlay) return;
    await ensureMcpDefinitionsOnHost(overlay.items, request.hostId ?? hostId);
  }

  async function activateLibraryMcp(
    definitionId: string,
    request: LibraryMcpActivationRequest,
  ): Promise<LibraryActionResponse> {
    await ensureMcpDefinitionsOnHost([{ kind: "mcp", assetId: definitionId }], hostId);
    return libraryMcpPublicActions.activateLibraryMcp(definitionId, request);
  }

  async function applyLibrarySetup(
    id: string,
    request: LibrarySetupApplyRequest = {},
  ): Promise<LibraryActionResponse> {
    if (compositions.getSetup(id)) return setupApplyActions.applySetup(id, request);
    const setup = (await fleetLibrary()).setups.find((candidate) => candidate.id === id);
    const remote = setup && listHosts().find((host) => host.id === setup.target.hostId);
    if (!remote) throw httpError(404, `Unknown setup: ${id}`);
    await fetchSignedJson<LibraryActionResponse>(
      remote,
      `${remote.address}/api/library/setups/${encodeURIComponent(id)}/apply`,
      30_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
    return { library: await fleetLibrary() };
  }

  async function createLibraryPreset(
    request: LibraryPresetRequest,
  ): Promise<LibraryActionResponse> {
    return compositionActions.createPreset(request);
  }

  async function updateLibraryPreset(
    id: string,
    request: LibraryPresetRequest,
  ): Promise<LibraryActionResponse> {
    if (compositions.getPreset(id)) return compositionActions.updatePreset(id, request);
    const preset = (await fleetLibrary()).presets.find((candidate) => candidate.id === id);
    const remote = preset && listHosts().find((host) => host.id === preset.ownerHostId);
    if (!remote) throw httpError(404, `Unknown preset: ${id}`);
    await fetchSignedJson<LibraryActionResponse>(
      remote,
      `${remote.address}/api/library/presets/${encodeURIComponent(id)}`,
      30_000,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
    return { library: await fleetLibrary() };
  }

  async function deleteLibraryPreset(id: string): Promise<LibraryActionResponse> {
    if (compositions.getPreset(id)) return compositionActions.deletePreset(id);
    const preset = (await fleetLibrary()).presets.find((candidate) => candidate.id === id);
    const remote = preset && listHosts().find((host) => host.id === preset.ownerHostId);
    if (!remote) throw httpError(404, `Unknown preset: ${id}`);
    await fetchSignedJson<LibraryActionResponse>(
      remote,
      `${remote.address}/api/library/presets/${encodeURIComponent(id)}`,
      30_000,
      { method: "DELETE" },
    );
    return { library: await fleetLibrary() };
  }

  async function takeLibraryUnderManagement(
    request: LibraryTakeUnderManagementRequest = {},
  ): Promise<LibraryActionResponse> {
    if (request.hostId && request.hostId !== hostId) {
      const remote = listHosts().find(
        (candidate) => candidate.id === request.hostId && candidate.pairing?.state === "paired",
      );
      if (!remote) throw httpError(404, `Unknown Library host: ${request.hostId}`);
      const response = await fetchSignedJson<LibraryActionResponse>(
        remote,
        `${remote.address}/api/library/take-under-management`,
        60_000,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...request, hostId: undefined }),
        },
      );
      return { ...response, library: await fleetLibrary() };
    }
    if (request.scope === "project" && !request.projectPath?.trim()) {
      throw httpError(400, "A project path is required for project-scoped import.");
    }
    const includeSkills = request.includeSkills !== false;
    const includeMcps = request.includeMcps !== false;
    const matchesTarget = (location: { harness: string; scope: string; projectPath?: string }) =>
      (!request.harness || location.harness === request.harness) &&
      (!request.scope || location.scope === request.scope) &&
      (request.scope !== "project" || location.projectPath === request.projectPath);
    const summary: NonNullable<LibraryActionResponse["takeUnderManagement"]> = {
      importedSkills: 0,
      removedSkillPlacements: 0,
      importedMcps: 0,
      removedMcpPlacements: 0,
      skipped: [],
    };

    if (includeSkills) {
      const sources = discoverLocalSkills().filter(matchesTarget);
      for (const source of sources) {
        try {
          await managedSkillActions.importSkill(source.skillId, {
            sourceVariantId: source.id,
            removeSource: request.removeSources === true,
          });
          summary.importedSkills += 1;
          if (request.removeSources) summary.removedSkillPlacements += 1;
        } catch (error) {
          summary.skipped.push({
            kind: "skill",
            name: source.name,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    if (includeMcps) {
      const locations = discoverLocalMcps().filter(matchesTarget);
      importMcpLocationsToRegistry(locations, now());
      summary.importedMcps = new Set(locations.map((location) => location.name)).size;
      if (request.removeSources) {
        for (const location of locations) {
          const activation = mcpRegistry
            .listActivations()
            .find(
              (candidate) =>
                candidate.name === location.name &&
                candidate.harness === location.harness &&
                candidate.scope === location.scope &&
                candidate.path === location.path,
            );
          if (!activation) {
            summary.skipped.push({
              kind: "mcp",
              name: location.name,
              reason: "Imported MCP activation could not be resolved.",
            });
            continue;
          }
          try {
            await libraryMcpActions.yank(activation.id, { mode: "remove" });
            summary.removedMcpPlacements += 1;
          } catch (error) {
            summary.skipped.push({
              kind: "mcp",
              name: location.name,
              reason: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
    }
    return { library: await fleetLibrary(), takeUnderManagement: summary };
  }

  async function translateLibrarySkill(
    skillId: string,
    request: LibrarySkillTranslateRequest,
  ): Promise<LibraryActionResponse> {
    return skillTranslationActionRouter.translateSkill(skillId, request);
  }

  async function promoteSkillTranslation(translationId: string): Promise<LibraryActionResponse> {
    return skillTranslationActionRouter.promoteTranslation(translationId);
  }

  async function syncSkillTranslationLink(
    linkId: string,
    request: LibrarySkillTranslationLinkSyncRequest = {},
  ): Promise<LibraryActionResponse> {
    return skillTranslationActionRouter.syncTranslationLink(linkId, request);
  }

  return {
    localLibrarySnapshot,
    fleetLibrary,
    syncLibrarySkill,
    importLibrarySkill,
    previewLibrarySetup,
    saveLibrarySetup,
    applyLibrarySetup,
    createLibraryPreset,
    updateLibraryPreset,
    deleteLibraryPreset,
    takeLibraryUnderManagement,
    translateLibrarySkill,
    promoteSkillTranslation,
    syncSkillTranslationLink,
    prepareSessionLibraryAssets,
    ensureMcpDefinitionsOnHost,
    ...libraryMcpPublicActions,
    activateLibraryMcp,
  };
}
