import type {
  AttentionItemRecord,
  FilesystemContextRecord,
  HostRecord,
  NormalizedEventRecord,
  SessionRecord,
  SessionReviewResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { sessionReviewResponse } from "./review";

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

export function createSessionReviewActions({
  getSession,
  listSessionReviewEvents,
  listContexts,
  listAttention,
  remoteHostForSession,
  fetchSignedJson,
}: {
  getSession: (sessionId: string) => SessionRecord | undefined;
  /** Only the events the review derives from — see the store function's note. */
  listSessionReviewEvents: (sessionId: string) => {
    events: NormalizedEventRecord[];
    truncated: boolean;
  };
  listContexts: () => FilesystemContextRecord[];
  listAttention: (sessionId?: string) => AttentionItemRecord[];
  remoteHostForSession: (sessionId: string) => Promise<HostRecord | null>;
  fetchSignedJson: FetchSignedJson;
}) {
  const localSessionReview = (sessionId: string): SessionReviewResponse => {
    const session = getSession(sessionId);
    if (!session) throw httpError(404, `Unknown session: ${sessionId}`);

    const { events, truncated } = listSessionReviewEvents(sessionId);
    const context = listContexts().find((candidate) => candidate.id === session.contextId);
    const reviewItem = listAttention(sessionId).find((item) => item.type === "review_ready");
    return sessionReviewResponse(session, events, context, reviewItem, truncated);
  };

  const sessionReview = async (sessionId: string): Promise<SessionReviewResponse> => {
    if (getSession(sessionId)) return localSessionReview(sessionId);

    const remote = await remoteHostForSession(sessionId);
    if (!remote) throw httpError(404, `Unknown session: ${sessionId}`);
    return fetchSignedJson<SessionReviewResponse>(
      remote,
      `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}/review`,
      30_000,
    );
  };

  return { localSessionReview, sessionReview };
}
