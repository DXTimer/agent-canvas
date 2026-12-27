import type {
  HostRecord,
  SessionRecord,
  SetSessionDispositionRequest,
  SetSessionDispositionResponse,
  SseDelta,
} from "@agent-canvas/shared";
import { httpError } from "../http";

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

const terminalStatuses = new Set(["finished", "failed", "stopped", "archived"]);

export function createSessionDispositionActions({
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  assertLocalWritable,
  assertHostWritable,
  updateDisposition,
  resolveSessionAttention,
  emitDelta,
}: {
  getSession: (sessionId: string) => SessionRecord | undefined;
  remoteHostForSession: (sessionId: string) => Promise<HostRecord | null>;
  fetchSignedJson: FetchSignedJson;
  assertLocalWritable: (action: string) => void;
  assertHostWritable: (host: HostRecord, action: string) => void;
  updateDisposition: (
    sessionId: string,
    disposition: SetSessionDispositionRequest["disposition"],
  ) => void;
  resolveSessionAttention: (sessionId: string) => void;
  emitDelta: (delta: SseDelta) => void;
}) {
  const setLocalSessionDisposition = (
    sessionId: string,
    request: SetSessionDispositionRequest,
  ): SetSessionDispositionResponse => {
    assertLocalWritable("Session disposition update");
    if (request.disposition !== "done" && request.disposition !== "discarded") {
      throw httpError(400, "Session disposition must be done or discarded.");
    }
    const session = getSession(sessionId);
    if (!session) throw httpError(404, `Unknown session: ${sessionId}`);
    if (!terminalStatuses.has(session.status)) {
      throw httpError(409, "Stop or finish the session before setting its disposition.");
    }
    updateDisposition(sessionId, request.disposition);
    resolveSessionAttention(sessionId);
    const updated = getSession(sessionId) ?? {
      ...session,
      disposition: request.disposition,
    };
    emitDelta({ kind: "session_status", session: updated });
    return { session: updated };
  };

  const setSessionDisposition = async (
    sessionId: string,
    request: SetSessionDispositionRequest,
  ): Promise<SetSessionDispositionResponse> => {
    if (getSession(sessionId)) return setLocalSessionDisposition(sessionId, request);
    const remote = await remoteHostForSession(sessionId);
    if (!remote) throw httpError(404, `Unknown session: ${sessionId}`);
    assertHostWritable(remote, "Session disposition update");
    return fetchSignedJson<SetSessionDispositionResponse>(
      remote,
      `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}/disposition`,
      30_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
  };

  return { setLocalSessionDisposition, setSessionDisposition };
}
