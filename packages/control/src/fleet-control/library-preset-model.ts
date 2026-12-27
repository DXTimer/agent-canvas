/* eslint-disable @typescript-eslint/no-explicit-any */
import type { LibraryAssetRef, LibraryPreset, LibrarySetup } from "@agent-canvas/shared";
import type { State } from "./types";
import { relativeTime } from "../data/view-model-formatters";
import {
  BUNDLE_COLORS,
  changeReasonLabel,
  harnessLabel,
  itemCountLabel,
  setupStatusLabel,
} from "./library-labels";

const sameItems = (left: readonly LibraryAssetRef[], right: readonly LibraryAssetRef[]) => {
  const key = (item: LibraryAssetRef) => `${item.kind}:${item.assetId}`;
  const a = new Set(left.map(key));
  return a.size === right.length && right.every((item) => a.has(key(item)));
};

/**
 * A host setup belongs to a bundle when it was made from it: same name, or the
 * same items. Setups carry no bundle id, so this is how "where it's applied"
 * is answered.
 */
export function setupsForBundle(preset: LibraryPreset, setups: readonly LibrarySetup[]) {
  return setups.filter(
    (setup) => setup.name === preset.name || sameItems(preset.items, setup.items),
  );
}

export function buildLibraryPresetModel(
  controller: any,
  state: State,
  hostName: (hostId: string) => string = (hostId) => hostId,
) {
  const readablePreview = (preview: State["setupPreview"]) =>
    preview && {
      ...preview,
      changes: preview.changes.map((change) => ({
        ...change,
        reason: changeReasonLabel(change.reason, hostName) || undefined,
      })),
    };
  const editing = controller.presets.find((preset: any) => preset.id === state.presetEditingId);
  const editor = {
    open: state.presetEditorOpen,
    editing: Boolean(editing),
    name: state.presetName,
    desc: state.presetDesc,
    color: state.presetColor,
    colors: BUNDLE_COLORS.map((color) => ({
      value: color,
      selected: color === state.presetColor,
      onPick: () => controller.setState({ presetColor: color }),
    })),
    targetHarness: state.presetTargetHarness,
    targetScope: state.presetTargetScope,
    skillOptions: controller.managedSkills.map((skill: any) => ({
      id: skill.id,
      name: skill.name,
      detail: "Skill",
      selected: state.presetSkillIds.includes(skill.id),
      onToggle: () => controller.togglePresetItem("skill", skill.id),
    })),
    mcpOptions: controller.mcps.map((mcp: any) => ({
      id: mcp.id,
      name: mcp.name,
      detail: "MCP server",
      selected: state.presetMcpIds.includes(mcp.id),
      onToggle: () => controller.togglePresetItem("mcp", mcp.id),
    })),
    busy: state.presetBusy,
    error: state.presetError,
    canSubmit:
      Boolean(state.presetName.trim()) &&
      state.presetSkillIds.length + state.presetMcpIds.length > 0 &&
      !state.presetBusy,
    onName: (event: any) => controller.setState({ presetName: event.target.value }),
    onNameValue: (value: string) => controller.setState({ presetName: value }),
    onDesc: (event: any) => controller.setState({ presetDesc: event.target.value }),
    onDescValue: (value: string) => controller.setState({ presetDesc: value }),
    onColor: (event: any) => controller.setState({ presetColor: event.target.value }),
    onColorValue: (value: string) => controller.setState({ presetColor: value }),
    onHarness: (event: any) => controller.setState({ presetTargetHarness: event.target.value }),
    onHarnessValue: (value: string) => controller.setState({ presetTargetHarness: value }),
    onScope: (event: any) => controller.setState({ presetTargetScope: event.target.value }),
    onScopeValue: (value: string) => controller.setState({ presetTargetScope: value }),
    onClose: () => controller.closePresetEditor(),
    onSubmit: () => controller.submitPreset(),
    onDelete: editing ? () => controller.deletePreset() : null,
  };

  const preset = controller.presets.find((candidate: any) => candidate.id === state.setupPresetId);
  const projectOptions = controller.currentProjects().flatMap((project: any) =>
    project.deps
      .filter((deployment: any) => deployment.machineId === state.librarySetupHostId)
      .map((deployment: any) => ({
        value: deployment.path,
        label: `${project.name} · ${deployment.machine}`,
      })),
  );
  const setupComposer = {
    open: state.setupComposerOpen,
    presetName: preset?.name ?? state.setupName,
    overwrite: state.setupApplyOverwrite,
    hasConflicts: (state.setupPreview?.changes ?? []).some(
      (change) => change.action === "conflict",
    ),
    hasMissing: (state.setupPreview?.changes ?? []).some((change) => change.action === "missing"),
    onOverwriteValue: (value: boolean) => controller.setState({ setupApplyOverwrite: value }),
    onApply: () => controller.applyBundleToHost(),
    hostId: state.librarySetupHostId,
    harness: state.setupHarness,
    scope: state.setupScope,
    projectPath: state.setupProjectPath,
    hostOptions: controller.libMachines.map((machine: any) => ({
      value: machine.id,
      label: hostName(machine.id),
      disabled: machine.status !== "live",
    })),
    projectOptions,
    preview: readablePreview(state.setupPreview),
    busy: state.setupBusy,
    error: state.setupError,
    canPreview:
      Boolean(state.librarySetupHostId) &&
      (state.setupScope === "global" || Boolean(state.setupProjectPath)) &&
      !state.setupBusy,
    canSave: Boolean(state.setupPreview) && !state.setupBusy,
    canApply:
      Boolean(state.setupPreview) &&
      !state.setupBusy &&
      !(state.setupPreview?.changes ?? []).some((change) => change.action === "missing") &&
      (!(state.setupPreview?.changes ?? []).some((change) => change.action === "conflict") ||
        state.setupApplyOverwrite),
    onHost: (event: any) =>
      controller.setState({
        librarySetupHostId: event.target.value,
        setupProjectPath: "",
        setupPreview: null,
      }),
    onHostValue: (value: string) =>
      controller.setState({
        librarySetupHostId: value,
        setupProjectPath: "",
        setupPreview: null,
      }),
    onHarness: (event: any) =>
      controller.setState({ setupHarness: event.target.value, setupPreview: null }),
    onHarnessValue: (value: string) =>
      controller.setState({ setupHarness: value, setupPreview: null }),
    onScope: (event: any) =>
      controller.setState({
        setupScope: event.target.value,
        setupProjectPath: "",
        setupPreview: null,
      }),
    onScopeValue: (value: string) =>
      controller.setState({
        setupScope: value,
        setupProjectPath: "",
        setupPreview: null,
      }),
    onProject: (event: any) =>
      controller.setState({ setupProjectPath: event.target.value, setupPreview: null }),
    onProjectValue: (value: string) =>
      controller.setState({ setupProjectPath: value, setupPreview: null }),
    onPreview: () => controller.previewPresetSetup(),
    onSave: () => controller.savePresetSetup(),
    onClose: () => controller.closePresetSetup(),
  };

  const setupCards = controller.setups.map((setup: any) => ({
    id: setup.id,
    name: setup.name,
    status: setup.status,
    statusLabel: setupStatusLabel(setup.status),
    target: setupTargetLabel(setup, hostName),
    itemNames: setup.items.map((item: any) =>
      item.kind === "skill"
        ? (controller.managedSkills.find((asset: any) => asset.id === item.assetId)?.name ??
          "A skill no longer in the Library")
        : (controller.mcps.find((mcp: any) => mcp.id === item.assetId)?.name ??
          "An MCP server no longer in the Library"),
    ),
    updatedAt: relativeTime(setup.updatedAt),
    onReview: () => controller.openSetupApply(setup.id),
  }));

  const applyingSetup = controller.setups.find((setup: any) => setup.id === state.setupApplyId);
  const applyChanges = state.setupApplyPreview?.changes ?? [];
  const hasMissing = applyChanges.some((change) => change.action === "missing");
  const hasConflicts = applyChanges.some((change) => change.action === "conflict");
  const setupApply = {
    open: Boolean(state.setupApplyId),
    name: applyingSetup?.name ?? "",
    target: applyingSetup ? setupTargetLabel(applyingSetup, hostName) : "",
    preview: readablePreview(state.setupApplyPreview),
    overwrite: state.setupApplyOverwrite,
    hasMissing,
    hasConflicts,
    busy: state.setupApplyBusy,
    error: state.setupApplyError,
    canApply:
      Boolean(state.setupApplyPreview) &&
      !hasMissing &&
      (!hasConflicts || state.setupApplyOverwrite) &&
      !state.setupApplyBusy,
    onOverwrite: (event: any) => controller.setState({ setupApplyOverwrite: event.target.checked }),
    onOverwriteValue: (value: boolean) => controller.setState({ setupApplyOverwrite: value }),
    onApply: () => controller.applySavedSetup(),
    onClose: () => controller.closeSetupApply(),
  };

  const assetName = (item: LibraryAssetRef) =>
    item.kind === "skill"
      ? (controller.managedSkills.find((asset: any) => asset.id === item.assetId)?.name ??
        "A skill no longer in the Library")
      : (controller.mcps.find((mcp: any) => mcp.id === item.assetId)?.name ??
        "An MCP server no longer in the Library");
  const setups: LibrarySetup[] = controller.setups;
  const bundleCards = (controller.presets as LibraryPreset[]).map((preset) => {
    const applied = setupsForBundle(preset, setups);
    return {
      id: preset.id,
      name: preset.name,
      desc: preset.desc,
      color: preset.color,
      countText: itemCountLabel(
        preset.items.filter((item) => item.kind === "skill").length,
        preset.items.filter((item) => item.kind === "mcp").length,
      ),
      appliedText: applied.length
        ? `Applied on ${applied.length} host${applied.length === 1 ? "" : "s"}`
        : "",
      drifted: applied.some((setup) => setup.status === "drift"),
      selected: state.libDetail === preset.id,
      onOpen: () => controller.openLibDetail(preset.id),
    };
  });
  const bundled = new Set(
    (controller.presets as LibraryPreset[]).flatMap((preset) =>
      setupsForBundle(preset, setups).map((setup) => setup.id),
    ),
  );
  const unbundledSetups = setupCards
    .filter((card: any) => !bundled.has(card.id))
    .map((card: any) => ({
      ...card,
      onSaveAsBundle: () => controller.saveSetupAsBundle(card.id),
    }));

  const pagePreset = (controller.presets as LibraryPreset[]).find(
    (candidate) => candidate.id === state.libDetail,
  );
  const bundlePage = pagePreset
    ? {
        kind: "bundle",
        id: pagePreset.id,
        name: pagePreset.name,
        desc: pagePreset.desc,
        color: pagePreset.color,
        countText: bundleCards.find((card) => card.id === pagePreset.id)?.countText ?? "",
        items: pagePreset.items.map((item) => ({
          key: `${item.kind}:${item.assetId}`,
          name: assetName(item),
          kindLabel: item.kind === "skill" ? "Skill" : "MCP server",
        })),
        applied: setupCards.filter((card: any) =>
          setupsForBundle(pagePreset, setups).some((setup) => setup.id === card.id),
        ),
        onUse: () => controller.usePresetInSession(pagePreset.id),
        onApplyToHost: () => controller.openPresetSetup(pagePreset.id),
        onEdit: () => controller.openEditPreset(pagePreset.id),
        back: () => controller.closeLibDetail(),
      }
    : null;

  return {
    editor,
    setupComposer,
    setupCards,
    setupApply,
    bundleCards,
    unbundledSetups,
    bundlePage,
  };
}

function setupTargetLabel(setup: LibrarySetup, hostName: (hostId: string) => string) {
  const where =
    setup.target.scope === "global"
      ? "everywhere"
      : `in ${setup.target.projectPath?.split("/").filter(Boolean).pop() ?? "a project"}`;
  return `${harnessLabel(setup.target.harness)} ${where} on ${hostName(setup.target.hostId)}`;
}
