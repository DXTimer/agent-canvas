import { assertHostProtocol } from "./host-protocol";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HostRecord, ProviderCatalog } from "@agent-canvas/shared";
import { COMPOSER_LIMITS } from "@agent-canvas/shared";
import { httpError, readBoundedRawBody, readJson, sendJson } from "../http";
import type { ConversationService } from "./conversation-service";
import { catalogSkillPreview } from "./composer-context-preview";

export function createConversationPreparationHttpHandler(options: {
  service: ConversationService;
  localHostId: string;
  searchPullRequests?: (
    contextId: string,
    query: string,
  ) => Promise<{ contexts: import("@agent-canvas/shared").ConversationContext[] }>;
  findHost: (id: string) => HostRecord | undefined;
  catalog: (instanceId: string, contextId?: string) => Promise<ProviderCatalog>;
  getContext: (id: string) => import("@agent-canvas/shared").FilesystemContextRecord | undefined;
  assertHostWritable: (host: HostRecord, action: string) => void;
  fetchRemote: (host: HostRecord, path: string, init: RequestInit) => Promise<Response>;
}) {
  return async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> => {
    const draft =
      /^\/api\/conversation\/drafts\/([a-f0-9-]{36})\/(attachments|paths|pull-requests|context-preview)(?:\/([a-f0-9-]{36})(\/copy)?)?$/iu.exec(
        url.pathname,
      );
    const catalog = /^\/api\/provider-instances\/([^/]+)\/conversation-catalog$/u.exec(
      url.pathname,
    );
    if (!draft && !catalog) return false;
    const method = request.method ?? "GET";
    const draftRoute = draft?.[2],
      attachmentId = draft?.[3];
    const hostId = url.searchParams.get("hostId");
    if (hostId && hostId !== options.localHostId) {
      const host = options.findHost(hostId);
      if (!host) throw httpError(404, "Host not found.");
      assertHostProtocol(host, "coding.conversation.v1");
      if (method !== "GET") options.assertHostWritable(host, "Conversation preparation");
      const forwarded = new URL(url);
      forwarded.searchParams.delete("hostId");
      const body =
        method === "GET"
          ? undefined
          : new Uint8Array(await readBoundedRawBody(request, COMPOSER_LIMITS.fileBytes));
      const result = await options.fetchRemote(host, `${forwarded.pathname}${forwarded.search}`, {
        method,
        body,
        headers: {
          "content-type": String(request.headers["content-type"] ?? "application/octet-stream"),
        },
      });
      response.statusCode = result.status;
      response.setHeader("content-type", result.headers.get("content-type") ?? "application/json");
      response.setHeader("cache-control", "no-store");
      response.setHeader("x-content-type-options", "nosniff");
      response.setHeader("content-security-policy", "sandbox");
      if (draft && draftRoute === "attachments" && method === "POST" && result.ok) {
        const payload = (await result.json()) as { attachment: { url?: string } };
        if (payload.attachment.url)
          payload.attachment.url += `?hostId=${encodeURIComponent(hostId)}`;
        sendJson(response, payload, result.status);
      } else response.end(Buffer.from(await result.arrayBuffer()));
      return true;
    }
    if (draft && method === "GET" && (draftRoute === "paths" || draftRoute === "pull-requests")) {
      const contextId = url.searchParams.get("contextId");
      if (!contextId) throw httpError(400, "Choose a workspace before searching context.");
      const query = url.searchParams.get("query") ?? "";
      sendJson(
        response,
        draftRoute === "paths"
          ? await options.service.workspacePaths(contextId, query)
          : ((await options.searchPullRequests?.(contextId, query)) ?? { contexts: [] }),
      );
    } else if (draft && method === "GET" && draftRoute === "context-preview") {
      const contextId = url.searchParams.get("contextId");
      if (!contextId) throw httpError(400, "Choose a workspace before previewing context.");
      const path = url.searchParams.get("path") ?? "";
      const kind = url.searchParams.get("kind");
      if (kind === "file")
        sendJson(response, await options.service.workspaceContextPreview(contextId, path));
      else if (kind === "skill") {
        const instanceId = url.searchParams.get("providerInstanceId");
        if (!instanceId) throw httpError(400, "Choose a provider before previewing skills.");
        const skill = (await options.catalog(instanceId, contextId)).skills.find(
          (item) => item.path === path && item.enabled !== false,
        );
        if (!skill)
          throw httpError(404, "This skill is no longer available from the selected provider.");
        const context = options.getContext(contextId);
        if (!context) throw httpError(404, "Session workspace is unavailable.");
        sendJson(response, await catalogSkillPreview(skill.path, context.path));
      } else throw httpError(400, "Choose a file or skill to preview.");
    } else if (catalog && method === "GET")
      sendJson(
        response,
        await options.catalog(
          decodeURIComponent(catalog[1]!),
          url.searchParams.get("contextId") ?? undefined,
        ),
      );
    else if (draft?.[4] && attachmentId && draftRoute === "attachments" && method === "POST") {
      const body = await readJson<{ sourceScope: string }>(request);
      sendJson(
        response,
        await options.service.copyAttachmentToDraft(draft[1]!, body.sourceScope, attachmentId),
        201,
      );
    } else if (draft && draftRoute === "attachments" && method === "POST" && !attachmentId)
      sendJson(
        response,
        await options.service.uploadDraft(
          draft[1]!,
          url.searchParams.get("name") ?? "attachment",
          String(request.headers["content-type"] ?? "application/octet-stream"),
          await readBoundedRawBody(request, COMPOSER_LIMITS.fileBytes),
        ),
        201,
      );
    else if (draft && draftRoute === "attachments" && method === "GET" && attachmentId) {
      const { attachment, bytes } = await options.service.draftAttachment(draft[1]!, attachmentId);
      response.setHeader("content-type", attachment.mimeType ?? "application/octet-stream");
      response.setHeader("cache-control", "no-store");
      response.setHeader("x-content-type-options", "nosniff");
      response.setHeader("content-security-policy", "sandbox");
      response.end(bytes);
    } else throw httpError(405, "Method not supported.");
    return true;
  };
}
