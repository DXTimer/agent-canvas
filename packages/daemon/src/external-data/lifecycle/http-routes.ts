import type { IncomingMessage, ServerResponse } from "node:http";
import type { SourceOriginAvailability, SourceOriginKind } from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import { SOURCE_LIFECYCLE_ROUTES } from "@agent-canvas/shared/api-routes";
import { httpError, readJson, sendJson } from "../../http";
import type { createSourceRevisionContentViews } from "../source-revision-content";
import type { createBlobGarbageCollector } from "./gc";
import type { createSourceOrigins } from "./origins";
import type { createSourceLifecycle } from "./sources";

type SourceLifecycle = ReturnType<typeof createSourceLifecycle>;
type SourceOrigins = ReturnType<typeof createSourceOrigins>;
type BlobGarbageCollector = ReturnType<typeof createBlobGarbageCollector>;
type SourceRevisionContentViews = ReturnType<typeof createSourceRevisionContentViews>;

export async function handleSourceLifecycleHttpRoute({
  request,
  response,
  url,
  lifecycle,
  origins,
  garbageCollector,
  revisionContent,
  allowedOrigins,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  lifecycle: SourceLifecycle;
  origins: SourceOrigins;
  garbageCollector: BlobGarbageCollector;
  revisionContent: SourceRevisionContentViews;
  allowedOrigins: string[];
}) {
  const method = request.method ?? "";

  const revisionContentParams = matchApiRoute(
    SOURCE_LIFECYCLE_ROUTES.getSourceRevisionContent,
    method === "HEAD" ? "GET" : method,
    url.pathname,
  );
  if ((method === "GET" || method === "HEAD") && revisionContentParams) {
    assertApprovedOriginIfPresent(request, allowedOrigins);
    const view = revisionContent.get(decodeSegment(revisionContentParams.sourceRevisionId));
    if (!view) throw httpError(404, "Unknown source revision.");
    if (method === "HEAD") {
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end();
    } else {
      sendJson(response, view);
    }
    return true;
  }

  const deletePreviewParams = matchApiRoute(
    SOURCE_LIFECYCLE_ROUTES.sourceItemDeletePreview,
    method,
    url.pathname,
  );
  if (deletePreviewParams) {
    assertApprovedOriginIfPresent(request, allowedOrigins);
    sendJson(
      response,
      lifecycle.previewSoftDelete(decodeSegment(deletePreviewParams.sourceItemId)),
    );
    return true;
  }
  const softDeleteParams = matchApiRoute(
    SOURCE_LIFECYCLE_ROUTES.sourceItemSoftDelete,
    method,
    url.pathname,
  );
  if (softDeleteParams) {
    assertApprovedOriginIfPresent(request, allowedOrigins);
    sendJson(
      response,
      lifecycle.softDelete(decodeSegment(softDeleteParams.sourceItemId), {
        actorId: actorId(request),
        correlationId: correlationId(request),
      }),
    );
    return true;
  }
  const restorePreviewParams = matchApiRoute(
    SOURCE_LIFECYCLE_ROUTES.sourceItemRestorePreview,
    method,
    url.pathname,
  );
  if (restorePreviewParams) {
    assertApprovedOriginIfPresent(request, allowedOrigins);
    sendJson(response, lifecycle.previewRestore(decodeSegment(restorePreviewParams.sourceItemId)));
    return true;
  }
  const restoreParams = matchApiRoute(
    SOURCE_LIFECYCLE_ROUTES.sourceItemRestore,
    method,
    url.pathname,
  );
  if (restoreParams) {
    assertApprovedOriginIfPresent(request, allowedOrigins);
    const body = await readJson<{ presentationIds?: unknown }>(request, 64 * 1024);
    if (
      body.presentationIds !== undefined &&
      (!Array.isArray(body.presentationIds) ||
        !body.presentationIds.every(
          (id) => typeof id === "string" && id.length > 0 && id.length <= 300,
        ))
    ) {
      throw httpError(400, "Invalid presentation restore selection.");
    }
    sendJson(
      response,
      await lifecycle.restore(decodeSegment(restoreParams.sourceItemId), {
        actorId: actorId(request),
        correlationId: correlationId(request),
        presentationIds: body.presentationIds as string[] | undefined,
      }),
    );
    return true;
  }
  const purgePreviewParams = matchApiRoute(
    SOURCE_LIFECYCLE_ROUTES.sourceItemPurgePreview,
    method,
    url.pathname,
  );
  if (purgePreviewParams) {
    assertApprovedOriginIfPresent(request, allowedOrigins);
    sendJson(response, lifecycle.previewPurge(decodeSegment(purgePreviewParams.sourceItemId)));
    return true;
  }
  const purgeParams = matchApiRoute(SOURCE_LIFECYCLE_ROUTES.sourceItemPurge, method, url.pathname);
  if (purgeParams) {
    assertApprovedOriginIfPresent(request, allowedOrigins);
    sendJson(
      response,
      lifecycle.purge(decodeSegment(purgeParams.sourceItemId), {
        actorId: actorId(request),
        correlationId: correlationId(request),
      }),
    );
    return true;
  }

  const listOriginsParams = matchApiRoute(
    SOURCE_LIFECYCLE_ROUTES.sourceItemOrigins,
    method,
    url.pathname,
  );
  if (listOriginsParams) {
    assertLocalControl(request, allowedOrigins);
    sendJson(response, origins.list(decodeSegment(listOriginsParams.sourceItemId)));
    return true;
  }
  const createOriginParams = matchApiRoute(
    SOURCE_LIFECYCLE_ROUTES.createSourceItemOrigin,
    method,
    url.pathname,
  );
  if (createOriginParams) {
    assertLocalControl(request, allowedOrigins);
    const body = await readJson<{
      kind?: unknown;
      hostId?: unknown;
      locatorRef?: unknown;
      displayHint?: unknown;
      filesystemIdentity?: unknown;
      fingerprint?: unknown;
    }>(request, 128 * 1024);
    if (
      !["filesystem_path", "platform_bookmark", "connector_identity"].includes(String(body.kind)) ||
      typeof body.hostId !== "string" ||
      typeof body.locatorRef !== "string" ||
      (body.displayHint !== undefined && typeof body.displayHint !== "string") ||
      !optionalRecord(body.filesystemIdentity) ||
      !optionalRecord(body.fingerprint)
    ) {
      throw httpError(400, "Invalid source origin relink request.");
    }
    sendJson(
      response,
      origins.relink({
        sourceItemId: decodeSegment(createOriginParams.sourceItemId),
        kind: body.kind as SourceOriginKind,
        hostId: body.hostId,
        locatorRef: body.locatorRef,
        displayHint: body.displayHint as string | undefined,
        filesystemIdentity: body.filesystemIdentity as Record<string, unknown> | undefined,
        fingerprint: body.fingerprint as Record<string, unknown> | undefined,
      }),
      201,
    );
    return true;
  }
  const originBindingParams = matchApiRoute(
    SOURCE_LIFECYCLE_ROUTES.updateSourceOriginBinding,
    method,
    url.pathname,
  );
  if (originBindingParams) {
    assertLocalControl(request, allowedOrigins);
    const body = await readJson<{
      availability?: unknown;
      filesystemIdentity?: unknown;
      fingerprint?: unknown;
    }>(request, 128 * 1024);
    if (
      !["unverified", "ready", "unavailable", "changed", "error"].includes(
        String(body.availability),
      ) ||
      !optionalRecord(body.filesystemIdentity) ||
      !optionalRecord(body.fingerprint)
    ) {
      throw httpError(400, "Invalid source origin status request.");
    }
    sendJson(
      response,
      await origins.markChecked({
        originBindingId: decodeSegment(originBindingParams.originBindingId),
        availability: body.availability as SourceOriginAvailability,
        filesystemIdentity: body.filesystemIdentity as Record<string, unknown> | undefined,
        fingerprint: body.fingerprint as Record<string, unknown> | undefined,
      }),
    );
    return true;
  }
  if (matchApiRoute(SOURCE_LIFECYCLE_ROUTES.collectUnreferencedContent, method, url.pathname)) {
    assertLocalControl(request, allowedOrigins);
    const body = await readJson<{ dryRun?: unknown }>(request, 16 * 1024);
    if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
      throw httpError(400, "Invalid content collection request.");
    }
    sendJson(
      response,
      await garbageCollector.collect({
        dryRun: Boolean(body.dryRun),
        correlationId: correlationId(request),
      }),
    );
    return true;
  }
  return false;
}

function assertApprovedOriginIfPresent(request: IncomingMessage, allowedOrigins: string[]) {
  const origin = singleHeader(request.headers.origin);
  if (origin && !allowedOrigins.includes(origin)) {
    throw httpError(403, "Source lifecycle origin is not allowed.");
  }
}

function assertLocalControl(request: IncomingMessage, allowedOrigins: string[]) {
  assertApprovedOriginIfPresent(request, allowedOrigins);
  if (singleHeader(request.headers["x-agent-canvas-host-id"])) {
    throw httpError(403, "Source origin details and lifecycle controls are local-only.");
  }
}

function actorId(request: IncomingMessage) {
  const actor = singleHeader(request.headers["x-agent-canvas-actor-id"]) || "control-app";
  if (actor.length > 300 || /[\0\r\n]/.test(actor)) throw httpError(400, "Invalid actor id.");
  return actor;
}

function correlationId(request: IncomingMessage) {
  const correlation = singleHeader(request.headers["x-agent-canvas-correlation-id"]);
  if (!correlation) return undefined;
  if (correlation.length > 300 || /[\0\r\n]/.test(correlation)) {
    throw httpError(400, "Invalid correlation id.");
  }
  return correlation;
}

function optionalRecord(value: unknown) {
  return (
    value === undefined || (Boolean(value) && typeof value === "object" && !Array.isArray(value))
  );
}

function singleHeader(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function decodeSegment(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw httpError(400, "Invalid encoded source identifier.");
  }
}
