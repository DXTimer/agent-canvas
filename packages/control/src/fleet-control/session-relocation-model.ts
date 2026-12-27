import {
  sessionHasAuthoritativePlacement,
  sessionPlacement,
  type HostRecord,
  type SessionRecord,
  type SessionRelocationOperation,
} from "@agent-canvas/shared";

const ACTIVE_PHASES = new Set<SessionRelocationOperation["phase"]>([
  "preflight",
  "quiescing",
  "snapshotting",
  "transferring",
  "importing",
  "validating",
  "committing",
  "rolling_back",
]);

const PHASE_INDEX: Record<SessionRelocationOperation["phase"], number> = {
  preflight: 0,
  quiescing: 1,
  snapshotting: 2,
  transferring: 3,
  importing: 4,
  validating: 5,
  committing: 6,
  rolling_back: 6,
  completed: 7,
  failed: 7,
};

export type RelocationHostOption = {
  value: string;
  label: string;
  disabled: boolean;
  detail: string;
};

export type SessionRelocationViewModel = {
  operation?: SessionRelocationOperation;
  hostOptions: RelocationHostOption[];
  authoritativeHost: string;
  sourceHost: string;
  targetHost: string;
  routeLabel: string;
  canStart: boolean;
  unavailableReason: string;
  active: boolean;
  retryable: boolean;
  progress: number;
  phaseLabel: string;
  continuityLabel: string;
  rollbackLabel: string;
  failureDetail: string;
};

export function latestSessionRelocationOperation(
  operations: readonly SessionRelocationOperation[],
  sessionId: string,
): SessionRelocationOperation | undefined {
  return operations
    .filter((operation) => operation.sessionId === sessionId)
    .sort(
      (left, right) =>
        Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || right.id.localeCompare(left.id),
    )[0];
}

export function isSessionRelocationActive(operation?: SessionRelocationOperation) {
  return Boolean(operation && ACTIVE_PHASES.has(operation.phase));
}

function hostLabel(host: HostRecord | undefined, id: string) {
  return host ? `${host.name} (${host.address})` : id;
}

export function buildSessionRelocationViewModel({
  session,
  hosts,
  operations,
}: {
  session?: SessionRecord;
  hosts: HostRecord[];
  operations: SessionRelocationOperation[];
}): SessionRelocationViewModel {
  const placement = session ? sessionPlacement(session) : undefined;
  const operation = session ? latestSessionRelocationOperation(operations, session.id) : undefined;
  const authoritativeHost = hosts.find((host) => host.id === placement?.ownerHostId);
  const sourceHostId = operation?.sourceHostId ?? placement?.ownerHostId ?? "";
  const targetHostId = operation?.targetHostId ?? "";
  const sourceHost = sourceHostId
    ? hostLabel(
        hosts.find((host) => host.id === sourceHostId),
        sourceHostId,
      )
    : "Unknown";
  const targetHost = targetHostId
    ? hostLabel(
        hosts.find((host) => host.id === targetHostId),
        targetHostId,
      )
    : "";
  const active = isSessionRelocationActive(operation);
  const sourceIsAuthoritative = Boolean(session && sessionHasAuthoritativePlacement(session));
  const hostOptions = hosts
    .filter((host) => host.id !== placement?.ownerHostId)
    .map((host) => {
      const unavailable =
        host.status !== "online"
          ? "Host is offline."
          : host.pairing?.state !== "paired"
            ? "Host is not paired."
            : host.pairing.readOnly
              ? "Host is read-only."
              : "";
      return {
        value: host.id,
        label: hostLabel(host, host.id),
        disabled: Boolean(unavailable),
        detail: unavailable || "Ready for relocation preflight.",
      };
    });
  const unavailableReason = !session
    ? "Choose a session to relocate."
    : !sourceIsAuthoritative
      ? "The session has no authoritative owner; refresh the fleet before relocating it."
      : active
        ? "A relocation is already in progress for this session."
        : hostOptions.some((option) => !option.disabled)
          ? ""
          : "No eligible target hosts are available.";
  const continuityLabel =
    operation?.continuityMode === "exact"
      ? "Exact provider continuity"
      : operation?.continuityMode === "replay"
        ? "Replay continuity"
        : operation
          ? "Capability check pending · replay fallback enabled"
          : "Exact when compatible · replay fallback enabled";
  const rollbackLabel = operation?.rolledBackAt
    ? "Rollback completed; source ownership retained"
    : operation?.rollbackError
      ? `Rollback incomplete: ${operation.rollbackError}`
      : operation?.phase === "rolling_back"
        ? "Rolling back target state"
        : "No rollback in progress";
  return {
    operation,
    hostOptions,
    authoritativeHost: placement ? hostLabel(authoritativeHost, placement.ownerHostId) : "Unknown",
    sourceHost,
    targetHost,
    routeLabel: targetHost ? `${sourceHost} → ${targetHost}` : sourceHost,
    canStart: !unavailableReason,
    unavailableReason,
    active,
    retryable: Boolean(
      operation && (operation.phase === "failed" || operation.phase === "committing"),
    ),
    progress: operation ? PHASE_INDEX[operation.phase] : 0,
    phaseLabel: operation?.phase.replaceAll("_", " ") ?? "Not started",
    continuityLabel,
    rollbackLabel,
    failureDetail: operation?.error ?? operation?.rollbackError ?? "",
  };
}
