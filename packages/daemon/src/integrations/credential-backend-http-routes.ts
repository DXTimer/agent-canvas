import type { IncomingMessage, ServerResponse } from "node:http";
import { proposeCredentialBackendProfileRequestSchema } from "@agent-canvas/shared/schemas/credential-backends";
import { CREDENTIAL_BACKEND_ROUTES, matchApiRoute } from "@agent-canvas/shared/api-routes";
import { readValidatedJson, sendJson } from "../http";
import {
  controlCorsHeaders,
  requireProtectedControlRequest,
} from "../auth/human-control-http-routes";
import type { createCredentialBackendProfiles } from "./credential-backend-profiles";

type CredentialBackendProfiles = ReturnType<typeof createCredentialBackendProfiles>;

export async function handleCredentialBackendHttpRoute({
  request,
  response,
  url,
  profiles,
  allowedOrigins,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  profiles: CredentialBackendProfiles;
  allowedOrigins: string[];
}) {
  if (!url.pathname.startsWith("/api/credential-backends")) return false;

  const origin = requireProtectedControlRequest(request, allowedOrigins);
  const headers = controlCorsHeaders(origin);
  try {
    const method = request.method ?? "";
    if (matchApiRoute(CREDENTIAL_BACKEND_ROUTES.listProfiles, method, url.pathname)) {
      sendJson(response, { profiles: profiles.listProfiles() }, 200, headers);
      return true;
    }
    if (matchApiRoute(CREDENTIAL_BACKEND_ROUTES.proposeProfile, method, url.pathname)) {
      sendJson(
        response,
        profiles.propose(
          await readValidatedJson(request, proposeCredentialBackendProfileRequestSchema, 64 * 1024),
        ),
        201,
        headers,
      );
      return true;
    }
    const reviewMatch = matchApiRoute(
      CREDENTIAL_BACKEND_ROUTES.reviewSetupRequest,
      method,
      url.pathname,
    );
    if (reviewMatch) {
      sendJson(response, profiles.review(decodeURIComponent(reviewMatch.requestId)), 200, headers);
      return true;
    }
    sendJson(response, { error: "Not found" }, 404, headers);
    return true;
  } catch (error) {
    const status =
      typeof error === "object" && error && "status" in error ? Number(error.status) : 400;
    sendJson(
      response,
      { error: error instanceof Error ? error.message : String(error) },
      status,
      headers,
    );
    return true;
  }
}
