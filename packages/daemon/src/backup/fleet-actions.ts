import type {
  AgentCanvasBackupBundle,
  AgentCanvasFleetBackupBundle,
  ExportBackupRequest,
  ExportBackupResponse,
  FleetBackupFailure,
  FleetBackupHostBundle,
  FleetBackupImportHostResult,
  FleetBackupImportResponse,
  HostRecord,
  ImportBackupRequest,
  ImportBackupResponse,
  ImportBackupResult,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { fanOutToFleet, type FetchSignedJson } from "../hosts/fleet-fan-out";
import type { LocalImportBackupRequest } from "./actions";

export const AGENT_CANVAS_FLEET_BACKUP_FORMAT = "agent-canvas-fleet-backup";
export const AGENT_CANVAS_FLEET_BACKUP_VERSION = 1;

type LocalBackupActions = {
  exportBackup: () => AgentCanvasBackupBundle;
  importBackup: (request: LocalImportBackupRequest) => ImportBackupResponse;
};

type HostOutcome<T> =
  | { value: T; failure?: never }
  | { value?: never; failure: FleetBackupFailure };

export function createFleetBackupActions({
  localHostId,
  localBackupActions,
  listHosts,
  pairedRemoteHosts,
  fetchSignedJson,
  assertHostWritable,
  now,
}: {
  localHostId: string;
  localBackupActions: LocalBackupActions;
  listHosts: () => HostRecord[];
  /** Writes/broadcasts keep the strict paired-only predicate: call with `{ includeErrored: false }`. */
  pairedRemoteHosts: (options?: { includeErrored?: boolean }) => HostRecord[];
  fetchSignedJson: FetchSignedJson;
  assertHostWritable: (host: HostRecord, action: string) => void;
  now: () => string;
}) {
  const exportBackup = async (request: ExportBackupRequest = {}): Promise<ExportBackupResponse> => {
    if ((request.scope ?? "local") === "local") return localBackupActions.exportBackup();

    const exportedAt = now();
    const hosts = listHosts();
    const localHost = hosts.find((host) => host.id === localHostId);
    const localBundle: FleetBackupHostBundle = {
      hostId: localHostId,
      hostName: localHost?.name ?? localHostId,
      bundle: localBackupActions.exportBackup(),
    };
    const remoteHosts = pairedRemoteHosts({ includeErrored: false });
    const { results } = await fanOutToFleet({ remoteHosts, fetch: exportRemoteHost });
    const outcomes = results.map((result) => result.value);
    const remoteBundles = outcomes.flatMap((outcome) => (outcome.value ? [outcome.value] : []));
    const failures = outcomes.flatMap((outcome) => (outcome.failure ? [outcome.failure] : []));

    return {
      format: AGENT_CANVAS_FLEET_BACKUP_FORMAT,
      version: AGENT_CANVAS_FLEET_BACKUP_VERSION,
      exportedAt,
      coordinatorHostId: localHostId,
      complete: failures.length === 0,
      hosts: [localBundle, ...remoteBundles],
      failures,
    };
  };

  const importBackup = async (request: ImportBackupRequest): Promise<ImportBackupResult> => {
    if (request.bundle.format === "agent-canvas-portable-backup") {
      return localBackupActions.importBackup({ bundle: request.bundle, mode: request.mode });
    }
    const bundle = validateFleetBundle(request.bundle);
    const importedAt = now();
    const knownHosts = listHosts();
    const outcomes = await Promise.all(
      bundle.hosts.map((entry) => importHostBundle(entry, knownHosts, request.mode)),
    );
    const hosts = outcomes.flatMap((outcome) => (outcome.value ? [outcome.value] : []));
    const routingFailures = outcomes.flatMap((outcome) =>
      outcome.failure ? [outcome.failure] : [],
    );
    const sourceFailures = bundle.failures.map((failure) => ({
      ...failure,
      error: `Source backup was incomplete: ${failure.error}`,
    }));
    const failures = [...sourceFailures, ...routingFailures];
    const complete =
      bundle.complete && failures.length === 0 && hosts.length === bundle.hosts.length;

    return {
      ok: complete,
      mode: "merge",
      scope: "fleet",
      importedAt,
      complete,
      hosts,
      failures,
    } satisfies FleetBackupImportResponse;
  };

  async function exportRemoteHost(host: HostRecord): Promise<HostOutcome<FleetBackupHostBundle>> {
    try {
      const body = JSON.stringify({ scope: "local" } satisfies ExportBackupRequest);
      const bundle = await fetchSignedJson<AgentCanvasBackupBundle>(
        host,
        backupUrl(host, "export"),
        60_000,
        { method: "POST", headers: { "content-type": "application/json" }, body },
      );
      if (bundle.format !== "agent-canvas-portable-backup" || bundle.source.hostId !== host.id) {
        throw new Error("Remote backup identity did not match the paired host.");
      }
      return { value: { hostId: host.id, hostName: host.name, bundle } };
    } catch (error) {
      return { failure: hostFailure(host, error) };
    }
  }

  async function importHostBundle(
    entry: FleetBackupHostBundle,
    knownHosts: HostRecord[],
    mode: ImportBackupRequest["mode"],
  ): Promise<HostOutcome<FleetBackupImportHostResult>> {
    if (entry.bundle.source.hostId !== entry.hostId) {
      return {
        failure: {
          hostId: entry.hostId,
          hostName: entry.hostName,
          error: "Backup entry identity does not match its source bundle.",
        },
      };
    }
    if (entry.hostId === localHostId) {
      try {
        return {
          value: {
            hostId: entry.hostId,
            hostName: entry.hostName,
            result: localBackupActions.importBackup({ bundle: entry.bundle, mode }),
          },
        };
      } catch (error) {
        return { failure: hostFailure({ id: entry.hostId, name: entry.hostName }, error) };
      }
    }

    const host = knownHosts.find(
      (candidate) => candidate.id === entry.hostId && candidate.pairing?.state === "paired",
    );
    if (!host) {
      return {
        failure: {
          hostId: entry.hostId,
          hostName: entry.hostName,
          error: "No matching paired host is configured on this coordinator.",
        },
      };
    }
    try {
      assertHostWritable(host, "Fleet backup import");
      const body = JSON.stringify({
        bundle: entry.bundle,
        mode,
      } satisfies LocalImportBackupRequest);
      const result = await fetchSignedJson<ImportBackupResponse>(
        host,
        backupUrl(host, "import"),
        60_000,
        { method: "POST", headers: { "content-type": "application/json" }, body },
      );
      if (!isLocalImportResponse(result))
        throw new Error("Remote host returned an invalid result.");
      return { value: { hostId: host.id, hostName: host.name, result } };
    } catch (error) {
      return { failure: hostFailure(host, error) };
    }
  }

  return { exportBackup, importBackup };
}

function backupUrl(host: HostRecord, action: "export" | "import") {
  return new URL(`/api/backups/${action}`, host.address).toString();
}

function validateFleetBundle(value: AgentCanvasFleetBackupBundle) {
  if (
    !value ||
    typeof value !== "object" ||
    value.format !== AGENT_CANVAS_FLEET_BACKUP_FORMAT ||
    value.version !== AGENT_CANVAS_FLEET_BACKUP_VERSION ||
    !Array.isArray(value.hosts) ||
    !Array.isArray(value.failures)
  ) {
    throw httpError(400, "Unsupported fleet backup bundle.");
  }
  const hostIds = value.hosts.map((entry) => entry.hostId);
  if (new Set(hostIds).size !== hostIds.length) {
    throw httpError(400, "Fleet backup contains duplicate host entries.");
  }
  return value;
}

function hostFailure(host: Pick<HostRecord, "id" | "name">, error: unknown): FleetBackupFailure {
  return {
    hostId: host.id,
    hostName: host.name,
    error: error instanceof Error ? error.message : String(error),
  };
}

function isLocalImportResponse(value: unknown): value is ImportBackupResponse {
  return Boolean(
    value &&
    typeof value === "object" &&
    "ok" in value &&
    (value as { ok: unknown }).ok === true &&
    "tables" in value,
  );
}
