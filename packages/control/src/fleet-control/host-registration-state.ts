import { directDaemonPort } from "@agent-canvas/shared";
import type { Machine, State } from "./types";

type HostRegistrationMode = "edit" | "setup" | "update" | "manualPair";

const SSH_DEFAULTS = {
  rSshPort: "22",
  rDaemonPort: "43187",
  rInstallDir: "~/.agent-canvas/daemon",
};

const registerDialogDefaults = {
  view: "fleet",
  registerOpen: true,
  paletteOpen: false,
  rAuth: "key",
  ...SSH_DEFAULTS,
  rUser: "",
  rSecret: "",
  rSecretVisible: false,
  rPairingToken: "",
  rTest: "",
  registerBusy: "",
} satisfies Partial<State>;

function registrationIds(mode?: HostRegistrationMode, id = "") {
  return {
    editHostId: mode === "edit" ? id : "",
    setupHostId: mode === "setup" ? id : "",
    updateHostId: mode === "update" ? id : "",
    manualPairHostId: mode === "manualPair" ? id : "",
  };
}

function machineTrustState(machine: Machine) {
  return {
    rIsLocalHost: machine.local,
    rApprovedRoots: machine.approvedRoots.join("\n"),
    rAllowClaude: machine.allowedTools.includes("claude"),
    rAllowCodex: machine.allowedTools.includes("codex"),
    rAllowSourcePublic: (machine.allowedSourceSensitivities ?? ["public", "internal"]).includes(
      "public",
    ),
    rAllowSourceInternal: (machine.allowedSourceSensitivities ?? ["public", "internal"]).includes(
      "internal",
    ),
    rAllowSourceConfidential: (machine.allowedSourceSensitivities ?? []).includes("confidential"),
    rAllowSourceRestricted: (machine.allowedSourceSensitivities ?? []).includes("restricted"),
    rTerminalPermission: machine.terminalPermission,
    rReadOnly: machine.readOnly,
  };
}

export function newHostRegistrationState(address = "") {
  return {
    ...registerDialogDefaults,
    ...registrationIds(),
    rAddress: address,
    rIsLocalHost: false,
    rApprovedRoots: "",
    rAllowClaude: true,
    rAllowCodex: true,
    rAllowSourcePublic: true,
    rAllowSourceInternal: true,
    rAllowSourceConfidential: false,
    rAllowSourceRestricted: false,
    rTerminalPermission: true,
    rReadOnly: false,
  };
}

export function existingHostRegistrationState(machine: Machine, mode: HostRegistrationMode) {
  return {
    ...registerDialogDefaults,
    ...registrationIds(mode, machine.id),
    rAddress: machine.addr,
    rDaemonPort: String(directDaemonPort(machine.addr) ?? SSH_DEFAULTS.rDaemonPort),
    ...machineTrustState(machine),
  };
}

export const resetHostRegistrationState = {
  registerOpen: false,
  editHostId: "",
  setupHostId: "",
  updateHostId: "",
  manualPairHostId: "",
  rAddress: "",
  ...SSH_DEFAULTS,
  rUser: "",
  rSecret: "",
  rSecretVisible: false,
  rPairingToken: "",
  rIsLocalHost: false,
  rApprovedRoots: "",
  rAllowClaude: true,
  rAllowCodex: true,
  rAllowSourcePublic: true,
  rAllowSourceInternal: true,
  rAllowSourceConfidential: false,
  rAllowSourceRestricted: false,
  rTerminalPermission: true,
  rReadOnly: false,
  rTest: "",
  registerBusy: "",
  view: "fleet",
} satisfies Partial<State>;
