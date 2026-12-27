import type {
  FollowUpRequest,
  FollowUpResponse,
  HostRecord,
  NormalizedEventRecord,
  SessionRecord,
} from "@agent-canvas/shared";
import { httpError } from "../http";

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

export function createSessionFollowUpActions({
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  assertLocalWritable,
  assertHostWritable,
  recordEvent,
  followUpRuntime,
  structuredFollowUp,
  assertSessionInputAllowed = () => undefined,
}: {
  getSession: (sessionId: string) => SessionRecord | undefined;
  remoteHostForSession: (sessionId: string) => Promise<HostRecord | null>;
  fetchSignedJson: FetchSignedJson;
  assertLocalWritable: (action: string) => void;
  assertHostWritable: (host: HostRecord, action: string) => void;
  recordEvent: (
    sessionId: string,
    type: "follow_up_added",
    summary: string,
    options: { body: string },
  ) => Promise<NormalizedEventRecord | undefined>;
  followUpRuntime: (session: SessionRecord, text: string) => void;
  structuredFollowUp?: (
    session: SessionRecord,
    text: string,
  ) => Promise<FollowUpResponse | undefined>;
  assertSessionInputAllowed?: (sessionId: string) => void;
}) {
  const addLocalFollowUp = async (
    sessionId: string,
    request: FollowUpRequest,
  ): Promise<FollowUpResponse> => {
    assertLocalWritable("Follow-up");
    const text = request.text.trim();
    if (!text) {
      throw httpError(400, "Follow-up text is required.");
    }

    const session = getSession(sessionId);
    if (!session) {
      throw httpError(404, `Unknown session: ${sessionId}`);
    }
    assertSessionInputAllowed(sessionId);

    const structured = await structuredFollowUp?.(session, text);
    if (structured) return structured;

    const event = await recordEvent(sessionId, "follow_up_added", "Follow-up added.", {
      body: text,
    });
    followUpRuntime(session, text);

    // No `skipIfRecorded` here, so the insert always lands.
    return { session: getSession(sessionId)!, event: event! };
  };

  const addFollowUp = async (
    sessionId: string,
    request: FollowUpRequest,
  ): Promise<FollowUpResponse> => {
    if (getSession(sessionId)) return addLocalFollowUp(sessionId, request);

    const remote = await remoteHostForSession(sessionId);
    if (!remote) throw httpError(404, `Unknown session: ${sessionId}`);
    assertHostWritable(remote, "Follow-up");
    return fetchSignedJson<FollowUpResponse>(
      remote,
      `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}/follow-ups`,
      30_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
  };

  return { addLocalFollowUp, addFollowUp };
}
