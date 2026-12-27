import type { RuntimeAdapter } from "./runtime";
import type { SourceSensitivity } from "./external-data";
import { SESSION_RUNTIME_MODES, type SessionRuntimeMode } from "./sessions";

/** HTTPS addresses can name a reverse proxy rather than the daemon listener. */
export function directDaemonPort(address: string): number | undefined {
  try {
    const url = new URL(address.includes("://") ? address : `http://${address}`);
    return url.protocol === "http:" && url.port ? Number(url.port) : undefined;
  } catch {
    return undefined;
  }
}

export const SESSION_RUNTIME_MODES_CAPABILITY_ID = "protocol.session-runtime-modes";
export const LEGACY_SESSION_RUNTIME_MODES: readonly SessionRuntimeMode[] = [
  "approval-required",
  "full-access",
];

export type HostCapability = {
  id: string;
  label: string;
  available: boolean;
  detail?: string;
  /** Machine-readable bounded values for negotiated protocol capabilities. */
  values?: string[];
};

/**
 * Resolve daemon-advertised modes. Absence means a pre-negotiation daemon: it
 * can still honor the historical default and bypass bit, but typed intermediate
 * modes must not be offered because older daemons silently discard them.
 */
export function sessionRuntimeModesForHost(
  host?: Pick<HostRecord, "capabilities">,
): readonly SessionRuntimeMode[] {
  const advertised = host?.capabilities.find(
    (capability) => capability.id === SESSION_RUNTIME_MODES_CAPABILITY_ID,
  );
  if (!advertised?.available || !Array.isArray(advertised.values)) {
    return LEGACY_SESSION_RUNTIME_MODES;
  }
  const modes = SESSION_RUNTIME_MODES.filter((mode) => advertised.values?.includes(mode));
  return modes.length ? modes : LEGACY_SESSION_RUNTIME_MODES;
}

export type HostRecord = {
  access?: import("./deployment").ResourceAccess;
  id: string;
  name: string;
  address: string;
  daemonVersion: string;
  capabilities: HostCapability[];
  lastSeen: string;
  status: "online" | "offline";
  reachableVia?: "local" | "tailscale" | "ssh";
  resources?: HostResources;
  pairing?: HostPairing;
  release?: DaemonReleaseMetadata;
  runtimeEventsCompatibility?: { state: "update_required"; message: string };
};

export type HostResources = {
  cpuPercent: number;
  memoryPercent: number;
  diskAvailableGb: number;
  activeSessions: number;
  load: number;
  cpuCount?: number;
  loadAverage?: [number, number, number];
  memoryTotalBytes?: number;
  memoryAvailableBytes?: number;
  diskTotalGb?: number;
  diskUsedPercent?: number;
  daemonRssBytes?: number;
  daemonHeapUsedBytes?: number;
  uptimeSeconds?: number;
};

export type HostPairing = {
  state: "paired" | "pairing" | "unpaired" | "error";
  lastSeen: string;
  address: string;
  publicKey?: string;
  pairedAt?: string;
  approvedRoots?: string[];
  allowedRuntimeAdapters?: RuntimeAdapter[];
  terminalPermission?: boolean;
  readOnly?: boolean;
  allowedSourceSensitivities?: SourceSensitivity[];
};

export type DaemonReleaseMetadata = {
  id: string;
  version: string;
  gitSha: string;
  createdAt: string;
  sha256?: string;
};

/**
 * How often a daemon emits its own `host_status`.
 *
 * This is the traffic FLOOR of the SSE stream: `heartbeatSelf` runs on this
 * interval and emits the local host unconditionally, so any connected client
 * sees at least one delta per interval even on a completely idle fleet with no
 * remotes. A client can therefore tell "quiet" from "dead" without a
 * keepalive frame — see the stream watchdog in the control store, which is
 * defined as a multiple of this.
 *
 * Shared so the client's staleness threshold cannot silently drift from the
 * daemon's cadence.
 */
export const HOST_HEARTBEAT_MS = 10_000;

/**
 * Daemon→browser keepalive cadence on a terminal WebSocket.
 *
 * A browser cannot observe WebSocket pings, so the daemon's ping/terminate loop
 * is invisible to it: a half-open socket stays `readyState === OPEN`, `send()`
 * keeps succeeding into the void, and the terminal silently stops accepting
 * input until the page is reloaded. An application-level frame is the only
 * signal a browser can actually see.
 *
 * Shared so the client's staleness threshold cannot drift from the cadence.
 */
export const TERMINAL_KEEPALIVE_INTERVAL_MS = 15_000;
/** Silence past three keepalives is a dead link, mirroring HOST_OFFLINE_MS. */
export const TERMINAL_LINK_STALL_MS = TERMINAL_KEEPALIVE_INTERVAL_MS * 3;
export const HOST_WARN_MS = 15_000;
export const HOST_OFFLINE_MS = 30_000;

export type MachineStatus = "live" | "flaky" | "offline" | "new";

export function deriveMachineStatus(host: HostRecord, referenceTime = Date.now()): MachineStatus {
  const pairingState = host.pairing?.state;
  if (pairingState === "unpaired" || pairingState === "pairing") return "new";
  if (host.status === "offline" || pairingState === "error") return "offline";
  if (host.reachableVia === "local") return "live";

  const lastSeen = host.pairing?.lastSeen ?? host.lastSeen;
  const ageMs = referenceTime - Date.parse(lastSeen);
  if (!Number.isFinite(ageMs)) return "offline";
  if (ageMs >= HOST_OFFLINE_MS) return "offline";
  if (ageMs >= HOST_WARN_MS) return "flaky";
  return "live";
}

/** One per-host failure observed while fanning a request out across the fleet. */
export type FleetFailure = { hostId: string; address: string; message: string };

/** Envelope carried by fleet-scope read responses that may reflect fewer than all paired hosts. */
export type FleetReadMeta = { partial: boolean; failures: FleetFailure[] };

/** Version 2 commits canonical facts and activity together. Missing capability requires an update. */
export function runtimeEventsCompatibility(
  host: HostRecord,
): HostRecord["runtimeEventsCompatibility"] {
  return host.capabilities?.some(
    (capability) =>
      capability.id === "coding.runtime-events.v2" &&
      capability.available &&
      capability.values?.includes("2"),
  )
    ? undefined
    : {
        state: "update_required",
        message: "Update this host's daemon to use canonical runtime events v2.",
      };
}
