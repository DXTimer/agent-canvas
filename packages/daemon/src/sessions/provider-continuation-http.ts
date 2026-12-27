import { assertHostProtocol } from "./host-protocol";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  FilesystemContextRecord,
  HostRecord,
  ProviderInstanceRecord,
  SessionRecord,
} from "@agent-canvas/shared";
import {
  httpError,
  readJson,
  readBoundedRawBody,
  REQUEST_BODY_LIMIT_BYTES,
  sendJson,
} from "../http";
import type { ProviderService } from "./provider-runtime/provider-service";
import { providerContinuationRequestSchema } from "@agent-canvas/shared";
import { ProviderContinuationError } from "./provider-runtime/claude/claude-profile-continuation";

export function createProviderContinuationHttpHandler(options: {
  getSession: (id: string) => SessionRecord | undefined;
  getContext: (id: string) => FilesystemContextRecord | undefined;
  listInstances: () => ProviderInstanceRecord[];
  providers: () => ProviderService;
  assertWritable: () => void;
  remoteHostForSession: (id: string) => Promise<HostRecord | null>;
  assertHostWritable: (host: HostRecord, action: string) => void;
  fetchRemote: (host: HostRecord, path: string, init: RequestInit) => Promise<Response>;
}) {
  const handle = async (
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const match = /^\/api\/sessions\/([^/]+)\/provider-continuation$/u.exec(url.pathname);
    if (!match) return false;
    const id = decodeURIComponent(match[1]!);
    const method = request.method ?? "GET";
    if (!["GET", "POST"].includes(method)) throw httpError(405, "Method not allowed.");
    const session = options.getSession(id);
    if (!session) {
      const host = await options.remoteHostForSession(id);
      if (!host) throw httpError(404, "Session not found.");
      assertHostProtocol(host, "coding.conversation.v1");
      if (method === "POST") options.assertHostWritable(host, "Provider continuation");
      const body =
        method === "POST" ? await readBoundedRawBody(request, REQUEST_BODY_LIMIT_BYTES) : undefined;
      const remote = await options.fetchRemote(host, url.pathname, {
        method,
        signal,
        headers: { "content-type": "application/json" },
        ...(body ? { body: new Uint8Array(body) } : {}),
      });
      response.statusCode = remote.status;
      response.setHeader("content-type", "application/json");
      response.setHeader("cache-control", "no-store");
      response.end(Buffer.from(await remote.arrayBuffer()));
      return true;
    }
    const providers = options.providers();
    const binding = providers.getBinding(id);
    const source = providers.providerFor(session).instance;
    const instances = options
      .listInstances()
      .filter((instance) => instance.hostId === source.hostId);
    const context = options.getContext(session.contextId);
    const activeProviderInstanceId = binding?.providerInstanceId ?? source.id;
    if (method === "GET") {
      const reason = !binding
        ? "Session has no provider binding."
        : session.externalClaudeBackground
          ? "An attached Claude background session must keep its native terminal transport."
          : !session.adapterSessionId
            ? "Session has no native continuation identity."
            : !context
              ? "Session context is unavailable."
              : providers.continuationReason(session, context, { ...source, enabled: true });
      sendJson(response, {
        protocolVersion: 1,
        hostId: source.hostId,
        activeProviderInstanceId,
        available: !reason,
        ...(reason ? { reason } : {}),
        targets: instances.map((target) => {
          const reason = context
            ? providers.continuationReason(session, context, target)
            : "Session context is unavailable.";
          return {
            id: target.id,
            label: target.label,
            kind: target.kind,
            transport: target.transport,
            active: target.id === activeProviderInstanceId,
            compatible: !reason,
            ...(reason ? { reason } : {}),
          };
        }),
      });
      return true;
    }
    options.assertWritable();
    if (session.externalClaudeBackground)
      throw httpError(
        409,
        "An attached Claude background session must keep its native terminal transport.",
      );
    const parsed = providerContinuationRequestSchema.safeParse(await readJson<unknown>(request));
    if (!parsed.success) throw httpError(400, "Invalid provider continuation request.");
    if (!binding) throw httpError(409, "Session has no provider binding.");
    if (!instances.some((instance) => instance.id === parsed.data.providerInstanceId))
      throw httpError(404, "Provider profile not found on the session's host.");
    if (!context) throw httpError(409, "Session context is unavailable.");
    sendJson(response, {
      binding: await providers.continueProfile(session, context, parsed.data, signal),
    });
    return true;
  };
  return async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> => {
    if (!/^\/api\/sessions\/[^/]+\/provider-continuation$/u.test(url.pathname)) return false;
    const abort = new AbortController();
    const cancel = () => abort.abort();
    const closed = () => {
      if (!response.writableEnded) cancel();
    };
    request.once("aborted", cancel);
    response.once("close", closed);
    if (request.aborted) cancel();
    try {
      return await handle(request, response, url, abort.signal);
    } catch (error) {
      if (response.destroyed) return true;
      const typed = error instanceof ProviderContinuationError ? error.failure : undefined;
      const status = typed
        ? typed.code === "forbidden"
          ? 403
          : typed.code === "not_found"
            ? 404
            : 409
        : typeof (error as { status?: unknown })?.status === "number"
          ? (error as { status: number }).status
          : 500;
      const failure = typed ?? {
        operation: "continue",
        code:
          status === 403
            ? "forbidden"
            : status === 404
              ? "not_found"
              : status === 400
                ? "invalid_configuration"
                : "provider_unavailable",
        message:
          status < 500 && error instanceof Error
            ? error.message
            : "Provider continuation failed. Refresh the session before retrying.",
      };
      sendJson(response, { error: failure.message, failure }, status);
      return true;
    } finally {
      request.off("aborted", cancel);
      response.off("close", closed);
    }
  };
}
