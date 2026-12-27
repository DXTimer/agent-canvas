import type { LibrarySnapshotResponse } from "@agent-canvas/shared";
import type { Harness, Mcp } from "../data/library";
import type { SetFleetState, State } from "./types";
import {
  activateLibraryMcpAction,
  deleteEditingLibraryMcpAction,
  installLibraryMcpOnNodeAction,
  restartLibraryMcpAction,
  scanLibraryMcpsAction,
  submitLibraryMcpEditorAction,
  syncLibraryMcpAction,
  toggleLibraryMcpActivationAction,
  yankLibraryMcpActivationAction,
} from "./library-mcp-actions";
import { createMcpEditorState, editMcpEditorState } from "./mcp-editor-state";

type FleetLibraryController = {
  setState: SetFleetState;
  applyLibrarySnapshot(library: LibrarySnapshotResponse): void;
  state: State;
  mcps: Mcp[];
};

export async function syncMcp(controller: FleetLibraryController, id: string) {
  return syncLibraryMcpAction({
    id,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyLibrary: (library) => controller.applyLibrarySnapshot(library),
  });
}

export async function installMcpNode(controller: FleetLibraryController, id: string, node: string) {
  return installLibraryMcpOnNodeAction({
    id,
    node,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyLibrary: (library) => controller.applyLibrarySnapshot(library),
  });
}

export async function restartMcp(controller: FleetLibraryController, id: string) {
  return restartLibraryMcpAction({
    id,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyLibrary: (library) => controller.applyLibrarySnapshot(library),
  });
}

export function openCreateMcp(controller: FleetLibraryController) {
  controller.setState(
    createMcpEditorState(controller.state.mcpDeployProjectId) as Pick<State, keyof State>,
  );
}

export function openEditMcp(controller: FleetLibraryController, id: string) {
  const mcp = controller.mcps.find((candidate) => candidate.id === id);
  if (!mcp) return;
  controller.setState(
    editMcpEditorState(mcp, controller.state.mcpDeployProjectId) as Pick<State, keyof State>,
  );
}

export function closeMcpEditor(controller: FleetLibraryController) {
  if (controller.state.mcpBusy) return;
  controller.setState({ mcpEditorOpen: false, mcpError: "", mcpDeleteConfirm: false });
}

export async function submitMcpEditor(controller: FleetLibraryController) {
  return submitLibraryMcpEditorAction({
    state: controller.state,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyLibrary: (library) => controller.applyLibrarySnapshot(library),
  });
}

export async function deleteEditingMcp(controller: FleetLibraryController) {
  return deleteEditingLibraryMcpAction({
    state: controller.state,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyLibrary: (library) => controller.applyLibrarySnapshot(library),
  });
}

export async function scanMcps(controller: FleetLibraryController) {
  return scanLibraryMcpsAction({
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyLibrary: (library) => controller.applyLibrarySnapshot(library),
  });
}

export async function activateMcp(
  controller: FleetLibraryController,
  id: string,
  harness: Harness,
  scope: "global" | "project" = "global",
  projectPath?: string,
) {
  return activateLibraryMcpAction({
    id,
    harness,
    scope,
    projectPath,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyLibrary: (library) => controller.applyLibrarySnapshot(library),
  });
}

export async function yankMcpActivation(controller: FleetLibraryController, id: string) {
  return yankLibraryMcpActivationAction({
    id,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyLibrary: (library) => controller.applyLibrarySnapshot(library),
  });
}

export async function toggleMcpActivation(
  controller: FleetLibraryController,
  id: string,
  enabled: boolean,
) {
  return toggleLibraryMcpActivationAction({
    id,
    enabled,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyLibrary: (library) => controller.applyLibrarySnapshot(library),
  });
}
