import type {
  ApprovalLifecycleRecord,
  HostRecord,
  RespondToApprovalRequest,
  RespondToApprovalResponse,
  RespondToUserInputRequest,
  RespondToUserInputResponse,
  SessionRecord,
  PendingProviderRequest,
  ProviderRequestsResponse,
  ProviderRequestTarget,
  ProviderResponseReceipt,
} from "@agent-canvas/shared";
import { httpError } from "../http";

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

/**
 * Structured provider-level approval / user-input responses. This closes the
 * Phase-4 seam: `ProviderService.respondToApproval` / `respondToUserInput` were
 * implemented but had no HTTP route, so the composer approval panels had nothing
 * to call. These actions resolve the local session and route the answer through
 * the single provider path (late-bound closures, like the follow-up action), and
 * forward to the owning remote host when the session is not local — mirroring the
 * stop / follow-up / terminal-input pattern.
 */
export function createSessionApprovalActions({
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  assertLocalWritable,
  assertHostWritable,
  respondToUserInputRuntime,
  assertSessionInputAllowed = () => undefined,
  listProviderRequestsRuntime,
  listProviderResponsesRuntime,
  approvalLifecycle,
}: {
  getSession: (sessionId: string) => SessionRecord | undefined;
  remoteHostForSession: (sessionId: string) => Promise<HostRecord | null>;
  fetchSignedJson: FetchSignedJson;
  assertLocalWritable: (action: string) => void;
  assertHostWritable: (host: HostRecord, action: string) => void;
  respondToUserInputRuntime: (
    session: SessionRecord,
    requestId: string,
    text: string,
  ) => void | Promise<void>;
  assertSessionInputAllowed?: (sessionId: string) => void;
  listProviderRequestsRuntime?: (session: SessionRecord) => PendingProviderRequest[];
  listProviderResponsesRuntime?: (
    session: SessionRecord,
  ) => ProviderResponseReceipt[] | Promise<ProviderResponseReceipt[]>;
  approvalLifecycle?: (
    session: SessionRecord,
    request: RespondToApprovalRequest,
  ) => Promise<ApprovalLifecycleRecord>;
}) {
  const validateTarget = (
    session: SessionRecord,
    requestId: string,
    expected?: ProviderRequestTarget,
  ) => {
    if (!expected) return;
    const pending = listProviderRequestsRuntime?.(session).find(
      (item) => item.event.requestId === requestId,
    );
    if (
      !pending ||
      expected.hostId !== pending.target.hostId ||
      expected.sessionId !== pending.target.sessionId ||
      expected.providerInstanceId !== pending.target.providerInstanceId ||
      expected.token !== pending.target.token
    ) {
      throw httpError(409, "Provider request changed or disconnected. Refresh before answering.");
    }
  };
  const listProviderRequests = async (sessionId: string): Promise<ProviderRequestsResponse> => {
    const session = getSession(sessionId);
    if (session)
      return {
        requests: listProviderRequestsRuntime?.(session) ?? [],
        responses: (await listProviderResponsesRuntime?.(session)) ?? [],
      };
    const remote = await remoteHostForSession(sessionId);
    if (!remote) throw httpError(404, `Unknown session: ${sessionId}`);
    return fetchSignedJson(
      remote,
      `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}/provider-requests`,
    );
  };
  const respondToApprovalLocal = async (
    sessionId: string,
    request: RespondToApprovalRequest,
  ): Promise<RespondToApprovalResponse> => {
    assertLocalWritable("Approval response");
    const requestId = typeof request.requestId === "string" ? request.requestId.trim() : "";
    if (!requestId || requestId.length > 512) {
      throw httpError(400, "Approval requestId is required.");
    }
    if (request.decision !== "allow" && request.decision !== "deny") {
      throw httpError(400, "Approval decision must be 'allow' or 'deny'.");
    }
    for (const name of ["approvalId", "bindingId", "actionId"] as const) {
      if (
        typeof request[name] !== "string" ||
        !request[name]?.trim() ||
        request[name]!.length > 512
      )
        throw httpError(422, `Exact approval ${name} is required.`);
    }
    if (
      request.note !== undefined &&
      (typeof request.note !== "string" || request.note.length > 4096)
    )
      throw httpError(400, "Approval note must be a string of at most 4096 characters.");
    const session = getSession(sessionId);
    if (!session) {
      throw httpError(404, `Unknown session: ${sessionId}`);
    }
    assertSessionInputAllowed(sessionId);
    if (
      request.expectedTarget &&
      listProviderRequestsRuntime?.(session).some((item) => item.event.requestId === requestId)
    )
      validateTarget(session, requestId, request.expectedTarget);
    if (!approvalLifecycle)
      throw httpError(503, "Authoritative approval lifecycle is unavailable.");
    const approval = await approvalLifecycle(session, request);
    return { session: getSession(sessionId) ?? session, approval };
  };

  const respondToApproval = async (
    sessionId: string,
    request: RespondToApprovalRequest,
  ): Promise<RespondToApprovalResponse> => {
    if (getSession(sessionId)) return respondToApprovalLocal(sessionId, request);

    const remote = await remoteHostForSession(sessionId);
    if (!remote) throw httpError(404, `Unknown session: ${sessionId}`);
    assertHostWritable(remote, "Approval response");
    return fetchSignedJson<RespondToApprovalResponse>(
      remote,
      `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}/approvals`,
      30_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
  };

  const respondToUserInputLocal = async (
    sessionId: string,
    request: RespondToUserInputRequest,
  ): Promise<RespondToUserInputResponse> => {
    assertLocalWritable("User input response");
    const requestId = request.requestId?.trim();
    if (!requestId) {
      throw httpError(400, "User-input requestId is required.");
    }
    if (typeof request.text !== "string" || request.text.length === 0) {
      throw httpError(400, "User-input text is required.");
    }
    const session = getSession(sessionId);
    if (!session) {
      throw httpError(404, `Unknown session: ${sessionId}`);
    }
    assertSessionInputAllowed(sessionId);
    validateTarget(session, requestId, request.expectedTarget);
    await respondToUserInputRuntime(session, requestId, request.text);
    return { session: getSession(sessionId) ?? session };
  };

  const respondToUserInput = async (
    sessionId: string,
    request: RespondToUserInputRequest,
  ): Promise<RespondToUserInputResponse> => {
    if (getSession(sessionId)) return respondToUserInputLocal(sessionId, request);

    const remote = await remoteHostForSession(sessionId);
    if (!remote) throw httpError(404, `Unknown session: ${sessionId}`);
    assertHostWritable(remote, "User input response");
    return fetchSignedJson<RespondToUserInputResponse>(
      remote,
      `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}/user-input`,
      30_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
  };

  return {
    listProviderRequests,
    respondToApprovalLocal,
    respondToApproval,
    respondToUserInputLocal,
    respondToUserInput,
  };
}
