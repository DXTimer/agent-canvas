import type { IncomingMessage, ServerResponse } from "node:http";
import type { AttentionItemRecord, ResolveAttentionRequest } from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import { ATTENTION_ROUTES } from "@agent-canvas/shared/api-routes";
import { z } from "zod";
import { httpError, readValidatedJson, sendJson } from "../http";

const resolutionSchema = z.looseObject({
  itemId: z.string().min(1),
  answer: z.string().trim().min(1).max(32_000).optional(),
  expectedTarget: z
    .looseObject({
      hostId: z.string(),
      sessionId: z.string().nullable(),
      nodeId: z.string().nullable(),
      type: z.string(),
      createdAt: z.string(),
      title: z.string(),
      body: z.string().optional(),
      suggestedActions: z.array(z.string()).optional(),
    })
    .optional(),
});

type ResolveAttentionResponse = {
  item: AttentionItemRecord;
};

type AttentionHttpRouteActions = {
  fleetAttention: () => Promise<AttentionItemRecord[]>;
  resolveAttention: (
    itemId: string,
    request?: ResolveAttentionRequest,
  ) => Promise<ResolveAttentionResponse>;
};

export async function handleAttentionHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: AttentionHttpRouteActions;
}) {
  const method = request.method ?? "";

  if (matchApiRoute(ATTENTION_ROUTES.fleetAttention, method, url.pathname)) {
    sendJson(response, await actions.fleetAttention());
    return true;
  }

  const attentionResolveParams = matchApiRoute(
    ATTENTION_ROUTES.resolveAttention,
    method,
    url.pathname,
  );
  if (attentionResolveParams) {
    if (request.headers.authorization)
      throw httpError(
        403,
        "Agent credentials cannot answer human attention or confirm completion.",
      );
    const body = await readValidatedJson(request, resolutionSchema, 64 * 1024);
    sendJson(response, await actions.resolveAttention(attentionResolveParams.itemId, body));
    return true;
  }

  return false;
}
