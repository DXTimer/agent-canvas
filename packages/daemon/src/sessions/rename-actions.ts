import type {
  HostRecord,
  RenameSessionRequest,
  RenameSessionResponse,
  SessionRecord,
  SseDelta,
} from "@agent-canvas/shared";
import { SESSION_TITLE_MAX_LENGTH } from "@agent-canvas/shared";
import { httpError } from "../http";

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

export function createSessionRenameActions({
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  assertLocalWritable,
  assertHostWritable,
  updateSessionTitle,
  renameRuntimeSession,
  emitDelta,
}: {
  getSession: (sessionId: string) => SessionRecord | undefined;
  remoteHostForSession: (sessionId: string) => Promise<HostRecord | null>;
  fetchSignedJson: FetchSignedJson;
  assertLocalWritable: (action: string) => void;
  assertHostWritable: (host: HostRecord, action: string) => void;
  updateSessionTitle: (sessionId: string, title: string) => void;
  renameRuntimeSession: (session: SessionRecord, title: string) => Promise<void>;
  emitDelta: (delta: SseDelta) => void;
}) {
  const renameLocalSession = async (
    sessionId: string,
    request: RenameSessionRequest,
  ): Promise<RenameSessionResponse> => {
    assertLocalWritable("Session rename");
    const title =
      typeof request.title === "string" ? request.title.replace(/\s+/gu, " ").trim() : "";
    if (!title) throw httpError(400, "Session title is required.");
    if (title.length > SESSION_TITLE_MAX_LENGTH) {
      throw httpError(
        400,
        `Session title must be ${SESSION_TITLE_MAX_LENGTH} characters or fewer.`,
      );
    }

    const session = getSession(sessionId);
    if (!session) throw httpError(404, `Unknown session: ${sessionId}`);
    if (session.title !== title) {
      updateSessionTitle(sessionId, title);
      // The Agent Canvas record is canonical. Native provider naming is a
      // best-effort synchronization so an unavailable/older adapter cannot
      // undo a successful local rename.
      await renameRuntimeSession(session, title).catch(() => undefined);
    }
    const updated = getSession(sessionId) ?? { ...session, title };
    emitDelta({ kind: "session_status", session: updated });
    return { session: updated };
  };

  const renameSession = async (
    sessionId: string,
    request: RenameSessionRequest,
  ): Promise<RenameSessionResponse> => {
    if (getSession(sessionId)) return renameLocalSession(sessionId, request);

    const remote = await remoteHostForSession(sessionId);
    if (!remote) throw httpError(404, `Unknown session: ${sessionId}`);
    assertHostWritable(remote, "Session rename");
    try {
      return await fetchSignedJson<RenameSessionResponse>(
        remote,
        `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}`,
        30_000,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
        },
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (/^404\b/u.test(detail)) {
        throw httpError(
          409,
          `Session rename is not supported by ${remote.name || remote.id} yet. Update Agent Canvas on that host and try again.`,
        );
      }
      throw error;
    }
  };

  return { renameLocalSession, renameSession };
}
