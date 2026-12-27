import { assertHostProtocol } from "./host-protocol";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HostRecord, SessionRecord } from "@agent-canvas/shared";
import { CONVERSATION_ROUTES, matchApiRoute } from "@agent-canvas/shared/api-routes";
import {
  httpError,
  readBoundedRawBody,
  readJson,
  sendJson,
  REQUEST_BODY_LIMIT_BYTES,
} from "../http";
import type { ConversationService } from "./conversation-service";

export function createConversationHttpHandler(options: {
  service: ConversationService;
  getSession: (id: string) => SessionRecord | undefined;
  remoteHostForSession: (id: string) => Promise<HostRecord | null>;
  assertHostWritable: (host: HostRecord, action: string) => void;
  fetchRemote: (host: HostRecord, path: string, init: RequestInit) => Promise<Response>;
}) {
  return async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> => {
    const match = /^\/api\/sessions\/([^/]+)\/conversation(?:\/|$)/u.exec(url.pathname);
    if (!match) return false;
    const id = decodeURIComponent(match[1]!);
    const method = request.method ?? "GET";
    if (!options.getSession(id)) {
      const host = await options.remoteHostForSession(id);
      if (!host) throw httpError(404, "Session not found.");
      assertHostProtocol(host, "coding.conversation.v1");
      if (method !== "GET") options.assertHostWritable(host, "Conversation");
      const body =
        method === "GET" ? undefined : await readBoundedRawBody(request, REQUEST_BODY_LIMIT_BYTES);
      const remote = await options.fetchRemote(host, `${url.pathname}${url.search}`, {
        method,
        ...(body ? { body: new Uint8Array(body) } : {}),
        headers: { "content-type": String(request.headers["content-type"] ?? "application/json") },
      });
      response.statusCode = remote.status;
      response.setHeader("content-type", remote.headers.get("content-type") ?? "application/json");
      response.setHeader("cache-control", "no-store");
      response.setHeader("x-content-type-options", "nosniff");
      response.setHeader("content-security-policy", "sandbox");
      response.end(Buffer.from(await remote.arrayBuffer()));
      return true;
    }
    const { service } = options;
    if (matchApiRoute(CONVERSATION_ROUTES.state, method, url.pathname))
      sendJson(response, await service.state(id));
    else if (matchApiRoute(CONVERSATION_ROUTES.submission, method, url.pathname)) {
      const params = matchApiRoute(CONVERSATION_ROUTES.submission, method, url.pathname)!;
      sendJson(response, service.submission(id, decodeURIComponent(params.submissionId)));
    } else if (matchApiRoute(CONVERSATION_ROUTES.history, method, url.pathname)) {
      const cursor = url.searchParams.get("beforeSequence");
      const limit = url.searchParams.get("limit");
      if ((cursor !== null && !/^\d+$/u.test(cursor)) || (limit !== null && !/^\d+$/u.test(limit)))
        throw httpError(400, "Invalid history cursor or page size.");
      sendJson(
        response,
        await service.history(
          id,
          cursor === null ? undefined : Number(cursor),
          limit === null ? undefined : Number(limit),
        ),
      );
    } else if (matchApiRoute(CONVERSATION_ROUTES.toolOutput, method, url.pathname)) {
      const params = matchApiRoute(CONVERSATION_ROUTES.toolOutput, method, url.pathname)!;
      const version = url.searchParams.get("version");
      const after = url.searchParams.get("afterChunk");
      if (
        !version ||
        !/^\d+$/u.test(version) ||
        !Number.isSafeInteger(Number(version)) ||
        (after !== null && (!/^\d+$/u.test(after) || !Number.isSafeInteger(Number(after))))
      )
        throw httpError(400, "Invalid tool output cursor.");
      sendJson(
        response,
        await service.toolOutput(
          id,
          decodeURIComponent(params.outputId),
          Number(version),
          after === null ? undefined : Number(after),
        ),
      );
    } else if (matchApiRoute(CONVERSATION_ROUTES.submit, method, url.pathname)) {
      const body = await readJson<{ id?: string; input?: unknown; delivery?: "queue" | "steer" }>(
        request,
      );
      if (body.delivery !== undefined && body.delivery !== "queue" && body.delivery !== "steer")
        throw httpError(400, "Invalid delivery mode.");
      sendJson(response, await service.submit(id, body.id ?? "", body.input, body.delivery), 201);
    } else if (matchApiRoute(CONVERSATION_ROUTES.send, method, url.pathname)) {
      const params = matchApiRoute(CONVERSATION_ROUTES.send, method, url.pathname)!;
      sendJson(response, await service.send(id, decodeURIComponent(params.submissionId)));
    } else if (matchApiRoute(CONVERSATION_ROUTES.cancel, method, url.pathname)) {
      const params = matchApiRoute(CONVERSATION_ROUTES.cancel, method, url.pathname)!;
      sendJson(response, await service.cancel(id, decodeURIComponent(params.submissionId)));
    } else if (matchApiRoute(CONVERSATION_ROUTES.interrupt, method, url.pathname)) {
      const body = await readJson<{ expectedTurnId: string }>(request);
      sendJson(response, await service.interrupt(id, body.expectedTurnId));
    } else if (matchApiRoute(CONVERSATION_ROUTES.rewind, method, url.pathname)) {
      const body = await readJson<{ turns: number; expectedTurnId?: string }>(request);
      sendJson(response, await service.rewind(id, body.turns, body.expectedTurnId));
    } else if (matchApiRoute(CONVERSATION_ROUTES.feedback, method, url.pathname)) {
      sendJson(response, await service.feedback(id, await readJson(request)));
    } else if (matchApiRoute(CONVERSATION_ROUTES.limits, method, url.pathname))
      sendJson(response, await service.limits(id));
    else if (matchApiRoute(CONVERSATION_ROUTES.compact, method, url.pathname))
      sendJson(response, await service.compact(id));
    else if (matchApiRoute(CONVERSATION_ROUTES.paths, method, url.pathname))
      sendJson(response, await service.paths(id, url.searchParams.get("query") ?? ""));
    else if (matchApiRoute(CONVERSATION_ROUTES.contextPreview, method, url.pathname))
      sendJson(
        response,
        await service.contextPreview(
          id,
          url.searchParams.get("kind") ?? "",
          url.searchParams.get("path") ?? "",
        ),
      );
    else if (matchApiRoute(CONVERSATION_ROUTES.pullRequests, method, url.pathname))
      sendJson(response, await service.pullRequests(id, url.searchParams.get("query") ?? ""));
    else if (matchApiRoute(CONVERSATION_ROUTES.copyAttachment, method, url.pathname)) {
      const params = matchApiRoute(CONVERSATION_ROUTES.copyAttachment, method, url.pathname)!;
      const body = await readJson<{ sourceScope: string }>(request);
      sendJson(
        response,
        await service.copyAttachmentToSession(
          id,
          body.sourceScope,
          decodeURIComponent(params.attachmentId),
        ),
        201,
      );
    } else if (matchApiRoute(CONVERSATION_ROUTES.attachments, method, url.pathname)) {
      const bytes = await readBoundedRawBody(request, 50 * 1024 * 1024);
      sendJson(
        response,
        await service.upload(
          id,
          url.searchParams.get("name") ?? "attachment",
          String(request.headers["content-type"] ?? "application/octet-stream"),
          bytes,
        ),
        201,
      );
    } else if (matchApiRoute(CONVERSATION_ROUTES.attachment, method, url.pathname)) {
      const params = matchApiRoute(CONVERSATION_ROUTES.attachment, method, url.pathname)!;
      const { attachment, bytes } = await service.attachment(
        id,
        decodeURIComponent(params.attachmentId),
      );
      response.setHeader("content-type", attachment.mimeType ?? "application/octet-stream");
      response.setHeader("content-length", bytes.length);
      response.setHeader("cache-control", "private, no-store");
      response.setHeader("x-content-type-options", "nosniff");
      response.setHeader("content-security-policy", "sandbox");
      response.end(bytes);
    } else if (matchApiRoute(CONVERSATION_ROUTES.dismissQuestion, method, url.pathname)) {
      const body = await readJson<{ requestId: string }>(request);
      if (typeof body.requestId !== "string" || !body.requestId || body.requestId.length > 1000)
        throw httpError(400, "Invalid question identifier.");
      sendJson(response, await service.dismissQuestion(id, body.requestId));
    } else if (matchApiRoute(CONVERSATION_ROUTES.answerReceipt, method, url.pathname)) {
      const params = matchApiRoute(CONVERSATION_ROUTES.answerReceipt, method, url.pathname)!;
      sendJson(response, service.answerReceipt(id, decodeURIComponent(params.requestId)));
    } else if (matchApiRoute(CONVERSATION_ROUTES.answers, method, url.pathname)) {
      const body = await readJson<{
        requestId: string;
        answers: Record<string, string[]>;
        attachments?: Record<string, string[]>;
      }>(request);
      sendJson(response, await service.answers(id, body.requestId, body.answers, body.attachments));
    } else throw httpError(404, "Unknown conversation operation.");
    return true;
  };
}
