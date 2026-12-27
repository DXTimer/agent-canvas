import {
  RUNTIME_ADAPTERS,
  deriveMachineStatus,
  sessionRuntimeModesForHost,
  type DaemonReleaseMetadata,
  type HostRecord,
  type SessionRuntimeMode,
  type SessionRecord,
} from "@agent-canvas/shared";
import { relativeTime, runtimeAdapterLabels } from "./view-model-formatters";

export type MachineVM = {
  canStart?: boolean;
  id: string;
  name: string;
  addr: string;
  os: string;
  local: boolean;
  pairingState?: NonNullable<HostRecord["pairing"]>["state"];
  status: ReturnType<typeof deriveMachineStatus>;
  tools: string[];
  wtAvailable: boolean;
  allowedTools: string[];
  approvedRoots: string[];
  allowedSourceSensitivities: NonNullable<HostRecord["pairing"]>["allowedSourceSensitivities"];
  terminalPermission: boolean;
  readOnly: boolean;
  sessions: number;
  load: number;
  diagnostics?: NonNullable<HostRecord["resources"]>;
  lastSeen: string;
  release?: DaemonReleaseMetadata;
  runtimeModes: readonly SessionRuntimeMode[];
};

export function toMachineVM(
  host: HostRecord,
  sessions: SessionRecord[] = [],
  referenceTime = Date.now(),
): MachineVM {
  const activeSessions = sessions.filter(
    (session) =>
      session.hostId === host.id &&
      (session.status === "running" || session.status === "starting" || session.status === "queued"),
  ).length;
  const lastSeen = host.pairing?.lastSeen ?? host.lastSeen;
  const runtimeToolLabels = (host.pairing?.allowedRuntimeAdapters ?? [])
    .map((adapter) => runtimeAdapterLabels[adapter])
    .filter(Boolean);
  const tools = host.capabilities
    .filter((capability) => capability.available)
    .map((capability) => {
      if (capability.id === "runtime.claude-code" || capability.id === "runtime.claude-code.pty") {
        return "claude";
      }
      if (capability.id === "runtime.codex-cli") return "codex";
      const kind = RUNTIME_ADAPTERS.find(kind => capability.id === `runtime.${kind}`);
      return kind ? runtimeAdapterLabels[kind] : "";
    })
    .filter(Boolean);
  return {
    canStart: host.access === undefined || host.access === "use" || host.access === "owner",
    id: host.id,
    name: host.name,
    addr: host.pairing?.address ?? host.address,
    local: host.reachableVia === "local",
    pairingState: host.pairing?.state,
    os:
      host.capabilities.find((capability) => capability.id === "os")?.detail ??
      (host.reachableVia === "local" ? "local daemon" : "remote daemon"),
    status: deriveMachineStatus(host, referenceTime),
    tools,
    wtAvailable: Boolean(
      host.capabilities.find((capability) => capability.id === "worktree.wt")?.available,
    ),
    allowedTools: runtimeToolLabels.length ? runtimeToolLabels : tools,
    approvedRoots: host.pairing?.approvedRoots ?? [],
    allowedSourceSensitivities: host.pairing?.allowedSourceSensitivities ?? ["public", "internal"],
    terminalPermission: host.pairing?.terminalPermission ?? true,
    readOnly: host.pairing?.readOnly ?? false,
    sessions: host.resources?.activeSessions ?? activeSessions,
    load: host.resources?.load ?? Math.min(1, activeSessions / 4),
    diagnostics: host.resources,
    lastSeen: relativeTime(lastSeen, referenceTime),
    release: host.release,
    runtimeModes: sessionRuntimeModesForHost(host),
  };
}
