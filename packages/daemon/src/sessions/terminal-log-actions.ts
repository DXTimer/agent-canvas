import type { HostRecord, SessionRecord } from "@agent-canvas/shared";
import { httpError } from "../http";

export function createSessionTerminalLogActions({
  getSession,
  remoteHostForSession,
  fetchRemoteText,
  readRuntimeTerminalLog,
}: {
  getSession: (sessionId: string) => SessionRecord | undefined;
  remoteHostForSession: (sessionId: string) => Promise<HostRecord | null>;
  fetchRemoteText: (host: HostRecord, url: string) => Promise<string>;
  readRuntimeTerminalLog: (session: SessionRecord) => string;
}) {
  const readLocalTerminalLog = (sessionId: string) => {
    const session = getSession(sessionId);
    if (!session) {
      throw httpError(404, `Unknown session: ${sessionId}`);
    }
    return readRuntimeTerminalLog(session);
  };

  const readTerminalLog = async (sessionId: string) => {
    if (getSession(sessionId)) return readLocalTerminalLog(sessionId);

    const remote = await remoteHostForSession(sessionId);
    if (!remote) throw httpError(404, `Unknown session: ${sessionId}`);
    return fetchRemoteText(
      remote,
      `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}/terminal-log`,
    );
  };

  return { readLocalTerminalLog, readTerminalLog };
}
