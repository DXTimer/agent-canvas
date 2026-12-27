import type {
  HostRecord,
  NormalizedEventRecord,
  SessionRecord,
  SessionStatus,
  StopSessionResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

const terminalStatuses = new Set<SessionStatus>(["finished", "failed", "stopped", "archived"]);

export function createSessionStopActions({
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  cleanupRuntimeAdapter,
  closeTerminalClients,
  updateSessionStatus,
  recordEvent,
  settleStoppedConversation,
  beforeStop,
  confirmStopped,
}: {
  getSession: (sessionId: string) => SessionRecord | undefined;
  remoteHostForSession: (sessionId: string) => Promise<HostRecord | null>;
  fetchSignedJson: FetchSignedJson;
  cleanupRuntimeAdapter: (session: SessionRecord) => void | Promise<void>;
  closeTerminalClients: (sessionId: string, code?: number, reason?: string) => void;
  updateSessionStatus: (sessionId: string, status: SessionStatus) => void;
  recordEvent: (
    sessionId: string,
    type: "session_stopped",
    summary: string,
    options?: { level?: "info"; body?: string },
  ) => Promise<NormalizedEventRecord | undefined>;
  beforeStop?: (session: SessionRecord) => Promise<void>;
  confirmStopped?: (session: SessionRecord) => Promise<void>;
  settleStoppedConversation?: (session: SessionRecord) => Promise<void>;
}) {
  const stopLocalSession = async (sessionId: string): Promise<StopSessionResponse> => {
    const session = getSession(sessionId);
    if (!session) throw httpError(404, `Unknown session: ${sessionId}`);

    // An attached background worker can outlive its terminal. Confirm cleanup
    // before publishing a stopped lifecycle or cancelling its conversation.
    await beforeStop?.(session);
    await cleanupRuntimeAdapter(session);
    closeTerminalClients(sessionId, 1000, "Session stopped");

    if (terminalStatuses.has(session.status)) {
      // A previous stop may have committed its lifecycle row before the daemon
      // exited. Retrying it must also finish cancelling durable queued work.
      if (session.status === "stopped") await settleStoppedConversation?.(session);
      return { session };
    }

    if (confirmStopped) await confirmStopped(session);
    else updateSessionStatus(session.id, "stopped");
    const event = await recordEvent(session.id, "session_stopped", "Session stopped.");
    const stoppedSession = getSession(session.id) ?? { ...session, status: "stopped" };
    await settleStoppedConversation?.(stoppedSession);
    // No `skipIfRecorded` here, so the insert always lands.
    return { session: stoppedSession, event: event! };
  };

  const stopSession = async (sessionId: string): Promise<StopSessionResponse> => {
    if (getSession(sessionId)) return stopLocalSession(sessionId);

    const remote = await remoteHostForSession(sessionId);
    if (!remote) throw httpError(404, `Unknown session: ${sessionId}`);
    return fetchSignedJson<StopSessionResponse>(
      remote,
      `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}/stop`,
      30_000,
      { method: "POST" },
    );
  };

  return { stopLocalSession, stopSession };
}
