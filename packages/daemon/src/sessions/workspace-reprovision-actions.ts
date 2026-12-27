import type {
  FilesystemContextRecord,
  HostRecord,
  ReprovisionSessionWorkspaceResponse,
  SessionRecord,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import type { ReprovisionedWorktree } from "./worktree-context";

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

/**
 * Rebuild the workspace of a session whose worktree was deleted underneath it.
 *
 * The context row outlives the directory it names, so the session keeps its
 * identity and its history; only the working tree is missing. Recreating it at
 * the recorded path — see `reprovisionSessionWorktree` — restores the session to
 * something `resume` accepts, rather than forcing a fork that starts the
 * conversation over.
 */
export function createWorkspaceReprovisionActions({
  getSession,
  listContexts,
  persistContext,
  remoteHostForSession,
  fetchSignedJson,
  assertHostWritable,
  reprovisionWorktree,
}: {
  getSession: (sessionId: string) => SessionRecord | undefined;
  listContexts: () => FilesystemContextRecord[];
  persistContext: (context: FilesystemContextRecord) => void;
  remoteHostForSession: (sessionId: string) => Promise<HostRecord | null>;
  fetchSignedJson: FetchSignedJson;
  assertHostWritable: (host: HostRecord, action: string) => void;
  reprovisionWorktree: (input: {
    context: FilesystemContextRecord;
    baseRepoRoot: string;
  }) => Promise<ReprovisionedWorktree>;
}) {
  const reprovisionLocalSessionWorkspace = async (
    sessionId: string,
  ): Promise<ReprovisionSessionWorkspaceResponse> => {
    const session = getSession(sessionId);
    if (!session) throw httpError(404, `Unknown session: ${sessionId}`);

    const contexts = listContexts();
    const context = contexts.find((candidate) => candidate.id === session.contextId);
    if (!context) {
      throw httpError(400, `Session context is not available: ${session.contextId}`);
    }
    if (context.type !== "repo_worktree") {
      throw httpError(
        409,
        "Only a managed worktree workspace can be rebuilt. This session runs in a checkout that Agent Canvas did not create.",
      );
    }

    // The worktree's own repo root is the directory that vanished, so the
    // rebuild has to run from the repository it was cut from.
    const baseContext = context.createdFromContextId
      ? contexts.find((candidate) => candidate.id === context.createdFromContextId)
      : undefined;
    const baseRepoRoot = baseContext?.repo?.root;
    if (!baseRepoRoot) {
      throw httpError(
        409,
        "The repository this workspace was created from is no longer registered, so there is nothing to rebuild it against.",
      );
    }

    const workspace = await reprovisionWorktree({ context, baseRepoRoot });
    persistContext({ ...context, lastUsedAt: new Date().toISOString() });
    return { session: getSession(sessionId) ?? session, workspace };
  };

  const reprovisionSessionWorkspace = async (
    sessionId: string,
  ): Promise<ReprovisionSessionWorkspaceResponse> => {
    if (getSession(sessionId)) return reprovisionLocalSessionWorkspace(sessionId);

    const remote = await remoteHostForSession(sessionId);
    if (!remote) throw httpError(404, `Unknown session: ${sessionId}`);
    assertHostWritable(remote, "Workspace re-provisioning");
    return fetchSignedJson<ReprovisionSessionWorkspaceResponse>(
      remote,
      `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}/workspace/reprovision`,
      120_000,
      { method: "POST" },
    );
  };

  return { reprovisionLocalSessionWorkspace, reprovisionSessionWorkspace };
}
