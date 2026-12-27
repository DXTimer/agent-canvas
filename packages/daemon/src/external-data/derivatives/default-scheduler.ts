import type {
  RequestSourceDerivationRequest,
  SourceRevisionResourceRecord,
} from "@agent-canvas/shared";
import type { ExternalDataDatabase } from "../database";
import { sourceRevisionResourceFromRow } from "../records";
import type { createDerivativeService } from "./service";
import { IMAGE_PREVIEW_DIMENSIONS } from "./image-preview-tiers";

type DerivativeService = ReturnType<typeof createDerivativeService>;

type DefaultDerivativeTask = {
  sourceRevisionId: string;
  request: RequestSourceDerivationRequest;
  correlationId: string;
};

export function createDefaultDerivativeScheduler({
  db,
  derivatives,
  concurrency = 2,
}: {
  db: ExternalDataDatabase;
  derivatives: DerivativeService;
  concurrency?: number;
}) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new Error("Default derivative concurrency must be between one and 16.");
  }
  const queued = new Map<string, DefaultDerivativeTask>();
  const running = new Set<string>();
  const idleWaiters = new Set<() => void>();

  const enqueueRevision = (
    sourceRevisionId: string,
    resources: SourceRevisionResourceRecord[],
    correlationId = `default-derivative:${sourceRevisionId}`,
  ) => {
    for (const request of defaultDerivativeRequests(resources)) {
      const key = taskKey(sourceRevisionId, request);
      if (!queued.has(key) && !running.has(key)) {
        queued.set(key, {
          sourceRevisionId,
          request,
          correlationId: normalizedCorrelationId(correlationId, sourceRevisionId),
        });
      }
    }
    queueMicrotask(drain);
  };

  const reconcile = () => {
    const revisions = db
      .prepare(
        `
          SELECT DISTINCT revision.id, revision.metadata_json
          FROM source_revisions revision
          JOIN source_items item ON item.current_revision_id = revision.id
          WHERE item.state IN ('ready_on_main', 'ready_on_host', 'host_bound')
        `,
      )
      .all() as Array<{ id: unknown; metadata_json: unknown }>;
    for (const row of revisions) {
      const sourceRevisionId = String(row.id);
      const resources = (
        db
          .prepare(
            "SELECT * FROM source_revision_resources WHERE source_revision_id = ? ORDER BY ordinal, id",
          )
          .all(sourceRevisionId) as Record<string, unknown>[]
      ).map(sourceRevisionResourceFromRow);
      enqueueRevision(
        sourceRevisionId,
        resources,
        correlationIdFromMetadata(row.metadata_json, sourceRevisionId),
      );
    }
    return revisions.length;
  };

  const idle = () => {
    if (!queued.size && !running.size) return Promise.resolve();
    return new Promise<void>((resolve) => idleWaiters.add(resolve));
  };

  function drain() {
    while (running.size < concurrency && queued.size) {
      const next = queued.entries().next().value as [string, DefaultDerivativeTask] | undefined;
      if (!next) break;
      const [key, task] = next;
      queued.delete(key);
      running.add(key);
      void derivatives
        .request({
          sourceRevisionId: task.sourceRevisionId,
          ...task.request,
          correlationId: task.correlationId,
        })
        .catch(() => undefined)
        .finally(() => {
          running.delete(key);
          drain();
          resolveIdle();
        });
    }
    resolveIdle();
  }

  function resolveIdle() {
    if (queued.size || running.size) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  }

  return { enqueueRevision, reconcile, idle };
}

function correlationIdFromMetadata(value: unknown, sourceRevisionId: string) {
  try {
    const metadata = JSON.parse(String(value)) as { correlationId?: unknown };
    return normalizedCorrelationId(metadata.correlationId, sourceRevisionId);
  } catch {
    return `default-derivative:${sourceRevisionId}`;
  }
}

function normalizedCorrelationId(value: unknown, sourceRevisionId: string) {
  if (typeof value !== "string") return `default-derivative:${sourceRevisionId}`;
  const correlationId = value.trim();
  return correlationId && correlationId.length <= 300
    ? correlationId
    : `default-derivative:${sourceRevisionId}`;
}

export function defaultDerivativeRequests(
  resources: SourceRevisionResourceRecord[],
): RequestSourceDerivationRequest[] {
  const primary = resources.find((resource) => resource.role === "primary") ?? resources[0];
  if (!primary) return [];
  const mediaType = (
    primary.detectedMediaType ??
    primary.declaredMediaType ??
    "application/octet-stream"
  ).toLowerCase();
  const fileName = primary.fileName.toLowerCase();
  const requests: RequestSourceDerivationRequest[] = [request("generic-metadata")];

  if (
    mediaType === "application/vnd.agent-canvas.directory+json" ||
    resources.some((resource) => Boolean(resource.relativePath))
  ) {
    requests.push(request("directory-manifest"));
    if (resources.some(isContactSheetImage)) {
      requests.push(request("directory-contact-sheet"));
    }
  } else if (isOffice(fileName, mediaType)) {
    requests.push(request("office-safe-preview"));
  } else if (mediaType === "image/svg+xml") {
    requests.push(...imagePreviewRequests("svg-safe-preview"));
  } else if (mediaType.startsWith("image/")) {
    requests.push(request("raster-metadata"), ...imagePreviewRequests("raster-thumbnail"));
  } else if (mediaType === "application/pdf") {
    requests.push(request("pdf-safe-preview"), request("pdf-page-preview"));
  } else if (mediaType.startsWith("video/")) {
    requests.push(request("media-metadata"), request("media-poster"));
  } else if (mediaType.startsWith("audio/")) {
    requests.push(request("media-metadata"), request("media-waveform"));
  } else if (isArchive(fileName, mediaType)) {
    requests.push(request("archive-inventory"));
  } else if (isStructured(fileName, mediaType)) {
    requests.push(request("bounded-text-preview"), request("structured-table-sample"));
  } else if (mediaType.startsWith("text/") || isTextExtension(fileName)) {
    requests.push(request("bounded-text-preview"));
  }
  return requests;
}

function request(
  processor: string,
  configuration?: Record<string, unknown>,
): RequestSourceDerivationRequest {
  return {
    processor,
    processorVersion: "1",
    durability: "cache",
    ...(configuration ? { configuration } : {}),
  };
}

function imagePreviewRequests(processor: "raster-thumbnail" | "svg-safe-preview") {
  return IMAGE_PREVIEW_DIMENSIONS.map((maximumDimension) =>
    request(processor, { maximumDimension }),
  );
}

function taskKey(sourceRevisionId: string, value: RequestSourceDerivationRequest) {
  return `${sourceRevisionId}\0${value.processor}\0${value.processorVersion}\0${JSON.stringify(value.configuration ?? {})}`;
}

function isOffice(fileName: string, mediaType: string) {
  return (
    /\.(?:docx?|xlsx?|pptx?|odt|ods|odp|rtf)$/.test(fileName) ||
    mediaType.includes("officedocument") ||
    mediaType.includes("msword") ||
    mediaType.includes("ms-excel") ||
    mediaType.includes("ms-powerpoint") ||
    mediaType.includes("opendocument")
  );
}

function isArchive(fileName: string, mediaType: string) {
  return (
    /\.(?:zip|tar|tgz|tar\.gz)$/.test(fileName) ||
    mediaType === "application/zip" ||
    mediaType.includes("tar")
  );
}

function isStructured(fileName: string, mediaType: string) {
  return (
    /\.(?:json|jsonl|ndjson|csv)$/.test(fileName) ||
    ["application/json", "application/x-ndjson", "text/csv"].includes(mediaType)
  );
}

function isContactSheetImage(resource: SourceRevisionResourceRecord) {
  const mediaType = (resource.detectedMediaType ?? resource.declaredMediaType ?? "")
    .split(";", 1)[0]!
    .trim()
    .toLowerCase();
  return (
    resource.role !== "primary" &&
    resource.availability === "managed" &&
    Boolean(resource.blobSha256) &&
    ["image/avif", "image/gif", "image/jpeg", "image/png", "image/webp"].includes(mediaType)
  );
}

function isTextExtension(fileName: string) {
  return /\.(?:txt|md|mdx|ts|tsx|js|jsx|css|py|rs|go|java|c|cc|cpp|h|hpp|sh|sql|ya?ml)$/.test(
    fileName,
  );
}
