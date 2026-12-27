import { resolve } from "node:path";
import type { HostRecord, HostTrustSettings, RuntimeAdapter } from "@agent-canvas/shared";
import { allowedRoots } from "../config";
import { httpError } from "../http";
import { now } from "../system/ids";

export type TrustRecord = HostTrustSettings & {
  hostId: string;
  updatedAt: string;
};

export function defaultTrustSettings(publicKey: string, timestamp = now()): HostTrustSettings {
  return {
    publicKey,
    pairedAt: timestamp,
    approvedRoots: allowedRoots,
    allowedRuntimeAdapters: ["claude-code", "codex-cli"],
    terminalPermission: true,
    readOnly: false,
    allowedSourceSensitivities: ["public", "internal"],
  };
}

export function normalizeTrustSettings(
  publicKey: string,
  overrides?: Partial<HostTrustSettings>,
  timestamp = now(),
): HostTrustSettings {
  const defaults = defaultTrustSettings(publicKey, timestamp);
  return {
    publicKey,
    pairedAt: overrides?.pairedAt ?? defaults.pairedAt,
    approvedRoots:
      overrides?.approvedRoots !== undefined ? overrides.approvedRoots : defaults.approvedRoots,
    allowedRuntimeAdapters:
      overrides?.allowedRuntimeAdapters !== undefined
        ? overrides.allowedRuntimeAdapters
        : defaults.allowedRuntimeAdapters,
    terminalPermission: overrides?.terminalPermission ?? defaults.terminalPermission,
    readOnly: overrides?.readOnly ?? defaults.readOnly,
    allowedSourceSensitivities:
      overrides?.allowedSourceSensitivities !== undefined
        ? normalizedSensitivities(overrides.allowedSourceSensitivities)
        : defaults.allowedSourceSensitivities,
  };
}

export function trustFromRow(row: Record<string, unknown>): TrustRecord {
  return {
    hostId: String(row.host_id),
    publicKey: String(row.public_key_pem),
    pairedAt: String(row.paired_at),
    approvedRoots: JSON.parse(String(row.approved_roots_json || "[]")) as string[],
    allowedRuntimeAdapters: JSON.parse(
      String(row.allowed_runtime_adapters_json || "[]"),
    ) as RuntimeAdapter[],
    terminalPermission: Boolean(row.terminal_permission),
    readOnly: Boolean(row.read_only),
    allowedSourceSensitivities: normalizedSensitivities(
      JSON.parse(String(row.allowed_source_sensitivities_json || '["public","internal"]')),
    ),
    updatedAt: String(row.updated_at),
  };
}

export function trustPairing(
  address: string,
  trust: HostTrustSettings,
): NonNullable<HostRecord["pairing"]> {
  return {
    state: "paired",
    lastSeen: now(),
    address,
    publicKey: trust.publicKey,
    pairedAt: trust.pairedAt,
    approvedRoots: trust.approvedRoots,
    allowedRuntimeAdapters: trust.allowedRuntimeAdapters,
    terminalPermission: trust.terminalPermission,
    readOnly: trust.readOnly,
    allowedSourceSensitivities: trust.allowedSourceSensitivities,
  };
}

export function mergeStoredPairingTrust(
  host: HostRecord,
  trusted: TrustRecord,
): HostRecord["pairing"] {
  return {
    state: host.pairing?.state ?? "paired",
    lastSeen: host.pairing?.lastSeen ?? host.lastSeen,
    address: host.pairing?.address ?? host.address,
    publicKey: trusted.publicKey,
    pairedAt: trusted.pairedAt,
    approvedRoots: trusted.approvedRoots,
    allowedRuntimeAdapters: trusted.allowedRuntimeAdapters,
    terminalPermission: trusted.terminalPermission,
    readOnly: trusted.readOnly,
    allowedSourceSensitivities: trusted.allowedSourceSensitivities,
  };
}

export function policyForHost(host: HostRecord, localHostId: string) {
  return {
    approvedRoots:
      host.pairing?.approvedRoots !== undefined
        ? host.pairing.approvedRoots
        : host.id === localHostId
          ? allowedRoots
          : [],
    allowedRuntimeAdapters:
      host.pairing?.allowedRuntimeAdapters !== undefined
        ? host.pairing.allowedRuntimeAdapters
        : (["claude-code", "codex-cli"] satisfies RuntimeAdapter[]),
    terminalPermission: host.pairing?.terminalPermission ?? true,
    readOnly: host.pairing?.readOnly ?? false,
    allowedSourceSensitivities: host.pairing?.allowedSourceSensitivities ?? ["public", "internal"],
  };
}

function normalizedSensitivities(value: unknown): HostTrustSettings["allowedSourceSensitivities"] {
  const allowed = new Set(["public", "internal", "confidential", "restricted"]);
  if (!Array.isArray(value)) return ["public", "internal"];
  return [
    ...new Set(
      value.filter(
        (item): item is HostTrustSettings["allowedSourceSensitivities"][number] =>
          typeof item === "string" && allowed.has(item),
      ),
    ),
  ];
}

export function assertHostWritable(host: HostRecord, action: string, localHostId: string) {
  if (policyForHost(host, localHostId).readOnly) {
    throw httpError(403, `${action} is blocked by read-only mode.`);
  }
}

export function assertRuntimeAllowed(
  host: HostRecord,
  adapter: RuntimeAdapter,
  localHostId: string,
) {
  if (!policyForHost(host, localHostId).allowedRuntimeAdapters.includes(adapter)) {
    throw httpError(403, `Runtime adapter is not allowed on ${host.name}: ${adapter}`);
  }
}

export function assertTerminalAllowed(host: HostRecord, action: string, localHostId: string) {
  if (!policyForHost(host, localHostId).terminalPermission) {
    throw httpError(403, `${action} is blocked because terminal input is disabled.`);
  }
}

function isPathUnderRoot(path: string, root: string) {
  const absolutePath = resolve(path);
  const absoluteRoot = resolve(root);
  return absolutePath === absoluteRoot || absolutePath.startsWith(`${absoluteRoot}/`);
}

export function assertPathApprovedForHost(
  host: HostRecord,
  path: string,
  action: string,
  localHostId: string,
) {
  const roots = policyForHost(host, localHostId).approvedRoots;
  if (!roots.length) {
    throw httpError(403, `${action} is blocked because ${host.name} has no approved roots.`);
  }
  if (!roots.some((root) => isPathUnderRoot(path, root))) {
    throw httpError(
      403,
      `${action} is outside the approved roots for ${host.name}: ${resolve(path)}`,
    );
  }
}
