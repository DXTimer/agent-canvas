/**
 * HTTP routes for spoken renditions.
 *
 * Matches a route, validates the body with the LOOSE mutation schemas from
 * `schemas/speech.ts`, and call into the injected actions. It never touches the
 * store or the rewriter directly — those are constructed and bound in
 * `index.ts`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  SPEECH_ROUTES,
  type CreateSpeechRenditionRequest,
  type CreateSpeechRenditionResponse,
  type ListSpeechRenditionsQuery,
  type ListSpeechRenditionsResponse,
  type RateSpeechRenditionRequest,
  type RateSpeechRenditionResponse,
} from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import {
  createSpeechRenditionRequestSchema,
  listSpeechRenditionsQuerySchema,
  rateSpeechRenditionRequestSchema,
  SPEECH_SOURCE_TEXT_MAX_CHARS,
} from "@agent-canvas/shared/schemas/speech";
import { httpError, readValidatedJson, sendJson } from "../http";

/**
 * One reply's worth of text plus its envelope. Derived from the schema's own
 * character ceiling rather than picked, at four bytes per character so the
 * limit binds on the schema's terms and not on UTF-8 accidents.
 */
export const SPEECH_REQUEST_BODY_LIMIT_BYTES = SPEECH_SOURCE_TEXT_MAX_CHARS * 4 + 4096;

export type SpeechHttpRouteActions = {
  createRendition(request: CreateSpeechRenditionRequest): Promise<CreateSpeechRenditionResponse>;
  rateRendition(
    renditionId: string,
    request: RateSpeechRenditionRequest,
  ): Promise<RateSpeechRenditionResponse>;
  listRenditions(query: ListSpeechRenditionsQuery): ListSpeechRenditionsResponse;
};

export function isSpeechRequestPath(pathname: string): boolean {
  return pathname.startsWith("/api/speech/");
}

export async function handleSpeechHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: SpeechHttpRouteActions;
}): Promise<boolean> {
  const method = request.method ?? "GET";
  const pathname = url.pathname;

  if (matchApiRoute(SPEECH_ROUTES.createRendition, method, pathname)) {
    const body = await readValidatedJson(
      request,
      createSpeechRenditionRequestSchema,
      SPEECH_REQUEST_BODY_LIMIT_BYTES,
    );
    const result = await actions.createRendition(body);
    // 200 on a cache hit, 201 when a model turn actually produced a new row.
    // The distinction is also in the body; the status is there so a log tells
    // the two apart without parsing it.
    sendJson(response, result, result.cached ? 200 : 201);
    return true;
  }

  const rateParams = matchApiRoute(SPEECH_ROUTES.rateRendition, method, pathname);
  if (rateParams) {
    const body = await readValidatedJson(
      request,
      rateSpeechRenditionRequestSchema,
      SPEECH_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(response, await actions.rateRendition(rateParams.renditionId, body));
    return true;
  }

  if (matchApiRoute(SPEECH_ROUTES.listRenditions, method, pathname)) {
    let query: ListSpeechRenditionsQuery;
    try {
      query = listSpeechRenditionsQuerySchema.parse({
        rating: url.searchParams.get("rating") ?? undefined,
        limit: url.searchParams.get("limit") ?? undefined,
      });
    } catch (error) {
      throw httpError(
        400,
        `Query parameters failed validation: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    sendJson(response, actions.listRenditions(query));
    return true;
  }

  return false;
}
