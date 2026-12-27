import type { IncomingMessage, ServerResponse } from "node:http";
import { SECRET_ACCESS_ROUTES, matchApiRoute } from "@agent-canvas/shared/api-routes";
import {
  secretAccessOperationSchema,
  secretConnectionNameSchema,
} from "@agent-canvas/shared/schemas/secret-access";
import { forgetRequestBody, httpError, readValidatedJson, sendJson } from "../http";
import { fleetSecretRequestSchema, type createFleetSecretEndpoint } from "./fleet-secret-endpoint";
import type { createSecretAccessActions } from "./secret-access-actions";
import { assertConfidentialFleetRequest } from "./fleet-secret-transport";
import { validateSecretReference } from "./infisical-host-runtime";

export async function handleSecretAccessHttpRoute({
  request,
  response,
  url,
  actions,
  endpoint,
  getTrustRecord,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: ReturnType<typeof createSecretAccessActions>;
  endpoint: ReturnType<typeof createFleetSecretEndpoint>;
  getTrustRecord: (hostId: string) => { publicKey: string; readOnly?: boolean } | undefined;
}) {
  if (!url.pathname.startsWith("/api/secrets/access")) return false;
  const caller = String(request.headers["x-agent-canvas-host-id"] ?? "");
  // The main router has already verified signatures (including loopback callers).
  // Never accept a header alone as authorization or expose operator actions to peers.
  if (url.pathname === "/api/secrets/access/internal" && request.method === "POST") {
    const trust = getTrustRecord(caller);
    if (!caller || !trust)
      throw httpError(403, "Secret enrollment requires an authenticated paired host.");
    try {
      await assertConfidentialFleetRequest(request);
      const input = await readValidatedJson(request, fleetSecretRequestSchema, 128 * 1024);
      if (input.kind !== "status" && trust.readOnly)
        throw httpError(403, "Read-only peers cannot change secret enrollment.");
      sendJson(response, await endpoint(caller, input));
    } finally {
      forgetRequestBody(request);
    }
    return true;
  }
  if (caller) throw httpError(403, "Secret access management must be initiated on the setup host.");
  if (matchApiRoute(SECRET_ACCESS_ROUTES.catalog, request.method ?? "", url.pathname)) {
    response.setHeader("Cache-Control", "no-store");
    sendJson(response, await actions.catalog());
    return true;
  }
  if (matchApiRoute(SECRET_ACCESS_ROUTES.keys, request.method ?? "", url.pathname)) {
    const { key: _key, ...scope } = validateSecretReference({
      connection: url.searchParams.get("connection") ?? "default",
      projectId: url.searchParams.get("projectId"),
      environment: url.searchParams.get("environment"),
      path: url.searchParams.get("path") ?? "/",
      key: "validation",
    });
    response.setHeader("Cache-Control", "no-store");
    sendJson(response, await actions.keys(scope));
    return true;
  }
  if (matchApiRoute(SECRET_ACCESS_ROUTES.identities, request.method ?? "", url.pathname)) {
    response.setHeader("Cache-Control", "no-store");
    sendJson(
      response,
      await actions.identities(
        secretConnectionNameSchema.parse(url.searchParams.get("connection") ?? "default"),
      ),
    );
    return true;
  }
  const project = matchApiRoute(
    SECRET_ACCESS_ROUTES.projectAccess,
    request.method ?? "",
    url.pathname,
  );
  if (project) {
    response.setHeader("Cache-Control", "no-store");
    sendJson(
      response,
      await actions.projectAccess(
        secretConnectionNameSchema.parse(url.searchParams.get("connection") ?? "default"),
        decodeURIComponent(project.projectId),
      ),
    );
    return true;
  }
  if (matchApiRoute(SECRET_ACCESS_ROUTES.references, request.method ?? "", url.pathname)) {
    response.setHeader("Cache-Control", "no-store");
    sendJson(
      response,
      await actions.references(
        secretConnectionNameSchema.parse(url.searchParams.get("connection") ?? "default"),
      ),
    );
    return true;
  }
  if (matchApiRoute(SECRET_ACCESS_ROUTES.status, request.method ?? "", url.pathname)) {
    sendJson(
      response,
      await actions.status(
        secretConnectionNameSchema.parse(url.searchParams.get("connection") ?? "default"),
      ),
    );
    return true;
  }
  if (matchApiRoute(SECRET_ACCESS_ROUTES.propose, request.method ?? "", url.pathname)) {
    sendJson(
      response,
      await actions.propose(
        await readValidatedJson(request, secretAccessOperationSchema, 128 * 1024),
      ),
      201,
    );
    return true;
  }
  const match = matchApiRoute(SECRET_ACCESS_ROUTES.review, request.method ?? "", url.pathname);
  if (match) {
    sendJson(response, actions.review(decodeURIComponent(match.requestId)));
    return true;
  }
  throw httpError(404, "Unknown secret access action.");
}
