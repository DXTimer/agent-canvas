import type {
  BootstrapHostRequest,
  RegisterHostRequest,
  RuntimeAdapter,
  SourceSensitivity,
  UpdateHostDaemonRequest,
} from "@agent-canvas/shared";
import type { State } from "./types";

export function hostTrustPolicy(state: State, includeEmptyRoots = false) {
  const allowedRuntimeAdapters: RuntimeAdapter[] = [];
  if (state.rAllowClaude) allowedRuntimeAdapters.push("claude-code");
  if (state.rAllowCodex) allowedRuntimeAdapters.push("codex-cli");
  const approvedRoots = state.rApprovedRoots
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
  const allowedSourceSensitivities: SourceSensitivity[] = [];
  if (state.rAllowSourcePublic) allowedSourceSensitivities.push("public");
  if (state.rAllowSourceInternal) allowedSourceSensitivities.push("internal");
  if (state.rAllowSourceConfidential) allowedSourceSensitivities.push("confidential");
  if (state.rAllowSourceRestricted) allowedSourceSensitivities.push("restricted");
  return {
    ...(approvedRoots.length || includeEmptyRoots ? { approvedRoots } : {}),
    allowedRuntimeAdapters,
    allowedSourceSensitivities,
    terminalPermission: state.rTerminalPermission,
    readOnly: state.rReadOnly,
  };
}

export function registerHostRequest(state: State): RegisterHostRequest {
  const trust = hostTrustPolicy(state, false);
  return {
    address: state.rAddress,
    user: state.rUser,
    auth:
      state.rAuth === "key"
        ? ({ kind: "key", keyPathOrValue: state.rSecret } as const)
        : ({ kind: "password", value: state.rSecret } as const),
    pairingToken: state.rPairingToken.trim() || undefined,
    trust,
  };
}

export function sshSetupRequest(state: State): BootstrapHostRequest {
  return {
    address: state.rAddress,
    sshUser: state.rUser.trim(),
    sshPort: Number(state.rSshPort) || 22,
    sshAuth:
      state.rAuth === "key"
        ? ({ kind: "key", keyPathOrValue: state.rSecret } as const)
        : ({ kind: "password", value: state.rSecret } as const),
    daemonPort: Number(state.rDaemonPort) || 43187,
    installDir: state.rInstallDir.trim() || "~/.agent-canvas/daemon",
    trust: hostTrustPolicy(state, true),
  };
}

/**
 * `updateHostDaemon` targets an already-registered host, so the daemon resolves
 * the SSH address from the stored host record and its request schema is strict:
 * sending `address` fails validation. Reuse the bootstrap payload minus that key.
 */
export function daemonUpdateRequest(state: State): UpdateHostDaemonRequest {
  const { address: _address, ...rest } = sshSetupRequest(state);
  return rest;
}
