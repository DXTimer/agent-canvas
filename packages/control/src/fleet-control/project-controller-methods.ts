import type { FleetStore } from "../data/store";
import type { Machine, SetFleetState, State } from "./types";
import {
  setAddProjectMachinePathState,
  setupProjectDeploymentAction,
  submitAddProjectAction,
  toggleAddProjectMachineState,
} from "./add-project-actions";

type FleetProjectController = {
  state: State;
  setState: SetFleetState;
  store: Pick<FleetStore, "loaded" | "load">;
  currentMachines(): Machine[];
  canSetupProjectOn(machine: Machine): boolean;
};

const setupRequestsByController = new WeakMap<object, Set<string>>();
const addRequestsByController = new WeakMap<object, Set<string>>();

function requestsFor(requestsByController: WeakMap<object, Set<string>>, controller: object) {
  let requests = requestsByController.get(controller);
  if (!requests) {
    requests = new Set<string>();
    requestsByController.set(controller, requests);
  }
  return requests;
}

export function toggleApMachine(controller: FleetProjectController, id: string) {
  controller.setState(
    toggleAddProjectMachineState(controller.state, id) as Pick<State, keyof State>,
  );
}

export function setApPath(controller: FleetProjectController, id: string, value: string) {
  controller.setState(
    setAddProjectMachinePathState(controller.state, id, value) as Pick<State, keyof State>,
  );
}

export async function submitAddProject(controller: FleetProjectController) {
  return submitAddProjectAction({
    state: controller.state,
    storeLoaded: controller.store.loaded,
    setupCapableMachines: controller
      .currentMachines()
      .filter((machine) => controller.canSetupProjectOn(machine)),
    inFlight: requestsFor(addRequestsByController, controller),
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    reloadStore: () => controller.store.load(),
  });
}

export async function setupOn(
  controller: FleetProjectController,
  projectId: string,
  machineId: string,
) {
  return setupProjectDeploymentAction({
    projectId,
    machineId,
    storeLoaded: controller.store.loaded,
    inFlight: requestsFor(setupRequestsByController, controller),
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    reloadStore: () => controller.store.load(),
  });
}
