import type {
  FilesystemContextRecord,
  HostRecord,
  ResumeSessionResponse,
  SessionRecord,
} from "@agent-canvas/shared";
import { httpError } from "../http";

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

export function createSessionResumeActions({
  getSession,
  listContexts,
  workspaceExists,
  remoteHostForSession,
  fetchSignedJson,
  assertLocalWritable,
  assertHostWritable,
  resolveSessionAttention,
  resumeRuntime,
}: {
  getSession: (sessionId: string) => SessionRecord | undefined;
  listContexts: () => FilesystemContextRecord[];
  workspaceExists: (path: string) => boolean;
  remoteHostForSession: (sessionId: string) => Promise<HostRecord | null>;
  fetchSignedJson: FetchSignedJson;
  assertLocalWritable: (action: string) => void;
  assertHostWritable: (host: HostRecord, action: string) => void;
  resolveSessionAttention: (sessionId: string) => void;
  resumeRuntime: (session: SessionRecord, context: FilesystemContextRecord) => void | Promise<void>;
}) {
  const resumeLocalSession = async (sessionId: string): Promise<ResumeSessionResponse> => {
    assertLocalWritable("Session resume");
    const session = getSession(sessionId);
    if (!session) throw httpError(404, `Unknown session: ${sessionId}`);
    if (session.runtimeAttachment?.state !== "detached" || !session.runtimeAttachment.recoverable) {
      throw httpError(409, "Only a recoverable detached session can be resumed in place.");
    }

    const context = listContexts().find((candidate) => candidate.id === session.contextId);
    if (!context) {
      throw httpError(400, `Session context is not available: ${session.contextId}`);
    }
    // The context row outlives the directory it names — a worktree removed by
    // hand leaves the record, and the session keeps offering Resume. Refusing
    // here turns that into an answer on the click instead of a launch that can
    // only fail later, deep inside a spawn, with the directory unmentioned.
    //
    // 410 rather than 409 because this refusal is recoverable and the caller has
    // to be able to tell: the workspace can be rebuilt at this path (see
    // `reprovisionSessionWorkspace`), where the other refusals here cannot be
    // acted on. Clients offer the rebuild on this status alone.
    if (!workspaceExists(context.path)) {
      throw httpError(410, `Session workspace no longer exists: ${context.path}`);
    }

    await resumeRuntime(session, context);
    resolveSessionAttention(sessionId);
    return { session: getSession(sessionId) ?? session };
  };

  const resumeSession = async (sessionId: string): Promise<ResumeSessionResponse> => {
    if (getSession(sessionId)) return resumeLocalSession(sessionId);

    const remote = await remoteHostForSession(sessionId);
    if (!remote) throw httpError(404, `Unknown session: ${sessionId}`);
    assertHostWritable(remote, "Session resume");
    return fetchSignedJson<ResumeSessionResponse>(
      remote,
      `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}/resume`,
      30_000,
      { method: "POST" },
    );
  };

  return { resumeLocalSession, resumeSession };
}
