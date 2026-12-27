import { randomUUID } from "node:crypto";
import type {
  HostRecord,
  NormalizedEventRecord,
  SessionRecord,
  TerminalInputRequest,
  TerminalInputResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import type { LiveTerminalBackend } from "../terminal/backends";
import { describeTerminalInput, encodeTerminalInput } from "../terminal/input";

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

export function createSessionTerminalInputActions({
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  liveTerminalSessions,
  localHostRecord,
  assertLocalWritable,
  assertHostWritable,
  assertTerminalAllowed,
  now,
  assertSessionInputAllowed = () => undefined,
}: {
  getSession: (sessionId: string) => SessionRecord | undefined;
  remoteHostForSession: (sessionId: string) => Promise<HostRecord | null>;
  fetchSignedJson: FetchSignedJson;
  liveTerminalSessions: ReadonlyMap<string, LiveTerminalBackend>;
  localHostRecord: () => HostRecord;
  assertLocalWritable: (action: string) => void;
  assertHostWritable: (host: HostRecord, action: string) => void;
  assertTerminalAllowed: (host: HostRecord, action: string) => void;
  now: () => string;
  assertSessionInputAllowed?: (sessionId: string) => void;
}) {
  const sendLocalTerminalInput = (
    sessionId: string,
    request: TerminalInputRequest,
  ): TerminalInputResponse => {
    assertLocalWritable("Terminal input");
    assertTerminalAllowed(localHostRecord(), "Terminal input");
    const session = getSession(sessionId);
    if (!session) {
      throw httpError(404, `Unknown session: ${sessionId}`);
    }
    assertSessionInputAllowed(sessionId);

    const liveTerminal = liveTerminalSessions.get(sessionId);
    if (!liveTerminal) {
      throw httpError(409, "This session is not attached to a live terminal backend.");
    }

    const bytes = encodeTerminalInput(request);
    if (!bytes) {
      throw httpError(400, "Terminal input requires a key or non-empty input.");
    }

    liveTerminal.write(bytes);

    const label = request.label?.trim() || describeTerminalInput(request);
    const event: NormalizedEventRecord = {
      id: randomUUID(),
      sessionId,
      type: "progress",
      level: "debug",
      summary: "Terminal input sent to live Claude Code terminal.",
      body: label,
      timestamp: now(),
    };
    return { session: getSession(sessionId)!, event };
  };

  const sendTerminalInput = async (
    sessionId: string,
    request: TerminalInputRequest,
  ): Promise<TerminalInputResponse> => {
    if (getSession(sessionId)) return sendLocalTerminalInput(sessionId, request);

    const remote = await remoteHostForSession(sessionId);
    if (!remote) throw httpError(404, `Unknown session: ${sessionId}`);
    assertHostWritable(remote, "Terminal input");
    assertTerminalAllowed(remote, "Terminal input");
    return fetchSignedJson<TerminalInputResponse>(
      remote,
      `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}/terminal-input`,
      30_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
  };

  return { sendLocalTerminalInput, sendTerminalInput };
}
