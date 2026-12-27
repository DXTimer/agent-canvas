import { platform } from "../platform";
import type { FleetStore } from "../data/store";
import type { Machine, SetFleetState, State } from "./types";
import {
  restartMachineDaemonAction,
  retryMachineAction,
  submitRegisterHostAction,
  testRegisterHostAction,
} from "./host-registration-actions";
import {
  hostTrustPolicy,
  registerHostRequest,
  sshSetupRequest,
} from "./host-registration-requests";
import { existingHostRegistrationState, newHostRegistrationState } from "./host-registration-state";

type FleetHostController = {
  state: State;
  setState: SetFleetState;
  store: Pick<FleetStore, "load" | "applyDelta">;
  currentMachines(): Machine[];
};

export function openRegisterMachine(controller: FleetHostController, address = "") {
  controller.setState(newHostRegistrationState(address));
}

export function openEditMachine(controller: FleetHostController, id: string) {
  const machine = controller.currentMachines().find((candidate) => candidate.id === id);
  if (!machine) return;
  controller.setState(existingHostRegistrationState(machine, "edit"));
}

export function runSetup(controller: FleetHostController, id: string) {
  const machine = controller.currentMachines().find((candidate) => candidate.id === id);
  if (!machine) return;
  controller.setState(existingHostRegistrationState(machine, "setup"));
}

export function runUpdate(controller: FleetHostController, id: string) {
  const machine = controller.currentMachines().find((candidate) => candidate.id === id);
  if (!machine) return;
  controller.setState(existingHostRegistrationState(machine, "update"));
}

export function openManualPairMachine(controller: FleetHostController, id: string) {
  const machine = controller.currentMachines().find((candidate) => candidate.id === id);
  if (!machine) return;
  controller.setState(existingHostRegistrationState(machine, "manualPair"));
}

export async function retryMachine(controller: FleetHostController, id: string) {
  return retryMachineAction({
    id,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    reloadStore: () => controller.store.load(),
  });
}

export async function restartMachineDaemon(controller: FleetHostController, id: string) {
  return restartMachineDaemonAction({
    id,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    confirmUser: (message) => platform.confirm(message),
  });
}

export function trustPolicy(controller: FleetHostController, includeEmptyRoots = false) {
  return hostTrustPolicy(controller.state, includeEmptyRoots);
}

export function registerRequest(controller: FleetHostController) {
  return registerHostRequest(controller.state);
}

export function sshSetupRequestForState(controller: FleetHostController) {
  return sshSetupRequest(controller.state);
}

export function actionError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export async function testRegisterHost(controller: FleetHostController) {
  return testRegisterHostAction({
    state: controller.state,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
  });
}

export async function submitRegisterHost(controller: FleetHostController) {
  return submitRegisterHostAction({
    state: controller.state,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applyHost: (host) => controller.store.applyDelta({ kind: "host_status", host }),
    reloadStore: () => controller.store.load(),
  });
}
