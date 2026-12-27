import type { HostRecord } from "@agent-canvas/shared";
import * as api from "../data/client";
import type { State } from "./types";
import { resetHostRegistrationState } from "./host-registration-state";
import {
  daemonUpdateRequest,
  hostTrustPolicy,
  registerHostRequest,
  sshSetupRequest,
} from "./host-registration-requests";

type StateUpdate = Partial<State> | ((state: State) => Partial<State>);
type SetControlState = (update: StateUpdate) => void;

function actionError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export async function retryMachineAction({
  id,
  setState,
  reloadStore,
}: {
  id: string;
  setState: SetControlState;
  reloadStore: () => Promise<unknown>;
}) {
  setState((state) => ({
    fleetActionErrors: { ...state.fleetActionErrors, [id]: "" },
  }));
  try {
    const result = await api.retryHost(id);
    await reloadStore();
    if (!result.ok) {
      setState((state) => ({
        fleetActionErrors: {
          ...state.fleetActionErrors,
          [id]: `retry failed: ${result.detail || "failed"}`,
        },
      }));
    }
  } catch (error) {
    setState((state) => ({
      fleetActionErrors: {
        ...state.fleetActionErrors,
        [id]: `retry failed: ${actionError(error)}`,
      },
    }));
  }
}

export async function restartMachineDaemonAction({
  id,
  setState,
  confirmUser,
}: {
  id: string;
  setState: SetControlState;
  confirmUser: (message: string) => boolean | Promise<boolean>;
}) {
  if (
    !(await confirmUser(
      "Restart the Agent Canvas daemon on this machine? Live terminals will reattach when possible.",
    ))
  ) {
    return;
  }
  setState((state) => ({
    fleetActionErrors: { ...state.fleetActionErrors, [id]: "" },
  }));
  try {
    await api.restartHostDaemon(id);
  } catch (error) {
    setState((state) => ({
      fleetActionErrors: {
        ...state.fleetActionErrors,
        [id]: `restart failed: ${actionError(error)}`,
      },
    }));
  }
}

export async function testRegisterHostAction({
  state,
  setState,
}: {
  state: State;
  setState: SetControlState;
}) {
  if (state.registerBusy) return;
  try {
    if (state.setupHostId || state.updateHostId) {
      if (!state.rUser.trim()) {
        setState({ rTest: "test failed: SSH user required" });
        return;
      }
      const hostId = state.setupHostId || state.updateHostId;
      setState({ registerBusy: "test", rTest: "Testing SSH connection..." });
      const result = await api.testHostSetup(hostId, sshSetupRequest(state));
      setState({
        rTest: result.ok ? result.detail || "SSH connection ok" : result.detail || "SSH failed",
      });
      return;
    }
    setState({ registerBusy: "test", rTest: "Testing daemon connection..." });
    const result = await api.testHost(registerHostRequest(state));
    setState({
      rTest: result.ok ? result.detail || "connection ok" : result.detail || "failed",
    });
  } catch (error) {
    setState({ rTest: `test failed: ${actionError(error)}` });
  } finally {
    setState({ registerBusy: "" });
  }
}

function submitFailurePrefix(state: State) {
  return state.setupHostId
    ? "setup"
    : state.updateHostId
      ? "update"
      : state.manualPairHostId
        ? "manual pair"
        : state.editHostId
          ? "save"
          : "register";
}

export async function submitRegisterHostAction({
  state,
  setState,
  applyHost,
  reloadStore,
}: {
  state: State;
  setState: SetControlState;
  applyHost: (host: HostRecord) => void;
  reloadStore: () => Promise<unknown>;
}) {
  if (state.registerBusy) return;
  try {
    let response;
    if (state.setupHostId) {
      if (!state.rUser.trim()) {
        setState({ rTest: "setup failed: SSH user required" });
        return;
      }
      setState({ registerBusy: "submit", rTest: "Setting up daemon over SSH..." });
      response = await api.bootstrapHost(state.setupHostId, sshSetupRequest(state));
    } else if (state.updateHostId) {
      if (!state.rUser.trim()) {
        setState({ rTest: "update failed: SSH user required" });
        return;
      }
      setState({ registerBusy: "submit", rTest: "Updating daemon over SSH..." });
      response = await api.updateHostDaemon(state.updateHostId, daemonUpdateRequest(state));
    } else if (state.manualPairHostId) {
      const token = state.rPairingToken.trim();
      if (!token) {
        setState({ rTest: "manual pair failed: pairing token required" });
        return;
      }
      setState({ registerBusy: "submit", rTest: "Pairing daemon..." });
      await api.updateHost(state.manualPairHostId, {
        address: state.rAddress,
        trust: hostTrustPolicy(state, true),
      });
      response = await api.pairHost(state.manualPairHostId, {
        token,
        trust: hostTrustPolicy(state, true),
      });
    } else if (state.editHostId) {
      setState({ registerBusy: "submit", rTest: "Saving machine settings..." });
      response = await api.updateHost(state.editHostId, {
        // The controller host's address belongs to the daemon that serves this
        // request; only its trust policy is the operator's to edit.
        ...(state.rIsLocalHost ? {} : { address: state.rAddress }),
        trust: hostTrustPolicy(state, true),
      });
    } else {
      setState({ registerBusy: "submit", rTest: "Adding machine..." });
      response = await api.registerHost(registerHostRequest(state));
    }
    applyHost(response.host);
    await reloadStore();
    setState(resetHostRegistrationState);
  } catch (error) {
    setState({
      rTest: `${submitFailurePrefix(state)} failed: ${actionError(error)}`,
      registerBusy: "",
    });
  }
}
