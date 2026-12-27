/* eslint-disable @typescript-eslint/no-explicit-any */
import type { HostRecord } from "@agent-canvas/shared";
import { type Harness, type LibMachine, type NodeState, type Skill } from "../data/library";
import { MONO } from "../ui/fonts";
import { buildLibraryBoardModel } from "./library-board-model";
import { buildLibraryMcpDetailModel } from "./library-mcp-detail-model";
import { buildLibrarySkillDetailModel } from "./library-skill-detail-model";
import {
  latestSkillTranslation,
  libraryHarnessChip,
  libraryNodeCoverage,
  libraryNodeDots,
  staleTranslationHarnesses,
} from "./library-view-model-helpers";
import type { State } from "./types";
import { buildLibraryPresetModel } from "./library-preset-model";

export function buildLibraryRenderModel(this: any, st: State): any {
  const NODES = this.libNodes;
  const mById: Record<string, LibMachine> = {};
  this.libMachines.forEach((m: LibMachine) => (mById[m.id] = m));
  const nodeCount = Math.max(1, NODES.length);
  const staleHarnessesFor = staleTranslationHarnesses;
  const chip = (h: Harness, options: { stale?: boolean } = {}) =>
    libraryHarnessChip(h, MONO, options);
  const dotsFor = (nodes: Record<string, NodeState>) => libraryNodeDots(NODES, nodes);
  const cover = (nodes: Record<string, NodeState>) => libraryNodeCoverage(NODES, nodes);
  const translationFor = latestSkillTranslation;
  const translationChip = (s: Skill, h: Harness) => {
    const translation = translationFor(s, h);
    const statusLabel = !translation
      ? ""
      : translation.status === "review_ready"
        ? "Ready to review"
        : translation.status === "running" || translation.status === "queued"
          ? "Translating"
          : translation.status === "failed"
            ? "Failed"
            : "Done";
    return {
      ...chip(h),
      statusLabel,
      hasTranslation: !!translation,
      canPromote: translation?.status === "review_ready",
      sessionText: "",
      stagingPath: "",
      error: translation?.error ?? "",
      onTranslate: () => this.translateSkill(s.catalogId, h),
      onPromote: translation ? () => this.promoteSkillTranslation(translation.id) : null,
    };
  };
  const hosts: HostRecord[] = this.store?.snapshot?.hosts ?? [];
  const hostName = (hostId: string) => hosts.find((host) => host.id === hostId)?.name || hostId;
  const board = buildLibraryBoardModel({
    state: st,
    skills: this.skills,
    managedSkills: this.managedSkills,
    mcps: this.mcps,
    plugins: this.plugins,
    nodeCount,
    cover,
    dotsFor,
    staleHarnessesFor,
    chip,
    setLibSource: (source) => this.setLibSource(source),
    setState: (update) => this.setState(update),
    openLibDetail: (id) => this.openLibDetail(id),
    hostName,
  });
  const presetModel = buildLibraryPresetModel(this, st, hostName);

  let detail: any = null;
  if (st.libTab === "skills" && st.libDetail) {
    detail = buildLibrarySkillDetailModel({
      controller: this,
      selectedSkillId: st.libDetail,
      selectedVersion: st.libVersion,
      skills: this.skills,
      managedSkills: this.managedSkills,
      cover,
      staleHarnessesFor,
      chip,
      translationChip,
      state: st,
      machines: this.libMachines,
      projects: this.currentProjects(),
      hostName,
    });
  }
  if (st.libTab === "mcp" && st.libDetail) {
    detail = buildLibraryMcpDetailModel({
      controller: this,
      selectedMcpId: st.libDetail,
      selectedDeployProjectId: st.mcpDeployProjectId,
      mcps: this.mcps,
      projects: this.currentProjects(),
      nodeIds: NODES,
      machinesById: mById,
      nodeCount,
      cover,
      chip,
      hostName,
    });
  }
  if (st.libTab === "bundles" && st.libDetail) detail = presetModel.bundlePage;

  const restartList = this.mcps.filter((m: any) => m.needsRestart);
  const tab = st.libTab;
  const importProjects = this.currentProjects().flatMap((project: any) =>
    project.deps
      .filter(
        (deployment: any) =>
          !st.libraryImportHostId || deployment.machineId === st.libraryImportHostId,
      )
      .map((deployment: any) => ({
        value: deployment.path,
        label: `${project.name} · ${hostName(deployment.machineId) || deployment.machine}`,
      })),
  );
  const filtering =
    Boolean(st.libQuery.trim()) ||
    st.libSource !== "all" ||
    st.libHarness !== "all" ||
    st.libHost !== "all" ||
    st.libScope !== "all" ||
    st.libStatus !== "all";
  const addingTo = st.libAddToBundle;
  const addingName = addingTo
    ? addingTo.kind === "mcp"
      ? (this.mcps.find((mcp: any) => mcp.id === addingTo.assetId)?.name ?? "this MCP server")
      : (this.managedSkills.find((skill: any) => skill.id === addingTo.assetId)?.name ??
        "this skill")
    : "";
  const mcpDetail = st.libTab === "mcp" ? detail : null;

  return {
    tab,
    tabs: [
      { value: "skills", label: "Skills", count: null },
      {
        value: "mcp",
        label: "MCP servers",
        count: this.mcps.length,
        warning: restartList.length > 0,
      },
      { value: "bundles", label: "Presets", count: this.presets.length },
    ],
    selectTab: (value: State["libTab"]) => this.setLibTab(value),
    tabSkills: tab === "skills",
    tabMcp: tab === "mcp",
    tabBundles: tab === "bundles",
    filtering,
    clearFilters: () =>
      this.setState({
        libQuery: "",
        libSource: "all",
        libHarness: "all",
        libHost: "all",
        libScope: "all",
        libStatus: "all",
      }),
    onSkillsManagerChanged: () => void this.loadLibrary(),
    skillHostOptions: hosts
      .filter((host) => host.reachableVia === "local" || host.pairing?.state === "paired")
      .map((host) => ({ value: host.id, label: host.name || host.id })),
    skillCount: this.skills.length,
    mcpCount: this.mcps.length,
    bundleCount: this.presets.length,
    sourceChips: board.sourceChips,
    source: board.source,
    skillFilters: board.skillFilters,
    query: st.libQuery,
    onQueryValue: (value: string) => this.setState({ libQuery: value }),
    skillCards: board.skillCards,
    mcpCards: board.mcpCards,
    bundleCards: presetModel.bundleCards,
    unbundledSetups: presetModel.unbundledSetups,
    presetEditor: presetModel.editor,
    setupComposer: presetModel.setupComposer,
    setupApply: presetModel.setupApply,
    onNewBundle: () => this.openCreatePreset(),
    pluginCards: board.pluginCards,
    pluginsOpen: st.libPluginsOpen,
    onOpenPlugins: () => this.setState({ libPluginsOpen: true }),
    onClosePlugins: () => this.setState({ libPluginsOpen: false }),
    detail,
    detailOpen: Boolean(detail) || (tab === "bundles" && st.presetEditorOpen),
    onCloseDetail: () => (st.presetEditorOpen ? this.closePresetEditor() : this.closeLibDetail()),
    primaryAction:
      tab === "mcp"
        ? { label: "Add MCP server", onClick: () => this.openCreateMcp() }
        : tab === "bundles"
          ? { label: "New preset", onClick: () => this.openCreatePreset() }
          : null,
    onAddMcp: () => this.openCreateMcp(),
    libraryLoading: st.libraryLoading,
    libraryError: st.libraryError,
    notice: st.libraryNotice,
    onDismissNotice: () => this.setState({ libraryNotice: "" }),
    onDismissError: () => this.setState({ libraryError: "" }),
    onOpenImport: () => this.setState({ settingsSection: "library" }),
    settings: {
      scanBusy: st.mcpBusy,
      onScan: () => this.scanMcps(),
      error: st.libraryError,
    },
    importConfig: {
      open: true,
      busy: st.libraryImportBusy,
      error: st.libraryImportError,
      message: st.libraryImportMessage,
      hostId: this.defaultImportHostId(),
      harness: st.libraryImportHarness,
      scope: st.libraryImportScope,
      projectPath: st.libraryImportProjectPath,
      includeSkills: st.libraryImportSkills,
      includeMcps: st.libraryImportMcps,
      removeSources: st.libraryImportRemoveSources,
      hostOptions: this.libMachines.map((machine: any) => ({
        value: machine.id,
        label: hostName(machine.id),
        disabled: machine.status !== "live",
      })),
      projectOptions: importProjects,
      canSubmit:
        Boolean(this.defaultImportHostId()) &&
        (st.libraryImportSkills || st.libraryImportMcps) &&
        (st.libraryImportScope !== "project" || Boolean(st.libraryImportProjectPath)) &&
        !st.libraryImportBusy,
      onHostValue: (value: string) =>
        this.setState({
          libraryImportHostId: value,
          libraryImportProjectPath: "",
        }),
      onHarnessValue: (value: string) => this.setState({ libraryImportHarness: value }),
      onScopeValue: (value: string) =>
        this.setState({
          libraryImportScope: value,
          libraryImportProjectPath: "",
        }),
      onProjectValue: (value: string) => this.setState({ libraryImportProjectPath: value }),
      onSkillsValue: (value: boolean) => this.setState({ libraryImportSkills: value }),
      onMcpsValue: (value: boolean) => this.setState({ libraryImportMcps: value }),
      onRemoveValue: (value: boolean) => this.setState({ libraryImportRemoveSources: value }),
      onSubmit: () => this.takeLibraryUnderManagement(),
    },
    restart: {
      show: tab === "mcp" && restartList.length > 0,
      names: restartList.map((m: any) => m.name).join(", "),
      plural: restartList.length > 1,
      onAcknowledge: () => void this.acknowledgeMcpChanges(),
    },
    addToBundle: {
      open: Boolean(addingTo),
      name: addingName,
      options: this.presets.map((preset: any) => ({
        id: preset.id,
        name: preset.name,
        color: preset.color,
        contains: Boolean(
          addingTo &&
          preset.items.some(
            (item: any) => item.kind === addingTo.kind && item.assetId === addingTo.assetId,
          ),
        ),
        onPick: () => this.addAssetToBundle(preset.id),
      })),
      onNew: () => this.newBundleWithAsset(),
      onClose: () => this.closeAddToBundle(),
    },
    mcpProject: {
      open: Boolean(mcpDetail) && st.mcpProjectDialogOpen,
      name: mcpDetail?.name ?? "",
      harness: st.mcpProjectHarness,
      projects: mcpDetail?.deployProjects ?? [],
      projectId: mcpDetail?.selectedDeployProjectId ?? "",
      onProjectValue: (value: string) => this.setState({ mcpDeployProjectId: value }),
      onHarnessValue: (value: "claude" | "codex") => this.setState({ mcpProjectHarness: value }),
      onClose: () => this.setState({ mcpProjectDialogOpen: false }),
      onSubmit: () => {
        const project = (mcpDetail?.deployProjects ?? []).find(
          (candidate: any) => candidate.id === mcpDetail?.selectedDeployProjectId,
        );
        if (!mcpDetail || !project) return;
        this.setState({ mcpProjectDialogOpen: false });
        void this.activateMcp(mcpDetail.id, st.mcpProjectHarness, "project", project.path);
      },
    },
    onOpenLibrarySettings: () => this.setState({ settingsSection: "library" }),
  };
}
