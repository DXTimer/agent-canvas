import type {
  FleetReadMeta,
  HostRecord,
  LibraryMcpVariant,
  LibraryManagedSkill,
  LibraryPreset,
  LibrarySetup,
  LibrarySkillTranslation,
  LibrarySkillTranslationLink,
  LibrarySkillVariant,
  LibrarySnapshotResponse,
} from "@agent-canvas/shared";
import type { FetchSignedJson } from "../hosts/fleet-fan-out";
import type { McpLocation } from "./mcp-config";
import type { McpActivationWithRawConfig, McpDefinitionWithRawConfigs } from "./records";
import type { SkillLocation } from "./local-discovery";
import { buildLocalLibrarySnapshot } from "./local-snapshot";
import { fleetLibrarySnapshot } from "./fleet-snapshot";

type CreateDaemonLibrarySnapshotActionsOptions = {
  restartNeededMcpIds: Set<string>;
  updateDerivedSkillTranslationStatuses: () => void;
  upsertHost: () => HostRecord;
  discoverLocalSkills: () => SkillLocation[];
  discoverLocalMcps: () => McpLocation[];
  upsertSkillVariantsFromLocations: (locations: SkillLocation[]) => LibrarySkillVariant[];
  upsertMcpVariantsFromLocations: (locations: McpLocation[]) => LibraryMcpVariant[];
  importMcpLocationsToRegistry: (locations: McpLocation[]) => void;
  refreshSkillTranslationLinkStatuses: (
    variants: LibrarySkillVariant[],
  ) => LibrarySkillTranslationLink[];
  listLocalSkillTranslations: () => LibrarySkillTranslation[];
  listMcpDefinitions: () => McpDefinitionWithRawConfigs[];
  listMcpActivations: () => McpActivationWithRawConfig[];
  listManagedSkills: () => LibraryManagedSkill[];
  listSetups: () => LibrarySetup[];
  listPresets: () => LibraryPreset[];
  pairedRemoteHosts: (options?: { includeErrored?: boolean }) => HostRecord[];
  fetchSignedJson: FetchSignedJson;
};

export function createDaemonLibrarySnapshotActions({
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
  listManagedSkills,
  listSetups,
  listPresets,
  pairedRemoteHosts,
  fetchSignedJson,
}: CreateDaemonLibrarySnapshotActionsOptions) {
  function localLibrarySnapshot(): LibrarySnapshotResponse {
    updateDerivedSkillTranslationStatuses();
    const localHost = upsertHost();
    const discoveredSkills = discoverLocalSkills();
    const discoveredMcps = discoverLocalMcps();
    const currentVariants = upsertSkillVariantsFromLocations(discoveredSkills);
    const currentMcpVariants = upsertMcpVariantsFromLocations(discoveredMcps);
    importMcpLocationsToRegistry(discoveredMcps);
    const links = refreshSkillTranslationLinkStatuses(currentVariants);
    return buildLocalLibrarySnapshot({
      localHost,
      discoveredSkills,
      currentVariants,
      translationLinks: links,
      translations: listLocalSkillTranslations(),
      definitions: listMcpDefinitions(),
      activations: listMcpActivations(),
      currentMcpVariants,
      restartNeededMcpIds,
      managedSkills: listManagedSkills(),
      setups: listSetups(),
      presets: listPresets(),
    });
  }

  async function fleetLibrary(): Promise<LibrarySnapshotResponse & FleetReadMeta> {
    return fleetLibrarySnapshot({
      localSnapshot: localLibrarySnapshot,
      remoteHosts: pairedRemoteHosts({ includeErrored: false }),
      fetchRemoteSnapshot: (host) =>
        fetchSignedJson<LibrarySnapshotResponse>(host, `${host.address}/api/library?scope=local`),
    });
  }

  return { localLibrarySnapshot, fleetLibrary };
}
