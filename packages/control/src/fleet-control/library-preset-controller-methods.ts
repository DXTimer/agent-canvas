/* eslint-disable @typescript-eslint/no-explicit-any */
import type { LibrarySetup, LibrarySnapshotResponse } from "@agent-canvas/shared";
import * as api from "../data/client";
import type { LibMachine, Preset } from "../data/library";
import type { SetFleetState, State } from "./types";

type Controller = {
  setState: SetFleetState;
  applyLibrarySnapshot(library: LibrarySnapshotResponse): void;
  presets: Preset[];
  setups: LibrarySetup[];
  libMachines: LibMachine[];
  state: Pick<
    State,
    | "presetName"
    | "presetDesc"
    | "presetColor"
    | "presetSkillIds"
    | "presetMcpIds"
    | "presetTargetHarness"
    | "presetTargetScope"
    | "presetEditingId"
    | "setupItems"
    | "setupName"
    | "librarySetupHostId"
    | "setupHarness"
    | "setupScope"
    | "setupProjectPath"
    | "setupApplyId"
    | "setupApplyOverwrite"
  >;
};

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function presetRequest(controller: Controller) {
  return {
    name: controller.state.presetName,
    desc: controller.state.presetDesc,
    color: controller.state.presetColor,
    items: [
      ...controller.state.presetSkillIds.map((assetId: string) => ({
        kind: "skill" as const,
        assetId,
      })),
      ...controller.state.presetMcpIds.map((assetId: string) => ({
        kind: "mcp" as const,
        assetId,
      })),
    ],
    target:
      controller.state.presetTargetHarness === "any" && controller.state.presetTargetScope === "any"
        ? undefined
        : {
            harness:
              controller.state.presetTargetHarness === "any"
                ? undefined
                : controller.state.presetTargetHarness,
            scope:
              controller.state.presetTargetScope === "any"
                ? undefined
                : controller.state.presetTargetScope,
          },
  };
}

export function openCreatePreset(controller: Controller) {
  controller.setState({
    presetEditorOpen: true,
    presetEditingId: "",
    presetName: "",
    presetDesc: "",
    presetColor: "#4493f8",
    presetSkillIds: [],
    presetMcpIds: [],
    presetTargetHarness: "any",
    presetTargetScope: "any",
    presetError: "",
  });
}

export function openEditPreset(controller: Controller, id: string) {
  const preset = controller.presets.find((candidate: any) => candidate.id === id);
  if (!preset) return;
  controller.setState({
    presetEditorOpen: true,
    presetEditingId: id,
    presetName: preset.name,
    presetDesc: preset.desc,
    presetColor: preset.color,
    presetSkillIds: preset.items
      .filter((item: any) => item.kind === "skill")
      .map((item: any) => item.assetId),
    presetMcpIds: preset.items
      .filter((item: any) => item.kind === "mcp")
      .map((item: any) => item.assetId),
    presetTargetHarness: preset.target?.harness ?? "any",
    presetTargetScope: preset.target?.scope ?? "any",
    presetError: "",
  });
}

export function closePresetEditor(controller: Controller) {
  controller.setState({ presetEditorOpen: false, presetError: "" });
}

export function togglePresetItem(controller: Controller, kind: "skill" | "mcp", id: string) {
  const key = kind === "skill" ? "presetSkillIds" : "presetMcpIds";
  controller.setState(
    (state: State) =>
      ({
        [key]: state[key].includes(id)
          ? state[key].filter((candidate) => candidate !== id)
          : [...state[key], id],
      }) as unknown as Pick<State, keyof State>,
  );
}

export async function submitPreset(controller: Controller) {
  controller.setState({ presetBusy: true, presetError: "" });
  try {
    const response = controller.state.presetEditingId
      ? await api.updateLibraryPreset(controller.state.presetEditingId, presetRequest(controller))
      : await api.createLibraryPreset(presetRequest(controller));
    controller.applyLibrarySnapshot(response.library);
    controller.setState((state: any) => ({
      presetBusy: false,
      presetEditorOpen: false,
      presetError: "",
      tick: state.tick + 1,
    }));
  } catch (error) {
    controller.setState({ presetBusy: false, presetError: errorMessage(error) });
  }
}

export async function deletePreset(controller: Controller) {
  if (!controller.state.presetEditingId) return;
  controller.setState({ presetBusy: true, presetError: "" });
  try {
    const response = await api.deleteLibraryPreset(controller.state.presetEditingId);
    controller.applyLibrarySnapshot(response.library);
    controller.setState((state: any) => ({
      presetBusy: false,
      presetEditorOpen: false,
      presetError: "",
      tick: state.tick + 1,
    }));
  } catch (error) {
    controller.setState({ presetBusy: false, presetError: errorMessage(error) });
  }
}

export function openPresetSetup(controller: Controller, presetId: string) {
  const preset = controller.presets.find((candidate: any) => candidate.id === presetId);
  if (!preset) return;
  const host =
    controller.libMachines.find((machine: any) => machine.status === "live") ??
    controller.libMachines[0];
  controller.setState({
    setupComposerOpen: true,
    setupPresetId: presetId,
    setupName: preset.name,
    setupItems: preset.items,
    librarySetupHostId: host?.id ?? "",
    setupHarness: preset.target?.harness ?? "codex",
    setupScope: preset.target?.scope ?? "global",
    setupProjectPath: "",
    setupPreview: null,
    setupApplyOverwrite: false,
    setupError: "",
  });
}

export function closePresetSetup(controller: Controller) {
  controller.setState({ setupComposerOpen: false, setupPreview: null, setupError: "" });
}

function setupRequest(controller: Controller) {
  if (!controller.state.setupItems.length) throw new Error("The setup has no Library assets.");
  return {
    name: controller.state.setupName,
    target: {
      hostId: controller.state.librarySetupHostId,
      harness: controller.state.setupHarness,
      scope: controller.state.setupScope,
      projectPath:
        controller.state.setupScope === "project" ? controller.state.setupProjectPath : undefined,
    },
    items: controller.state.setupItems,
  };
}

export async function previewPresetSetup(controller: Controller) {
  controller.setState({ setupBusy: true, setupError: "", setupPreview: null });
  try {
    const response = await api.previewLibrarySetup(setupRequest(controller));
    controller.setState({ setupBusy: false, setupPreview: response.preview ?? null });
  } catch (error) {
    controller.setState({ setupBusy: false, setupError: errorMessage(error) });
  }
}

export async function savePresetSetup(controller: Controller) {
  controller.setState({ setupBusy: true, setupError: "" });
  try {
    const response = await api.saveLibrarySetup(setupRequest(controller));
    controller.applyLibrarySnapshot(response.library);
    controller.setState((state: any) => ({
      setupBusy: false,
      setupComposerOpen: false,
      setupPreview: null,
      tick: state.tick + 1,
    }));
  } catch (error) {
    controller.setState({ setupBusy: false, setupError: errorMessage(error) });
  }
}

export async function openSetupApply(controller: Controller, id: string) {
  const setup = controller.setups.find((candidate: any) => candidate.id === id);
  if (!setup) return;
  controller.setState({
    setupApplyId: id,
    setupApplyPreview: null,
    setupApplyOverwrite: false,
    setupApplyBusy: true,
    setupApplyError: "",
  });
  try {
    const response = await api.previewLibrarySetup({
      name: setup.name,
      target: setup.target,
      items: setup.items,
    });
    controller.setState({ setupApplyBusy: false, setupApplyPreview: response.preview ?? null });
  } catch (error) {
    controller.setState({ setupApplyBusy: false, setupApplyError: errorMessage(error) });
  }
}

export function closeSetupApply(controller: Controller) {
  controller.setState({
    setupApplyId: "",
    setupApplyPreview: null,
    setupApplyOverwrite: false,
    setupApplyError: "",
  });
}

export async function applySavedSetup(controller: Controller) {
  const setup = controller.setups.find(
    (candidate: any) => candidate.id === controller.state.setupApplyId,
  );
  if (!setup) return;
  controller.setState({ setupApplyBusy: true, setupApplyError: "" });
  try {
    const response = await api.applyLibrarySetup(setup.id, {
      expectedUpdatedAt: setup.updatedAt,
      overwriteConflicts: controller.state.setupApplyOverwrite,
    });
    controller.applyLibrarySnapshot(response.library);
    controller.setState((state: any) => ({
      setupApplyId: "",
      setupApplyPreview: null,
      setupApplyOverwrite: false,
      setupApplyBusy: false,
      tick: state.tick + 1,
    }));
  } catch (error) {
    controller.setState({ setupApplyBusy: false, setupApplyError: errorMessage(error) });
  }
}
