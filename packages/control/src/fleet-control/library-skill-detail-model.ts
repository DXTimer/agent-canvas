/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  harnessMeta,
  sourceMeta,
  type Harness,
  type LibMachine,
  type NodeState,
  type Skill,
} from "../data/library";
import type { State } from "./types";
import type { LibraryManagedSkill } from "@agent-canvas/shared";
import { managedSkillForCatalog } from "./library-asset-hosts";
import { libraryVersionLabel } from "./library-labels";
import { skillAvailabilityLabel } from "./library-skill-availability";

type LibrarySkillDetailModelOptions = {
  controller: any;
  selectedSkillId: string | null;
  selectedVersion: string | null;
  skills: Skill[];
  managedSkills: LibraryManagedSkill[];
  cover: (nodes: Record<string, NodeState>) => { inst: number; drift: number };
  staleHarnessesFor: (skill: Skill) => Set<Harness>;
  chip: (harness: Harness, options?: { stale?: boolean }) => any;
  translationChip: (skill: Skill, harness: Harness) => any;
  state: State;
  machines: LibMachine[];
  projects: any[];
  hostName?: (hostId: string) => string;
};

export function buildLibrarySkillDetailModel({
  controller,
  selectedSkillId,
  selectedVersion,
  skills,
  managedSkills,
  cover,
  staleHarnessesFor,
  chip,
  translationChip,
  state,
  machines,
  projects,
  hostName = (hostId) => hostId,
}: LibrarySkillDetailModelOptions) {
  const skill = skills.find((candidate: Skill) => candidate.catalogId === selectedSkillId);
  if (!skill) {
    return null;
  }

  const coverage = cover(skill.nodes);
  const sourceVariant =
    skill.variants.find((variant) => variant.id === state.skillImportSourceVariantId) ??
    skill.variants[0];
  const managedSkill = managedSkillForCatalog(skill, managedSkills);
  const managedRevisionMatches = Boolean(
    managedSkill && (!sourceVariant || managedSkill.revision === sourceVariant.hash),
  );
  const currentVersion = selectedVersion ?? skill.version;
  const order: Harness[] = ["claude", "codex", "gemini", "cursor"];
  const staleHarnesses = staleHarnessesFor(skill);
  const compat = order
    .filter((harness) => skill.harnesses.includes(harness))
    .map((harness) => ({ ...chip(harness, { stale: staleHarnesses.has(harness) }) }));
  const translate = order
    .filter((harness) => skill.translatable.includes(harness))
    .map((harness) => translationChip(skill, harness));
  const deployments = projects.flatMap((project: any) =>
    project.deps.map((deployment: any) => ({
      hostId: deployment.machineId,
      path: deployment.path,
      label: `${project.name} · ${hostName(deployment.machineId) || deployment.machine}`,
    })),
  );
  const placementRows = skill.variants
    .map((variant) => {
      const projectPath = variant.path?.replace(/\/(?:\.agents|\.claude)\/skills\/[^/]+\/?$/, "");
      const place =
        variant.scope === "global"
          ? "Everywhere"
          : (projectPath?.split("/").filter(Boolean).at(-1) ?? "One project");
      const nodeState = skill.nodes[variant.hostId]?.state ?? "synced";
      return {
        id: variant.id,
        state: nodeState,
        name: `${place} · ${hostName(variant.hostId)}`,
        nameColor: "#cfcfd6",
        label: harnessMeta[variant.harness]?.name ?? variant.harness,
        labelColor: nodeState === "drift" ? "#e8c06a" : "#9bc0f0",
        info: variant.path ?? variant.locator,
        hasAction: false,
      };
    })
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name) ||
        a.info.localeCompare(b.info) ||
        a.label.localeCompare(b.label),
    );
  const sourceOptions = skill.variants.map((variant) => ({
    value: variant.id,
    label: `${harnessMeta[variant.harness]?.name ?? variant.harness} on ${hostName(variant.hostId)}, ${variant.path ?? variant.locator}`,
  }));
  const projectOptions = deployments.filter(
    (deployment: any) =>
      !state.skillInstallHostId || deployment.hostId === state.skillInstallHostId,
  );
  const existingTarget = skills
    .filter((candidate) => candidate.id === skill.id)
    .flatMap((candidate) => candidate.variants)
    .find(
      (variant) =>
        variant.hostId === state.skillInstallHostId &&
        variant.harness === state.skillInstallHarness &&
        variant.scope === state.skillInstallScope &&
        (state.skillInstallScope === "global" ||
          variant.path?.startsWith(state.skillInstallProjectPath)),
    );
  const targetRoot =
    state.skillInstallScope === "project"
      ? state.skillInstallProjectPath
        ? `${state.skillInstallProjectPath}/${state.skillInstallHarness === "codex" ? ".agents" : ".claude"}/skills`
        : ""
      : state.skillInstallHarness === "codex"
        ? "~/.agents/skills"
        : "~/.claude/skills";
  const install = {
    open: state.skillInstallOpen,
    sourceVariantId: state.skillInstallSourceVariantId,
    hostId: state.skillInstallHostId,
    harness: state.skillInstallHarness,
    scope: state.skillInstallScope,
    projectPath: state.skillInstallProjectPath,
    overwrite: state.skillInstallOverwrite,
    busy: state.skillInstallBusy,
    error: state.skillInstallError,
    sourceOptions,
    hostOptions: machines.map((machine) => ({ value: machine.id, label: hostName(machine.id) })),
    projectOptions,
    targetPath: targetRoot ? `${targetRoot}/${skill.name}` : "Choose a project",
    existingTarget: existingTarget
      ? `A ${harnessMeta[existingTarget.harness]?.name ?? existingTarget.harness} copy already exists at ${existingTarget.path}.`
      : "",
    canSubmit:
      !!state.skillInstallSourceVariantId &&
      !!state.skillInstallHostId &&
      (state.skillInstallScope === "global" || !!state.skillInstallProjectPath) &&
      (!existingTarget || state.skillInstallOverwrite),
    onOpen: () => controller.openSkillInstall(skill.catalogId),
    onClose: () => controller.closeSkillInstall(),
    onSource: (event: any) =>
      controller.setState({ skillInstallSourceVariantId: event.target.value }),
    onSourceValue: (value: string) => controller.setState({ skillInstallSourceVariantId: value }),
    onHost: (event: any) =>
      controller.setState({
        skillInstallHostId: event.target.value,
        skillInstallProjectPath: "",
        skillInstallOverwrite: false,
      }),
    onHostValue: (value: string) =>
      controller.setState({
        skillInstallHostId: value,
        skillInstallProjectPath: "",
        skillInstallOverwrite: false,
      }),
    onHarness: (event: any) =>
      controller.setState({
        skillInstallHarness: event.target.value,
        skillInstallOverwrite: false,
      }),
    onHarnessValue: (value: string) =>
      controller.setState({
        skillInstallHarness: value,
        skillInstallOverwrite: false,
      }),
    onScope: (event: any) =>
      controller.setState({
        skillInstallScope: event.target.value,
        skillInstallProjectPath: "",
        skillInstallOverwrite: false,
      }),
    onScopeValue: (value: string) =>
      controller.setState({
        skillInstallScope: value,
        skillInstallProjectPath: "",
        skillInstallOverwrite: false,
      }),
    onProject: (event: any) =>
      controller.setState({
        skillInstallProjectPath: event.target.value,
        skillInstallOverwrite: false,
      }),
    onProjectValue: (value: string) =>
      controller.setState({
        skillInstallProjectPath: value,
        skillInstallOverwrite: false,
      }),
    onOverwrite: (event: any) =>
      controller.setState({ skillInstallOverwrite: event.target.checked }),
    onOverwriteValue: (value: boolean) => controller.setState({ skillInstallOverwrite: value }),
    onSubmit: () => controller.makeSkillAvailable(skill.catalogId),
  };
  const importToLibrary = {
    open: state.skillImportOpen,
    busy: state.skillImportBusy,
    error: state.skillImportError,
    replace: state.skillImportReplace,
    removeSource: state.skillImportRemoveSource,
    sourceVariantId: sourceVariant?.id ?? "",
    sourceOptions,
    managed: Boolean(managedSkill),
    current: managedRevisionMatches,
    sourceLabel: sourceVariant
      ? `${harnessMeta[sourceVariant.harness]?.name ?? sourceVariant.harness} on ${hostName(sourceVariant.hostId)}, ${sourceVariant.scope === "global" ? "everywhere" : "one project"}`
      : "No copy found on a host",
    needsReplace: Boolean(sourceVariant && managedSkill && !managedRevisionMatches),
    canSubmit:
      Boolean(sourceVariant) &&
      (!managedSkill || managedRevisionMatches || state.skillImportReplace) &&
      !state.skillImportBusy,
    onOpen: () => controller.openSkillImport(skill.catalogId),
    onClose: () => controller.closeSkillImport(),
    onReplace: (event: any) => controller.setState({ skillImportReplace: event.target.checked }),
    onReplaceValue: (value: boolean) => controller.setState({ skillImportReplace: value }),
    onRemoveSource: (event: any) =>
      controller.setState({ skillImportRemoveSource: event.target.checked }),
    onRemoveSourceValue: (value: boolean) =>
      controller.setState({ skillImportRemoveSource: value }),
    onSource: (event: any) =>
      controller.setState({
        skillImportSourceVariantId: event.target.value,
        skillImportReplace: false,
        skillImportRemoveSource: false,
        skillImportError: "",
      }),
    onSourceValue: (value: string) =>
      controller.setState({
        skillImportSourceVariantId: value,
        skillImportReplace: false,
        skillImportRemoveSource: false,
        skillImportError: "",
      }),
    onSubmit: () => controller.importSkillToLibrary(skill.catalogId),
  };
  const onAddToBundle = () => {
    if (!managedSkill) {
      controller.setState({
        skillImportOpen: true,
        skillImportError: "Add this skill to the Library before putting it in a preset.",
      });
      return;
    }
    controller.openAddToBundle({ kind: "skill", assetId: managedSkill.id });
  };
  const versions = skill.versions.map((version: any, index: number) => ({
    ver:
      libraryVersionLabel(version.ver) ||
      (version.ver === currentVersion ? "Current version" : `Earlier version ${index + 1}`),
    isDefault: version.ver === currentVersion,
    passText: version.ver === currentVersion ? "In use" : "",
    fg: version.ver === currentVersion ? "#9bc0f0" : "#8a8a93",
    canPromote: false,
  }));

  return {
    id: skill.id,
    name: skill.name,
    desc: skill.desc,
    curVer: libraryVersionLabel(currentVersion),
    inLibrary: Boolean(managedSkill),
    sourceLabel: skill.repo || sourceMeta[skill.source as keyof typeof sourceMeta].label,
    isGithub: skill.source === "github",
    scopeText: skillAvailabilityLabel(skill),
    onUse: () => controller.useSkillInSession(skill.catalogId),
    back: () => controller.closeLibDetail(),
    hasUpdate: !!skill.update,
    updateVer: skill.update ? "v" + skill.update.ver : "",
    updateNote: skill.update ? "· pushed " + skill.update.age + " ago · " + skill.update.note : "",
    onPull: () => controller.pullSkillUpdate(skill.id),
    compat,
    translate,
    lineageRows: (skill.translationLinks ?? []).map((link: any) => {
      const source = (skill.variants ?? []).find(
        (variant: any) => variant.id === link.sourceVariantId,
      );
      const target = (skill.variants ?? []).find(
        (variant: any) => variant.id === link.targetVariantId,
      );
      const statusLabel =
        link.status === "clean"
          ? "in sync"
          : link.status === "source_changed"
            ? "source changed"
            : link.status === "target_changed"
              ? "target changed"
              : link.status === "both_changed"
                ? "both changed"
                : "target missing";
      return {
        id: link.id,
        source: `${harnessMeta[link.sourceHarness as keyof typeof harnessMeta]?.name ?? link.sourceHarness}${libraryVersionLabel(source?.version) ? ` ${libraryVersionLabel(source?.version)}` : ""}`,
        target: `${harnessMeta[link.targetHarness as keyof typeof harnessMeta]?.name ?? link.targetHarness}${libraryVersionLabel(target?.version) ? ` ${libraryVersionLabel(target?.version)}` : ""}`,
        status: statusLabel,
        statusColor: link.status === "clean" ? "#7ee29a" : "#e8c06a",
        sourceHash: link.sourceBaselineHash,
        targetHash: link.targetBaselineHash,
        sessionText: "",
        needsSync: link.status !== "clean",
        onSync: () => controller.syncSkillTranslationLink(link.id),
      };
    }),
    hasLineage: (skill.translationLinks ?? []).length > 0,
    hasTranslate: translate.length > 0,
    coverNote:
      placementRows.length +
      (placementRows.length === 1 ? " place" : " places") +
      (coverage.drift ? " · " + coverage.drift + " out of date" : ""),
    nodeRows: placementRows,
    install,
    importToLibrary,
    onAddToBundle,
    files: skill.files.map((file: string) => ({ name: file, isRoot: file === "SKILL.md" })),
    fileNote: `${skill.files.length} file${skill.files.length === 1 ? "" : "s"}`,
    versions,
    isAB: false,
    presetChips: skill.presets,
    hasPresets: skill.presets.length > 0,
  };
}
