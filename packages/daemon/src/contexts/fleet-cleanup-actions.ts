import type {
  FilesystemContextRecord,
  HostRecord,
  WorkspaceCleanupResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import type { WorkspaceCleanupRuntimeOptions } from "./cleanup-actions";

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

export function createFleetContextCleanupActions({
  localHostId,
  listLocalContexts,
  fleetContexts,
  listHosts,
  cleanupLocalContext,
  fetchSignedJson,
}: {
  localHostId: string;
  listLocalContexts: () => FilesystemContextRecord[];
  fleetContexts: () => Promise<{ records: FilesystemContextRecord[] }>;
  listHosts: () => HostRecord[];
  cleanupLocalContext: (
    contextId: string,
    options?: WorkspaceCleanupRuntimeOptions,
  ) => Promise<WorkspaceCleanupResponse>;
  fetchSignedJson: FetchSignedJson;
}) {
  const cleanupContext = async (
    contextId: string,
    runtimeOptions: WorkspaceCleanupRuntimeOptions = {},
  ): Promise<WorkspaceCleanupResponse> => {
    if (listLocalContexts().some((context) => context.id === contextId)) {
      return cleanupLocalContext(contextId, runtimeOptions);
    }

    runtimeOptions.onProgress?.({
      phase: "inspecting",
      message: "Locating the workspace host…",
    });
    const context = runtimeOptions.targetHostId
      ? undefined
      : (await fleetContexts()).records.find((candidate) => candidate.id === contextId);
    if (!context && !runtimeOptions.targetHostId) {
      throw httpError(404, `Unknown context: ${contextId}`);
    }
    const targetHostId = runtimeOptions.targetHostId ?? context!.hostId;
    const remoteHost = listHosts().find(
      (host) => host.id === targetHostId && host.id !== localHostId,
    );
    if (!remoteHost) throw httpError(404, `Unknown context host: ${targetHostId}`);

    runtimeOptions.onProgress?.({
      phase: "removing",
      message: "Removing the workspace on the remote host…",
    });
    const result = await fetchSignedJson<WorkspaceCleanupResponse>(
      remoteHost,
      `${remoteHost.address}/api/contexts/${encodeURIComponent(contextId)}/cleanup`,
      30_000,
      {
        method: "POST",
        signal: runtimeOptions.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ownerSessionId: runtimeOptions.ownerSessionId,
          cleanupIntent: runtimeOptions.cleanupIntent,
          discardChanges: runtimeOptions.discardChanges,
        }),
      },
    );
    runtimeOptions.onProgress?.({
      phase: "finalizing",
      message: "Finalizing remote workspace cleanup…",
    });
    return result;
  };

  return { cleanupContext };
}
