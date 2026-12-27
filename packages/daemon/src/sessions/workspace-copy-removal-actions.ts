import {
  sessionPlacement,
  type HostRecord,
  type SessionRecord,
  type WorkspaceCopyRemovalReceipt,
} from "@agent-canvas/shared";
import { httpError } from "../http";

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

export function createSessionWorkspaceCopyRemovalActions({
  localHostId,
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  markLocalCopyRemoved,
}: {
  localHostId: string;
  getSession: (sessionId: string) => SessionRecord | undefined;
  remoteHostForSession: (sessionId: string) => Promise<HostRecord | null>;
  fetchSignedJson: FetchSignedJson;
  markLocalCopyRemoved: (sessionId: string, contextId: string, removedAt: string) => void;
}) {
  const project = async (
    sessionId: string,
    contextId: string,
    removedAt: string,
  ): Promise<WorkspaceCopyRemovalReceipt> => {
    if (!removedAt || Number.isNaN(Date.parse(removedAt))) {
      throw httpError(400, "Workspace-copy removal receipt has an invalid timestamp.");
    }
    const projectRemotely = async (expectedOwnerHostId?: string) => {
      const remote = await remoteHostForSession(sessionId);
      if (!remote) throw httpError(404, `Unknown authoritative session owner: ${sessionId}`);
      if (expectedOwnerHostId && remote.id !== expectedOwnerHostId) {
        throw httpError(409, "Session workspace-copy projection resolved a conflicting owner.");
      }
      return fetchSignedJson<WorkspaceCopyRemovalReceipt>(
        remote,
        `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}/workspace-copies/${encodeURIComponent(contextId)}/removed`,
        30_000,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ removedAt }),
        },
      );
    };
    const local = getSession(sessionId);
    if (local) {
      const placement = sessionPlacement(local);
      if (placement.ownerHostId !== localHostId) {
        return projectRemotely(placement.ownerHostId);
      }
      const copy = local.contextSnapshot?.workspaceCopies?.find(
        (candidate) => candidate.contextId === contextId,
      );
      if (!copy || copy.ownerSessionId !== sessionId || copy.managedBy !== "agent-canvas") {
        throw httpError(409, "Workspace-copy removal receipt does not match session ownership.");
      }
      markLocalCopyRemoved(sessionId, contextId, removedAt);
      return { sessionId, contextId, ownerHostId: localHostId, removedAt };
    }

    return projectRemotely();
  };

  return { project };
}
