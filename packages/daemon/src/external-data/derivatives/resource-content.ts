import { createReadStream } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { httpError } from "../../http";
import type { ExternalDataAuditRecorder } from "../audit";
import type { ExternalDataDatabase } from "../database";
import type { ReturnTypeOfContentStore } from "../types";
import { resourceServingHeaders } from "./serving";

export type ResolvedResourceContent = {
  resourceKind: "source_revision_resource" | "source_derived_resource";
  resourceId: string;
  sourceRevisionId: string;
  blobSha256: string;
  fileName: string;
  declaredMediaType?: string;
  detectedMediaType?: string;
  sizeBytes: number;
};

export async function handleResourceContentRoute({
  request,
  response,
  url,
  db,
  contentStore,
  authorize,
  recordAudit,
  allowedOrigins,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  db: ExternalDataDatabase;
  contentStore: ReturnTypeOfContentStore;
  authorize: (blobSha256: string) => void;
  recordAudit?: ExternalDataAuditRecorder;
  allowedOrigins: string[];
}) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const resource = resolveResourceContent(db, url.pathname);
  if (!resource) return false;
  authorize(resource.blobSha256);
  const blob = contentStore.get(resource.blobSha256);
  if (
    !blob ||
    blob.sizeBytes !== resource.sizeBytes ||
    !(await contentStore.verify(resource.blobSha256))
  ) {
    throw httpError(404, "Resource content is unavailable.");
  }
  const origin = singleHeader(request.headers.origin);
  if (origin && !allowedOrigins.includes(origin)) {
    throw httpError(403, "Resource content requires an approved browser origin.");
  }
  const range =
    request.method === "GET" ? parseByteRange(request.headers.range, blob.sizeBytes) : undefined;
  const presentation = resourceServingHeaders({
    fileName: resource.fileName,
    declaredMediaType: resource.declaredMediaType,
    detectedMediaType: resource.detectedMediaType,
  });
  response.writeHead(range ? 206 : 200, {
    ...presentation,
    "content-length": String(range ? range.end - range.start + 1 : blob.sizeBytes),
    ...(range ? { "content-range": `bytes ${range.start}-${range.end}/${blob.sizeBytes}` } : {}),
    "accept-ranges": "bytes",
    etag: `"sha256:${blob.sha256}"`,
    "cache-control": "private, immutable",
    ...(origin ? { "access-control-allow-origin": origin, vary: "Origin" } : {}),
  });
  const deliveredBytes =
    request.method === "HEAD" ? 0 : range ? range.end - range.start + 1 : blob.sizeBytes;
  const audit = (outcome: "succeeded" | "failed", errorCode?: string) =>
    recordAudit?.({
      action: request.method === "HEAD" ? "resource.stat" : "resource.download",
      actorKind: "system",
      sourceRevisionId: resource.sourceRevisionId,
      bytes: deliveredBytes,
      outcome,
      detail: {
        resourceKind: resource.resourceKind,
        resourceId: resource.resourceId,
        blobSha256: resource.blobSha256,
        ranged: Boolean(range),
        errorCode,
      },
    });
  if (request.method === "HEAD") {
    response.end();
    audit("succeeded");
    return true;
  }
  contentStore.touch(blob.sha256);
  try {
    await pipeline(createReadStream(contentStore.blobPath(blob.sha256), range), response);
    audit("succeeded");
  } catch (error) {
    audit("failed", error instanceof Error ? error.name : "unknown");
    throw error;
  }
  return true;
}

export function resolveResourceContent(
  db: ExternalDataDatabase,
  pathname: string,
): ResolvedResourceContent | undefined {
  const sourceMatch = pathname.match(/^\/api\/source-revision-resources\/([^/]+)\/content$/);
  if (sourceMatch) {
    const id = decodeResourceId(sourceMatch[1]!);
    if (id === undefined) return undefined;
    const row = db
      .prepare(
        `
          SELECT resource.id, resource.source_revision_id, resource.blob_sha256,
            resource.file_name, resource.declared_media_type, resource.detected_media_type,
            resource.size_bytes
          FROM source_revision_resources resource
          WHERE resource.id = ?
            AND resource.blob_sha256 IS NOT NULL
            AND resource.availability = 'managed'
        `,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row
      ? {
          resourceKind: "source_revision_resource",
          resourceId: String(row.id),
          sourceRevisionId: String(row.source_revision_id),
          blobSha256: String(row.blob_sha256),
          fileName: String(row.file_name),
          declaredMediaType: optionalString(row.declared_media_type),
          detectedMediaType: optionalString(row.detected_media_type),
          sizeBytes: Number(row.size_bytes),
        }
      : undefined;
  }
  const derivedMatch = pathname.match(/^\/api\/source-derived-resources\/([^/]+)\/content$/);
  if (!derivedMatch) return undefined;
  const id = decodeResourceId(derivedMatch[1]!);
  if (id === undefined) return undefined;
  const row = db
    .prepare(
      `
        SELECT resource.id, derivation.source_revision_id, resource.blob_sha256,
          resource.file_name, resource.media_type, resource.size_bytes
        FROM source_derived_resources resource
        JOIN source_derivations derivation
          ON derivation.id = resource.source_derivation_id
        WHERE resource.id = ?
          AND derivation.state = 'completed'
      `,
    )
    .get(id) as Record<string, unknown> | undefined;
  return row
    ? {
        resourceKind: "source_derived_resource",
        resourceId: String(row.id),
        sourceRevisionId: String(row.source_revision_id),
        blobSha256: String(row.blob_sha256),
        fileName: String(row.file_name),
        declaredMediaType: String(row.media_type),
        detectedMediaType: String(row.media_type),
        sizeBytes: Number(row.size_bytes),
      }
    : undefined;
}

function parseByteRange(value: string | undefined, size: number) {
  if (!value) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) throw httpError(416, "Unsupported byte range.");
  let start: number;
  let end: number;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isInteger(suffix) || suffix <= 0) throw httpError(416, "Invalid byte range.");
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
  }
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start > end ||
    start >= size
  ) {
    throw httpError(416, "Byte range is not satisfiable.");
  }
  return { start, end: Math.min(end, size - 1) };
}

function singleHeader(value: string | string[] | undefined) {
  return typeof value === "string" ? value : "";
}

function optionalString(value: unknown) {
  return value === null || value === undefined ? undefined : String(value);
}

function decodeResourceId(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    // Treat malformed path encoding as an unresolvable resource instead of
    // leaking a URI parser exception through the HTTP boundary.
    return undefined;
  }
}
