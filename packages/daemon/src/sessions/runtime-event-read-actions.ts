import { assertHostProtocol } from "./host-protocol";
import type { HostRecord, RuntimeEventsResponse, SessionRecord } from "@agent-canvas/shared";
import { httpError } from "../http";

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

/** Route RuntimeEvent replay reads to the daemon that owns the session. */
export function createRuntimeEventReadActions({
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  replayLocal,
}: {
  getSession: (sessionId: string) => SessionRecord | undefined;
  remoteHostForSession: (sessionId: string) => Promise<HostRecord | null>;
  fetchSignedJson: FetchSignedJson;
  replayLocal: (
    sessionId: string,
    afterSequence?: number,
  ) => RuntimeEventsResponse | Promise<RuntimeEventsResponse>;
}) {
  const replayRuntimeEvents = async (
    sessionId: string,
    afterSequence?: number,
  ): Promise<RuntimeEventsResponse> => {
    if (getSession(sessionId)) return replayLocal(sessionId, afterSequence);

    const remote = await remoteHostForSession(sessionId);
    if (!remote) throw httpError(404, `Unknown session: ${sessionId}`);
    assertHostProtocol(remote, "coding.runtime-events.v2");
    const query =
      afterSequence === undefined ? "" : `?afterSequence=${encodeURIComponent(afterSequence)}`;
    return fetchSignedJson<RuntimeEventsResponse>(
      remote,
      `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}/runtime-events${query}`,
      30_000,
    );
  };

  return { replayRuntimeEvents };
}
