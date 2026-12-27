import type { FilesystemContextRecord, FleetReadMeta, HostRecord } from "@agent-canvas/shared";
import type { FetchSignedJson } from "../hosts/fleet-fan-out";
import { inferFilesystemContext } from "./git-context";
import { fleetContextRecords } from "./fleet-records";
import {
  listContexts as listContextsFromStore,
  persistContext as persistContextToStore,
  type ContextStoreDatabase,
} from "./store";

export function createContextActions({
  db,
  hostId,
  allowedRoots,
  assertLocalPathApproved,
  pairedRemoteHosts,
  markHostFetchFailed,
  fetchSignedJson,
}: {
  db: ContextStoreDatabase;
  hostId: string;
  /** Read per call: the local host's approved roots change without a restart. */
  allowedRoots: () => string[];
  assertLocalPathApproved: (path: string, action: string) => void;
  pairedRemoteHosts: () => HostRecord[];
  markHostFetchFailed: (host: HostRecord) => void;
  fetchSignedJson: FetchSignedJson;
}) {
  const inferContext = (path: string): FilesystemContextRecord =>
    inferFilesystemContext(path, { hostId, assertPathApproved: assertLocalPathApproved });

  const persistContext = (context: FilesystemContextRecord) => persistContextToStore(db, context);

  const listContexts = (): FilesystemContextRecord[] => listContextsFromStore(db);

  const refreshContexts = () => {
    const contexts = allowedRoots().map(inferContext);
    for (const context of contexts) persistContext(context);
    return listContexts();
  };

  /**
   * `?scope=local` stays a bare array — that shape is what paired daemons of
   * possibly different versions exchange. The FLEET-scope response (this
   * function) now returns the full fan-out envelope (`records` + partial +
   * failures) so `GET /api/contexts` FLEET scope can report partial fleet
   * reads like its siblings.
   */
  const fleetContexts = async (): Promise<{ records: FilesystemContextRecord[] } & FleetReadMeta> =>
    fleetContextRecords({
      localContexts: refreshContexts(),
      remoteHosts: pairedRemoteHosts(),
      fetchRemoteContexts: (host) =>
        fetchSignedJson<FilesystemContextRecord[]>(
          host,
          `${host.address}/api/contexts?scope=local`,
        ),
      markHostFetchFailed,
    });

  return { inferContext, persistContext, refreshContexts, listContexts, fleetContexts };
}
