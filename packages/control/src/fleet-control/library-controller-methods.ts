import type {
  LibraryAssetRef,
  LibraryManagedSkill,
  LibraryPreset,
  LibrarySetup,
  LibrarySnapshotResponse,
  ProviderInstanceRecord,
} from "@agent-canvas/shared";
import type { Harness, LibMachine, Plugin, Skill } from "../data/library";
import type { Project, SetFleetState, State } from "./types";
import * as api from "../data/client";
import { liveSyncableLibraryNodes, unbundlePlugin } from "./library-local-mutations";
import { buildLibraryRenderModel } from "./library-render-model";
import {
  installLibrarySkillOnNodeAction,
  importLibrarySkillAction,
  makeLibrarySkillAvailableAction,
  promoteLibrarySkillTranslationAction,
  promoteLibrarySkillVersionAction,
  pullLibrarySkillUpdateAction,
  syncLibrarySkillAction,
  syncLibrarySkillTranslationLinkAction,
  translateLibrarySkillAction,
} from "./library-skill-actions";
import { compatiblePresetHostIds, managedSkillForCatalog } from "./library-asset-hosts";
import { BUNDLE_COLORS } from "./library-labels";
import {
  providerInstanceForLibraryHandoff,
  withLibraryOverlayItem,
} from "./library-session-handoff";

export {
  activateMcp,
  closeMcpEditor,
  deleteEditingMcp,
  installMcpNode,
  openCreateMcp,
  openEditMcp,
  restartMcp,
  scanMcps,
  submitMcpEditor,
  syncMcp,
  toggleMcpActivation,
  yankMcpActivation,
} from "./library-mcp-controller-methods";
export {
  closePresetEditor,
  closePresetSetup,
  closeSetupApply,
  applySavedSetup,
  deletePreset,
  openCreatePreset,
  openEditPreset,
  openPresetSetup,
  openSetupApply,
  previewPresetSetup,
  savePresetSetup,
  submitPreset,
  togglePresetItem,
} from "./library-preset-controller-methods";

type FleetLibraryController = {
  state: State;
  setState: SetFleetState;
  // Only the enabled provider instances are read, and only so a Library
  // hand-off can tell whether the composer's currently-picked profile still
  // runs the asset's harness (see `providerInstanceForLibraryHandoff`).
  store: { snapshot: { providerInstances?: ProviderInstanceRecord[] } };
  applyLibrarySnapshot(library: LibrarySnapshotResponse): void;
  bump(extra?: Partial<State>): void;
  currentProjects(): Project[];
  skills: Skill[];
  managedSkills: LibraryManagedSkill[];
  libMachines: LibMachine[];
  libNodes: string[];
  plugins: Plugin[];
  presets: LibraryPreset[];
  setups: LibrarySetup[];
  mcps: import("@agent-canvas/shared").LibraryMcp[];
};

export function openLibraryImport(controller: FleetLibraryController) {
  const host =
    controller.state.libHost !== "all"
      ? controller.state.libHost
      : (controller.libMachines.find((machine) => machine.status === "live")?.id ?? "");
  controller.setState({
    libraryImportOpen: true,
    libraryImportHostId: host,
    libraryImportHarness: controller.state.libHarness,
    libraryImportScope: controller.state.libScope,
    libraryImportProjectPath: "",
    libraryImportError: "",
    libraryImportMessage: "",
  });
}

export function closeLibraryImport(controller: FleetLibraryController) {
  if (controller.state.libraryImportBusy) return;
  controller.setState({ libraryImportOpen: false, libraryImportError: "" });
}

export async function takeLibraryUnderManagement(controller: FleetLibraryController) {
  controller.setState({
    libraryImportBusy: true,
    libraryImportError: "",
    libraryImportMessage: "",
  });
  try {
    const response = await api.takeLibraryUnderManagement({
      hostId: defaultImportHostId(controller) || undefined,
      harness:
        controller.state.libraryImportHarness === "all"
          ? undefined
          : controller.state.libraryImportHarness,
      scope:
        controller.state.libraryImportScope === "all"
          ? undefined
          : controller.state.libraryImportScope,
      projectPath:
        controller.state.libraryImportScope === "project"
          ? controller.state.libraryImportProjectPath
          : undefined,
      includeSkills: controller.state.libraryImportSkills,
      includeMcps: controller.state.libraryImportMcps,
      removeSources: controller.state.libraryImportRemoveSources,
    });
    controller.applyLibrarySnapshot(response.library);
    const summary = response.takeUnderManagement;
    controller.setState((state: State) => ({
      libraryImportBusy: false,
      libraryImportMessage: summary
        ? `Brought in ${summary.importedSkills} skill${summary.importedSkills === 1 ? "" : "s"} and ${summary.importedMcps} MCP server${summary.importedMcps === 1 ? "" : "s"}${summary.skipped.length ? `; ${summary.skipped.length} left for you to review` : ""}.`
        : "Brought in from the host.",
      tick: state.tick + 1,
    }));
  } catch (error) {
    controller.setState({
      libraryImportBusy: false,
      libraryImportError: error instanceof Error ? error.message : String(error),
    });
  }
}

export function setLibTab(controller: FleetLibraryController, tab: State["libTab"]) {
  // Each tab remembers the item that was open on it, so moving between tabs
  // does not lose your place.
  controller.setState((state: State) => {
    // Remember what is open here (it may have come from the URL), then restore
    // what was open on the tab being entered.
    const libItemByTab = { ...state.libItemByTab };
    if (state.libDetail) libItemByTab[state.libTab] = state.libDetail;
    else delete libItemByTab[state.libTab];
    const item = libItemByTab[tab] ?? null;
    return { libTab: tab, libSel: item, libDetail: item, libVersion: null, libItemByTab };
  });
}

export function setLibSource(controller: FleetLibraryController, source: State["libSource"]) {
  controller.setState({ libSource: source });
}

export function onLibQuery(
  controller: FleetLibraryController,
  event: { target: { value: string } },
) {
  controller.setState({ libQuery: event.target.value });
}

export function openLibDetail(controller: FleetLibraryController, id: string) {
  controller.setState((state: State) => ({
    libDetail: id,
    libSel: id,
    libVersion: null,
    libItemByTab: { ...state.libItemByTab, [state.libTab]: id },
    skillInstallOpen: false,
    skillInstallError: "",
    skillImportOpen: false,
    skillImportError: "",
    setupComposerOpen: false,
    setupApplyId: "",
    presetEditorOpen: false,
  }));
}

export function closeLibDetail(controller: FleetLibraryController) {
  controller.setState((state: State) => {
    const libItemByTab = { ...state.libItemByTab };
    delete libItemByTab[state.libTab];
    return {
      libDetail: null,
      libSel: null,
      libVersion: null,
      libItemByTab,
      skillInstallOpen: false,
      skillInstallError: "",
      skillImportOpen: false,
      skillImportError: "",
      setupComposerOpen: false,
      setupApplyId: "",
      presetEditorOpen: false,
    };
  });
}

export function openSkillInstall(controller: FleetLibraryController, catalogId: string) {
  const skill = controller.skills.find((candidate) => candidate.catalogId === catalogId);
  const source = skill?.variants[0];
  if (!skill || !source) return;
  const targetHarness = !skill.harnesses.includes("codex")
    ? "codex"
    : !skill.harnesses.includes("claude")
      ? "claude"
      : source.harness;
  const targetHost =
    controller.libMachines.find(
      (machine) =>
        !skill.variants.some(
          (variant) => variant.hostId === machine.id && variant.harness === targetHarness,
        ),
    )?.id ?? source.hostId;
  controller.setState({
    skillInstallOpen: true,
    skillInstallSourceVariantId: source.id,
    skillInstallHostId: targetHost,
    // `targetHarness` falls back to `source.harness` (a 4-way `Harness`) only
    // when the skill already has both claude and codex variants, but
    // `skillInstallHarness` has only ever modeled the two install targets this
    // dialog offers — same pre-existing narrowing, now made explicit.
    skillInstallHarness: targetHarness as "claude" | "codex",
    skillInstallScope: source.scope,
    skillInstallProjectPath: "",
    skillInstallOverwrite: false,
    skillInstallError: "",
  });
}

export function closeSkillInstall(controller: FleetLibraryController) {
  controller.setState({ skillInstallOpen: false, skillInstallError: "" });
}

export function openSkillImport(controller: FleetLibraryController, catalogId: string) {
  const skill = controller.skills.find((candidate) => candidate.catalogId === catalogId);
  const source = skill?.variants[0];
  if (!skill || !source) return;
  controller.setState({
    skillImportOpen: true,
    skillImportSourceVariantId: source.id,
    skillImportReplace: false,
    skillImportRemoveSource: false,
    skillImportError: "",
  });
}

export function closeSkillImport(controller: FleetLibraryController) {
  controller.setState({
    skillImportOpen: false,
    skillImportReplace: false,
    skillImportRemoveSource: false,
    skillImportError: "",
  });
}

export async function importSkillToLibrary(controller: FleetLibraryController, catalogId: string) {
  const skill = controller.skills.find((candidate) => candidate.catalogId === catalogId);
  if (!skill) return;
  return importLibrarySkillAction({
    skillId: skill.id,
    sourceVariantId: controller.state.skillImportSourceVariantId,
    replace: controller.state.skillImportReplace,
    removeSource: controller.state.skillImportRemoveSource,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyLibrary: (library) => controller.applyLibrarySnapshot(library),
  });
}

export function useSkillInSession(controller: FleetLibraryController, catalogId: string) {
  const skill = controller.skills.find((candidate) => candidate.catalogId === catalogId);
  if (!skill) return;
  const managed = managedSkillForCatalog(skill, controller.managedSkills);
  if (!managed) {
    controller.setState({
      skillImportOpen: true,
      skillImportError: "Import this skill into the Library before using it in a session.",
    });
    return;
  }
  const variant =
    skill.variants.find((candidate) => candidate.hostId === managed.ownerHostId) ??
    skill.variants[0];
  const project = controller
    .currentProjects()
    .find((candidate) =>
      candidate.deps.some(
        (deployment) =>
          deployment.machineId === managed.ownerHostId &&
          variant?.path?.startsWith(deployment.path),
      ),
    );
  const deployment = project?.deps.find(
    (candidate) =>
      candidate.machineId === managed.ownerHostId && variant?.path?.startsWith(candidate.path),
  );
  const hostChanged = controller.state.cHost !== managed.ownerHostId;
  const targetTool = variant
    ? variant.harness === "codex"
      ? "codex"
      : "claude"
    : controller.state.cTool;
  controller.setState({
    view: "sessions",
    detailMode: "compose",
    cHost: managed.ownerHostId,
    cTool: targetTool,
    cProviderInstanceId: providerInstanceForLibraryHandoff({
      instances: controller.store.snapshot.providerInstances ?? [],
      currentInstanceId: controller.state.cProviderInstanceId,
      targetTool,
    }),
    cProject: project?.id ?? (hostChanged ? "" : controller.state.cProject),
    cContextId: deployment?.contextId ?? (hostChanged ? "" : controller.state.cContextId),
    cPrompt: `Use the ${skill.name} skill to `,
    cLibraryOverlay: withLibraryOverlayItem(controller.state.cLibraryOverlay, {
      kind: "skill",
      assetId: managed.id,
    }),
  });
}

export async function makeSkillAvailable(controller: FleetLibraryController, catalogId: string) {
  const skill = controller.skills.find((candidate) => candidate.catalogId === catalogId);
  if (!skill) return;
  return makeLibrarySkillAvailableAction({
    skillId: skill.id,
    request: {
      sourceVariantId: controller.state.skillInstallSourceVariantId,
      hostId: controller.state.skillInstallHostId,
      harness: controller.state.skillInstallHarness,
      scope: controller.state.skillInstallScope,
      projectPath:
        controller.state.skillInstallScope === "project"
          ? controller.state.skillInstallProjectPath
          : undefined,
      overwrite: controller.state.skillInstallOverwrite,
    },
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyLibrary: (library) => controller.applyLibrarySnapshot(library),
  });
}

export function setLibVersion(controller: FleetLibraryController, version: string) {
  controller.setState({ libVersion: version });
}

export function liveSyncable(controller: FleetLibraryController) {
  return liveSyncableLibraryNodes(controller.libNodes, controller.libMachines);
}

export async function syncSkill(controller: FleetLibraryController, id: string) {
  return syncLibrarySkillAction({
    id,
    version: controller.state.libVersion,
    skills: controller.skills,
    libNodes: controller.libNodes,
    libMachines: controller.libMachines,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyLibrary: (library) => controller.applyLibrarySnapshot(library),
    bump: () => controller.bump(),
  });
}

export async function installSkillNode(
  controller: FleetLibraryController,
  id: string,
  node: string,
) {
  return installLibrarySkillOnNodeAction({
    id,
    node,
    version: controller.state.libVersion,
    skills: controller.skills,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyLibrary: (library) => controller.applyLibrarySnapshot(library),
    bump: () => controller.bump(),
  });
}

export async function pullSkillUpdate(controller: FleetLibraryController, id: string) {
  pullLibrarySkillUpdateAction({
    id,
    skills: controller.skills,
    bump: () => controller.bump(),
  });
}

export async function translateSkill(
  controller: FleetLibraryController,
  id: string,
  harness: Harness,
) {
  const skill = controller.skills.find((candidate) => candidate.catalogId === id);
  return translateLibrarySkillAction({
    id: skill?.id ?? id,
    harness,
    sourceVariantId: skill?.variants.find((variant) => variant.harness !== harness)?.id,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyLibrary: (library) => controller.applyLibrarySnapshot(library),
  });
}

export async function promoteSkillTranslation(controller: FleetLibraryController, id: string) {
  return promoteLibrarySkillTranslationAction({
    id,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyLibrary: (library) => controller.applyLibrarySnapshot(library),
  });
}

export async function syncSkillTranslationLink(controller: FleetLibraryController, id: string) {
  return syncLibrarySkillTranslationLinkAction({
    id,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyLibrary: (library) => controller.applyLibrarySnapshot(library),
  });
}

export function promoteVersion(controller: FleetLibraryController, id: string, version: string) {
  promoteLibrarySkillVersionAction({
    id,
    version,
    skills: controller.skills,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
  });
}

export function unbundleLibraryPlugin(controller: FleetLibraryController, id: string) {
  const plugin = controller.plugins.find((candidate) => candidate.id === id);
  if (plugin) unbundlePlugin(plugin);
  controller.bump();
}

export function buildLib(controller: FleetLibraryController, state: State) {
  return buildLibraryRenderModel.call(controller, state);
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function openAddToBundle(controller: FleetLibraryController, item: LibraryAssetRef) {
  controller.setState({ libAddToBundle: item, libraryError: "" });
}

export function closeAddToBundle(controller: FleetLibraryController) {
  controller.setState({ libAddToBundle: null });
}

/** Add the asset whose picker is open to an existing bundle. */
export async function addAssetToBundle(controller: FleetLibraryController, presetId: string) {
  const item = controller.state.libAddToBundle;
  const preset = controller.presets.find((candidate) => candidate.id === presetId);
  if (!item || !preset) return;
  const already = preset.items.some(
    (existing) => existing.kind === item.kind && existing.assetId === item.assetId,
  );
  try {
    if (!already) {
      const response = await api.updateLibraryPreset(preset.id, {
        name: preset.name,
        desc: preset.desc,
        color: preset.color,
        items: [...preset.items, { kind: item.kind, assetId: item.assetId }],
        target: preset.target,
      });
      controller.applyLibrarySnapshot(response.library);
    }
    controller.setState((state: State) => ({
      libAddToBundle: null,
      libraryNotice: already ? `Already in ${preset.name}.` : `Added to ${preset.name}.`,
      tick: state.tick + 1,
    }));
  } catch (error) {
    controller.setState({ libraryError: errorMessage(error) });
  }
}

/** Start a new bundle that already contains the asset whose picker is open. */
export function newBundleWithAsset(controller: FleetLibraryController) {
  const item = controller.state.libAddToBundle;
  if (!item) return;
  controller.setState({
    libAddToBundle: null,
    libTab: "bundles",
    libDetail: null,
    libSel: null,
    presetEditorOpen: true,
    presetEditingId: "",
    presetName: "",
    presetDesc: "",
    presetColor: BUNDLE_COLORS[0]!,
    presetSkillIds: item.kind === "skill" ? [item.assetId] : [],
    presetMcpIds: item.kind === "mcp" ? [item.assetId] : [],
    presetTargetHarness: "any",
    presetTargetScope: "any",
    presetError: "",
  });
}

/**
 * "Apply to a host": save the host setup the form describes and apply it in
 * one step. The preview the person reviewed is what the daemon checks against.
 */
export async function applyBundleToHost(controller: FleetLibraryController) {
  const state = controller.state;
  if (!state.setupItems.length) return;
  controller.setState({ setupBusy: true, setupError: "" });
  try {
    const target = {
      hostId: state.librarySetupHostId,
      harness: state.setupHarness,
      scope: state.setupScope,
      projectPath: state.setupScope === "project" ? state.setupProjectPath : undefined,
    };
    const existing = controller.setups.find(
      (setup) =>
        setup.name === state.setupName &&
        setup.target.hostId === target.hostId &&
        setup.target.harness === target.harness &&
        setup.target.scope === target.scope &&
        (setup.target.projectPath ?? "") === (target.projectPath ?? ""),
    );
    const saved = existing
      ? undefined
      : await api.saveLibrarySetup({ name: state.setupName, target, items: state.setupItems });
    if (saved) controller.applyLibrarySnapshot(saved.library);
    const setup = saved?.setup ?? existing;
    if (!setup) throw new Error("The host setup could not be saved.");
    const applied = await api.applyLibrarySetup(setup.id, {
      expectedUpdatedAt: setup.updatedAt,
      overwriteConflicts: state.setupApplyOverwrite,
    });
    controller.applyLibrarySnapshot(applied.library);
    controller.setState((current: State) => ({
      setupBusy: false,
      setupComposerOpen: false,
      setupPreview: null,
      setupApplyOverwrite: false,
      libraryNotice: `${state.setupName} applied.`,
      tick: current.tick + 1,
    }));
  } catch (error) {
    controller.setState({ setupBusy: false, setupError: errorMessage(error) });
  }
}

/** Keep a setup that was applied without a bundle as a bundle you can reuse. */
export async function saveSetupAsBundle(controller: FleetLibraryController, setupId: string) {
  const setup = controller.setups.find((candidate) => candidate.id === setupId);
  if (!setup) return;
  try {
    const response = await api.createLibraryPreset({
      name: setup.name,
      desc: "",
      color: BUNDLE_COLORS[0]!,
      items: setup.items,
      target: { harness: setup.target.harness, scope: setup.target.scope },
    });
    controller.applyLibrarySnapshot(response.library);
    controller.setState((state: State) => ({
      libraryNotice: `${setup.name} saved as a preset.`,
      tick: state.tick + 1,
    }));
  } catch (error) {
    controller.setState({ libraryError: errorMessage(error) });
  }
}

/** Start a session with a bundle's items attached, on a host that has all of them. */
export function usePresetInSession(controller: FleetLibraryController, id: string) {
  const state = controller.state;
  const preset = controller.presets.find((candidate) => candidate.id === id);
  if (!preset) return;
  const harness = preset.target?.harness;
  const compatibleHosts = compatiblePresetHostIds(
    preset,
    controller.managedSkills,
    controller.mcps,
  );
  if (!compatibleHosts.length) {
    controller.setState({
      libraryError:
        "This preset's skills and MCP servers aren't all on one host yet. Copy them to a host first.",
    });
    return;
  }
  const executionHostId = compatibleHosts.includes(state.cHost)
    ? state.cHost
    : compatibleHosts.includes(preset.ownerHostId)
      ? preset.ownerHostId
      : compatibleHosts[0]!;
  const hostChanged = executionHostId !== state.cHost;
  const targetTool = harness === "codex" ? "codex" : harness === "claude" ? "claude" : state.cTool;
  controller.setState({
    view: "sessions",
    detailMode: "compose",
    cTool: targetTool,
    cProviderInstanceId: providerInstanceForLibraryHandoff({
      instances: controller.store.snapshot.providerInstances ?? [],
      currentInstanceId: state.cProviderInstanceId,
      targetTool,
    }),
    cHost: executionHostId,
    cProject: hostChanged ? "" : state.cProject,
    cContextId: hostChanged ? "" : state.cContextId,
    cLibraryOverlay: { presetId: preset.id, items: preset.items },
    cPrompt: state.cPrompt || `Use the ${preset.name} preset to `,
  });
}

/**
 * Clear the "changed" flag on every MCP server whose settings changed. The
 * daemon does not know which running sessions use a server, so this does not
 * restart anything; the banner says how to restart a session yourself.
 */
export async function acknowledgeMcpChanges(controller: FleetLibraryController) {
  const changed = controller.mcps.filter((mcp) => mcp.needsRestart);
  try {
    for (const mcp of changed) {
      const response = await api.restartLibraryMcp(mcp.id);
      controller.applyLibrarySnapshot(response.library);
    }
    controller.setState((state: State) => ({ libraryError: "", tick: state.tick + 1 }));
  } catch (error) {
    controller.setState({ libraryError: errorMessage(error) });
  }
}

/** The host Import uses when none was picked: the first one that is online. */
export function defaultImportHostId(controller: FleetLibraryController) {
  return (
    controller.state.libraryImportHostId ||
    controller.libMachines.find((machine) => machine.status === "live")?.id ||
    ""
  );
}
