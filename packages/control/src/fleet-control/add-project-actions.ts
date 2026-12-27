import * as api from "../data/client";
import type { Machine, State } from "./types";
import { createAddProjectRequest, resetAddProjectState } from "./add-project-request";

type StateUpdate = Partial<State> | ((state: State) => Partial<State>);
type SetControlState = (update: StateUpdate) => void;

export function projectDeploymentSetupKey(projectId: string, machineId: string) {
  return JSON.stringify([projectId, machineId]);
}

function actionError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function toggleAddProjectMachineState(state: State, id: string): Partial<State> {
  const sel = { ...state.apSel };
  sel[id] = !sel[id];
  return { apSel: sel, apError: "" };
}

export function setAddProjectMachinePathState(
  state: State,
  id: string,
  path: string,
): Partial<State> {
  return { apPaths: { ...state.apPaths, [id]: path }, apError: "" };
}

export async function submitAddProjectAction({
  state,
  storeLoaded,
  setupCapableMachines,
  inFlight,
  setState,
  reloadStore,
  addProject = api.addProject,
}: {
  state: State;
  storeLoaded: boolean;
  setupCapableMachines: Machine[];
  inFlight: Set<string>;
  setState: SetControlState;
  reloadStore: () => Promise<unknown>;
  addProject?: typeof api.addProject;
}) {
  const requestKey = "add-project";
  if (!storeLoaded || state.apBusy || inFlight.has(requestKey)) return;
  if (!state.apRepo.trim()) {
    setState({
      apError:
        state.apSrc === "git"
          ? "Enter a Git repository URL."
          : "Enter the path to an existing folder.",
    });
    return;
  }
  inFlight.add(requestKey);
  setState({ apBusy: true, apError: "" });
  try {
    await addProject(createAddProjectRequest(state, setupCapableMachines));
    await reloadStore();
    setState(resetAddProjectState);
  } catch (error) {
    setState({ apBusy: false, apError: `add failed: ${actionError(error)}` });
  } finally {
    inFlight.delete(requestKey);
  }
}

export async function setupProjectDeploymentAction({
  projectId,
  machineId,
  storeLoaded,
  inFlight,
  setState,
  reloadStore,
  setupDeployment = api.setupDeployment,
}: {
  projectId: string;
  machineId: string;
  storeLoaded: boolean;
  inFlight: Set<string>;
  setState: SetControlState;
  reloadStore: () => Promise<unknown>;
  setupDeployment?: typeof api.setupDeployment;
}) {
  if (!storeLoaded) return;
  const setupKey = projectDeploymentSetupKey(projectId, machineId);
  if (inFlight.has(setupKey)) return;

  inFlight.add(setupKey);
  setState((state) => ({
    projectSetupError: "",
    projectSetupBusy: { ...state.projectSetupBusy, [setupKey]: true },
  }));
  try {
    await setupDeployment(projectId, { projectId, hostId: machineId });
    await reloadStore();
  } catch (error) {
    setState({ projectSetupError: `setup failed: ${actionError(error)}` });
  } finally {
    inFlight.delete(setupKey);
    setState((state) => {
      const projectSetupBusy = { ...state.projectSetupBusy };
      delete projectSetupBusy[setupKey];
      return { projectSetupBusy };
    });
  }
}
