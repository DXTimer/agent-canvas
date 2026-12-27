import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentHarness,
  LibrarySkillTranslation,
  LibrarySkillTranslationLink,
  LibrarySkillVariant,
  LibraryMcpVariant,
  ProjectDeploymentRecord,
  SessionRecord,
} from "@agent-canvas/shared";
import {
  refreshSkillTranslationLinksForVariants,
  upsertDiscoveredMcpVariants,
  upsertDiscoveredSkillVariants,
} from "./discovered-variant-sync";
import {
  type LocalLibraryDiscoveryOptions,
  type SkillLocation,
  type SkillPayload,
} from "./local-discovery";
import { createLocalLibraryDiscoveryAccess } from "./local-discovery-access";
import type { McpLocation } from "./mcp-config";
import { createMcpRegistryAccess } from "./mcp-registry-access";
import {
  createSkillTranslationAccess,
  type SkillTranslationPatch,
} from "./skill-translation-access";
import { createSkillTranslationLocationAccess } from "./skill-translation-locations";
import { refreshDerivedSkillTranslationStatuses } from "./skill-translation-status-refresh";
import {
  persistMcpVariant as persistMcpVariantToStore,
  persistSkillVariant as persistSkillVariantToStore,
} from "./variant-store";
import { getManagedSkill, listManagedSkills, persistManagedSkill } from "./managed-skill-store";
import {
  deleteLibraryPreset,
  getLibraryPreset,
  getLibrarySetup,
  listLibraryPresets,
  listLibrarySetups,
  persistLibraryPreset,
  persistLibrarySetup,
} from "./composition-store";

type LibraryActionDatabaseStatement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type LibraryActionDatabase = {
  prepare(sql: string): LibraryActionDatabaseStatement;
};

export function createDaemonLibraryLocalAccess({
  db,
  hostId,
  dataDir,
  repoRoot,
  localProjectDeployments,
  getSession,
  now,
}: {
  db: LibraryActionDatabase;
  hostId: string;
  dataDir: string;
  repoRoot: string;
  localProjectDeployments: () => ProjectDeploymentRecord[];
  getSession: (sessionId: string) => SessionRecord | undefined;
  now: () => string;
}) {
  // Every discovery entry point re-evaluates these options, and a single
  // library snapshot runs skill and MCP discovery back to back, so the
  // deployment list is held for long enough to serve one request from one read.
  const DEPLOYMENTS_TTL_MS = 1_000;
  let deploymentsCache: { at: number; deployments: ProjectDeploymentRecord[] } | undefined;

  function discoveryDeployments(): ProjectDeploymentRecord[] {
    if (deploymentsCache && Date.now() - deploymentsCache.at < DEPLOYMENTS_TTL_MS) {
      return deploymentsCache.deployments;
    }
    const deployments = localProjectDeployments();
    deploymentsCache = { at: Date.now(), deployments };
    return deployments;
  }

  function localLibraryDiscoveryOptions(): LocalLibraryDiscoveryOptions {
    return {
      hostId,
      dataDir,
      repoRoot,
      deployments: discoveryDeployments(),
    };
  }

  const localDiscovery = createLocalLibraryDiscoveryAccess(localLibraryDiscoveryOptions);
  const mcpRegistry = createMcpRegistryAccess(db, hostId);
  const skillTranslations = createSkillTranslationAccess(db, now);
  const managedSkills = {
    list: () => listManagedSkills(db),
    get: (skillId: string) => getManagedSkill(db, hostId, skillId),
    persist: (skill: import("@agent-canvas/shared").LibraryManagedSkill) =>
      persistManagedSkill(db, skill),
  };
  const compositions = {
    listSetups: () => listLibrarySetups(db),
    getSetup: (id: string) => getLibrarySetup(db, id),
    persistSetup: (setup: import("@agent-canvas/shared").LibrarySetup) =>
      persistLibrarySetup(db, setup),
    listPresets: () => listLibraryPresets(db),
    getPreset: (id: string) => getLibraryPreset(db, id),
    persistPreset: (preset: import("@agent-canvas/shared").LibraryPreset) =>
      persistLibraryPreset(db, preset),
    deletePreset: (id: string) => deleteLibraryPreset(db, id),
  };
  const skillTranslationLocations = createSkillTranslationLocationAccess({
    hostId,
    now,
    discoverLocalSkills,
    skillRootForHarness,
  });

  function skillRootForHarness(
    harness: AgentHarness,
    scope: "global" | "project",
    projectPath?: string,
  ) {
    return localDiscovery.skillRootForHarness(harness, scope, projectPath);
  }

  function discoverLocalSkills(): SkillLocation[] {
    return localDiscovery.discoverSkills();
  }

  function writeSkillPayload(
    payload: SkillPayload,
    harness: AgentHarness,
    scope: "global" | "project",
    projectPath?: string,
    replace = false,
  ) {
    return localDiscovery.writeSkillPayload(payload, harness, scope, projectPath, replace);
  }

  function removeSkillPayload(
    name: string,
    harness: AgentHarness,
    scope: "global" | "project",
    projectPath?: string,
  ) {
    return localDiscovery.removeSkillPayload(name, harness, scope, projectPath);
  }

  function removeSkillLocation(location: SkillLocation) {
    return localDiscovery.removeSkillLocation(location);
  }

  function discoverLocalMcps(): McpLocation[] {
    return localDiscovery.discoverMcps();
  }

  function persistSkillVariant(variant: LibrarySkillVariant) {
    persistSkillVariantToStore(db, variant);
  }

  function upsertSkillVariantsFromLocations(locations: SkillLocation[], seenAt = now()) {
    return upsertDiscoveredSkillVariants(hostId, locations, seenAt, persistSkillVariant);
  }

  function persistMcpVariant(variant: LibraryMcpVariant) {
    persistMcpVariantToStore(db, variant);
  }

  function upsertMcpVariantsFromLocations(locations: McpLocation[], seenAt = now()) {
    return upsertDiscoveredMcpVariants(hostId, locations, seenAt, persistMcpVariant);
  }

  function listMcpDefinitions() {
    return mcpRegistry.listDefinitions();
  }

  function listMcpActivations(definitionId?: string) {
    return mcpRegistry.listActivations(definitionId);
  }

  function importMcpLocationsToRegistry(locations: McpLocation[], seenAt = now()) {
    mcpRegistry.importLocations(locations, seenAt);
  }

  function listLocalSkillTranslationLinks(skillId?: string) {
    return skillTranslations.listLinks(skillId);
  }

  function persistSkillTranslationLink(link: LibrarySkillTranslationLink) {
    skillTranslations.persistLink(link);
  }

  function refreshSkillTranslationLinkStatuses(variants: LibrarySkillVariant[]) {
    return refreshSkillTranslationLinksForVariants(
      variants,
      listLocalSkillTranslationLinks(),
      now,
      persistSkillTranslationLink,
    );
  }

  function listLocalSkillTranslations(skillId?: string) {
    return skillTranslations.listTranslations(skillId);
  }

  function persistSkillTranslation(translation: LibrarySkillTranslation) {
    skillTranslations.persistTranslation(translation);
  }

  function updateSkillTranslation(id: string, patch: SkillTranslationPatch) {
    return skillTranslations.updateTranslation(id, patch);
  }

  function updateDerivedSkillTranslationStatuses() {
    refreshDerivedSkillTranslationStatuses({
      translations: listLocalSkillTranslations(),
      getSession,
      stagingSkillExists: (translation) => existsSync(join(translation.stagingPath, "SKILL.md")),
      updateTranslation: updateSkillTranslation,
      now,
    });
  }

  return {
    mcpRegistry,
    managedSkills,
    compositions,
    skillTranslationLocations,
    skillRootForHarness,
    discoverLocalSkills,
    writeSkillPayload,
    removeSkillPayload,
    removeSkillLocation,
    discoverLocalMcps,
    persistSkillVariant,
    upsertSkillVariantsFromLocations,
    persistMcpVariant,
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
  };
}
