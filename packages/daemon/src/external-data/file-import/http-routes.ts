import { createReadStream } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import { FILE_IMPORT_ROUTES } from "@agent-canvas/shared/api-routes";
import { httpError, readRouteJson, sendJson } from "../../http";
import type { createFileImportService, FileImportActor } from "./service";
import { parseContentRange } from "./ranges";

type FileImports = ReturnType<typeof createFileImportService>;

export async function handleFileImportHttpRoute({
  request,
  response,
  url,
  fileImports,
  allowedOrigins,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  fileImports: FileImports;
  allowedOrigins: string[];
}) {
  const isFileImportRoute = url.pathname.startsWith("/api/file-imports");
  const isImageEditRoute =
    url.pathname.startsWith("/api/image-edits") ||
    /^\/api\/(?:source-items|source-revisions)\/[^/]+\/image-edit(?:\/document)?$/.test(
      url.pathname,
    );
  if (!isFileImportRoute && !isImageEditRoute) return false;
  const origin = singleHeader(request.headers.origin);
  if (origin && !allowedOrigins.includes(origin)) {
    throw httpError(
      403,
      isImageEditRoute ? "Image edit origin is not allowed." : "File import origin is not allowed.",
    );
  }
  const actor = actorFromRequest(request);
  const method = request.method ?? "";

  if (matchApiRoute(FILE_IMPORT_ROUTES.createSavedImageEdit, method, url.pathname)) {
    const body = await readRouteJson(FILE_IMPORT_ROUTES.createSavedImageEdit, request, 256 * 1024);
    const created = await fileImports.createSavedImageEdit(body, actor);
    sendJson(response, created, created.idempotentReplay ? 200 : 201);
    return true;
  }
  const imageEditUploadParams = matchApiRoute(
    FILE_IMPORT_ROUTES.uploadSavedImageEditContent,
    method,
    url.pathname,
  );
  if (imageEditUploadParams) {
    const importId = decodePathSegment(imageEditUploadParams.importId);
    const fileId = decodePathSegment(imageEditUploadParams.fileId);
    const view = fileImports.get(importId, actor);
    const part = view.parts.find((candidate) => candidate.id === fileId);
    if (!part) throw httpError(404, "Unknown saved image edit part.");
    const range = parseContentRange(
      singleHeader(request.headers["content-range"]),
      part.expectedSizeBytes,
    );
    const capability = singleHeader(request.headers["x-agent-canvas-upload-capability"]);
    if (!capability) throw httpError(403, "Upload capability is required.");
    sendJson(
      response,
      await fileImports.putContent({
        importId,
        fileId,
        actor,
        capability,
        range,
        contentLength: Number(singleHeader(request.headers["content-length"])),
        stream: request,
      }),
    );
    return true;
  }
  const imageEditFinalizeParams = matchApiRoute(
    FILE_IMPORT_ROUTES.finalizeSavedImageEdit,
    method,
    url.pathname,
  );
  if (imageEditFinalizeParams) {
    sendJson(
      response,
      await fileImports.finalizeSavedImageEdit(
        decodePathSegment(imageEditFinalizeParams.importId),
        actor,
      ),
    );
    return true;
  }
  const stagedImageEditParams = matchApiRoute(
    FILE_IMPORT_ROUTES.getStagedImageEdit,
    method,
    url.pathname,
  );
  if (stagedImageEditParams) {
    sendJson(response, fileImports.get(decodePathSegment(stagedImageEditParams.importId), actor));
    return true;
  }
  const currentImageEditParams = matchApiRoute(
    FILE_IMPORT_ROUTES.getCurrentSavedImageEdit,
    method,
    url.pathname,
  );
  if (currentImageEditParams) {
    const imageEdit = fileImports.getCurrentSavedImageEdit(
      decodePathSegment(currentImageEditParams.sourceItemId),
    );
    if (!imageEdit) throw httpError(404, "Source has no current saved image edit.");
    sendJson(response, imageEditMetadata(imageEdit));
    return true;
  }
  const exactImageEditParams = matchApiRoute(
    FILE_IMPORT_ROUTES.getSavedImageEdit,
    method,
    url.pathname,
  );
  if (exactImageEditParams) {
    const imageEdit = fileImports.getSavedImageEdit(
      decodePathSegment(exactImageEditParams.sourceRevisionId),
    );
    if (!imageEdit) throw httpError(404, "Unknown saved image edit.");
    sendJson(response, imageEditMetadata(imageEdit));
    return true;
  }
  const imageEditDocumentParams = matchApiRoute(
    FILE_IMPORT_ROUTES.getSavedImageEditDocument,
    method === "HEAD" ? "GET" : method,
    url.pathname,
  );
  if ((method === "GET" || method === "HEAD") && imageEditDocumentParams) {
    const document = fileImports.getSavedImageEditDocument(
      decodePathSegment(imageEditDocumentParams.sourceRevisionId),
    );
    const metadata = await stat(document.path);
    response.writeHead(200, {
      "content-type": document.imageEdit.editDocumentMediaType,
      "content-length": String(metadata.size),
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    });
    if (method === "HEAD") response.end();
    else await pipeline(createReadStream(document.path), response);
    return true;
  }
  if (matchApiRoute(FILE_IMPORT_ROUTES.listFileImports, method, url.pathname)) {
    sendJson(response, fileImports.list(actor));
    return true;
  }
  if (matchApiRoute(FILE_IMPORT_ROUTES.createFileImport, method, url.pathname)) {
    const body = await readRouteJson(FILE_IMPORT_ROUTES.createFileImport, request, 2 * 1024 * 1024);
    const created = await fileImports.create(body, actor);
    sendJson(response, created, created.idempotentReplay ? 200 : 201);
    return true;
  }
  const contentParams = matchApiRoute(
    FILE_IMPORT_ROUTES.uploadFileImportContent,
    method,
    url.pathname,
  );
  if (contentParams) {
    const importId = decodePathSegment(contentParams.importId);
    const fileId = decodePathSegment(contentParams.fileId);
    const view = fileImports.get(importId, actor);
    const part = view.parts.find((candidate) => candidate.id === fileId);
    if (!part) throw httpError(404, "Unknown file import part.");
    const range = parseContentRange(
      singleHeader(request.headers["content-range"]),
      part.expectedSizeBytes,
    );
    const contentLength = Number(singleHeader(request.headers["content-length"]));
    const capability = singleHeader(request.headers["x-agent-canvas-upload-capability"]);
    if (!capability) throw httpError(403, "Upload capability is required.");
    sendJson(
      response,
      await fileImports.putContent({
        importId,
        fileId,
        actor,
        capability,
        range,
        contentLength,
        stream: request,
      }),
    );
    return true;
  }
  const finalizeParams = matchApiRoute(FILE_IMPORT_ROUTES.finalizeFileImport, method, url.pathname);
  if (finalizeParams) {
    sendJson(
      response,
      await fileImports.finalize(decodePathSegment(finalizeParams.importId), actor),
    );
    return true;
  }
  const retryParams = matchApiRoute(FILE_IMPORT_ROUTES.retryFileImport, method, url.pathname);
  if (retryParams) {
    sendJson(response, await fileImports.retry(decodePathSegment(retryParams.importId), actor));
    return true;
  }
  const pauseParams = matchApiRoute(FILE_IMPORT_ROUTES.pauseFileImport, method, url.pathname);
  if (pauseParams) {
    sendJson(response, await fileImports.pause(decodePathSegment(pauseParams.importId), actor));
    return true;
  }
  const getImportParams = matchApiRoute(FILE_IMPORT_ROUTES.getFileImport, method, url.pathname);
  if (getImportParams) {
    sendJson(response, fileImports.get(decodePathSegment(getImportParams.importId), actor));
    return true;
  }
  const cancelParams = matchApiRoute(FILE_IMPORT_ROUTES.cancelFileImport, method, url.pathname);
  if (cancelParams) {
    sendJson(response, await fileImports.cancel(decodePathSegment(cancelParams.importId), actor));
    return true;
  }
  throw httpError(405, "Unsupported file import operation.");
}

function actorFromRequest(request: IncomingMessage): FileImportActor {
  const signedHostId = singleHeader(request.headers["x-agent-canvas-host-id"]);
  if (signedHostId) return { kind: "system", id: signedHostId };
  return {
    kind: "user",
    id: singleHeader(request.headers["x-agent-canvas-actor-id"]) || "control-app",
  };
}

function singleHeader(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function decodePathSegment(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw httpError(400, "Invalid encoded file import identifier.");
  }
}

function imageEditMetadata(imageEdit: NonNullable<ReturnType<FileImports["getSavedImageEdit"]>>) {
  return {
    imageEdit,
    contentUrl: `/api/source-revisions/${encodeURIComponent(imageEdit.sourceRevisionId)}/image-edit/document`,
  };
}
