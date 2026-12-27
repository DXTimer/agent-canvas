import type { RequestSourceDerivationRequest, SourceDerivationView } from "@agent-canvas/shared";
import {
  collectPreviewResources,
  firstResourceWithRoles,
  isAudioResource,
  isRasterImage,
  isProcessorOutput,
  isTextResource,
  isVideoResource,
  normalizeMediaType,
  primaryPreviewResource,
} from "./resources";
import { CORE_DERIVATIVE_PROCESSORS } from "./roles";
import type {
  FileDownloadFallback,
  FilePreviewAccessibility,
  FilePreviewBuildOptions,
  FilePreviewEnhancement,
  FilePreviewFamily,
  FilePreviewModel,
  FilePreviewResource,
  FilePreviewSource,
} from "./types";

const ARCHIVE_MEDIA_TYPES = new Set([
  "application/zip",
  "application/x-7z-compressed",
  "application/x-rar-compressed",
  "application/x-tar",
  "application/gzip",
]);

const IMAGE_PREVIEW_DIMENSIONS = [640, 1280, 2560] as const;

export function buildFilePreviewModel(
  source: FilePreviewSource,
  options: FilePreviewBuildOptions = {},
): FilePreviewModel {
  const resources = collectPreviewResources(source);
  const primary = primaryPreviewResource(resources);
  const family = filePreviewFamily(source, primary);
  const fileName = displayName(source, primary);
  const mediaType = primary?.mediaType ?? "application/octet-stream";
  const sizeBytes =
    primary?.sizeBytes ?? source.resources.reduce((sum, item) => sum + item.sizeBytes, 0);
  const download = downloadFallback(primary, fileName, mediaType, sizeBytes);
  const accessibility = previewAccessibility(fileName, family);
  const recommendedDerivations = recommendedPreviewDerivations(family, primary, resources);
  const recommendedDerivation = recommendedDerivations[0];
  const derivedAvailable = relevantDerivedAvailable(family, resources);
  const nativeReady = nativePreviewReady(family, primary);
  const enhancement = previewEnhancement({
    derivations: source.derivations,
    derivedAvailable,
    nativeReady,
    operation: options.operation,
    canRegenerate: recommendedDerivations.length > 0,
  });
  const common = {
    fileName,
    mediaType,
    sizeBytes,
    primary,
    download,
    accessibility,
    enhancement,
    recommendedDerivation,
    recommendedDerivations,
  };

  switch (family) {
    case "image": {
      const image =
        resources.find(
          (resource) =>
            isRasterImage(resource) &&
            (isProcessorOutput(resource, "raster-thumbnail", "preview") ||
              isProcessorOutput(resource, "svg-safe-preview", "preview")),
        ) ?? (primary && isRasterImage(primary) ? primary : undefined);
      return {
        ...common,
        family,
        image,
        alt: `Preview of ${accessibleText(fileName)}`,
        requiresSanitizedDerivative: primary?.mediaType === "image/svg+xml",
        metadata: resources.find(
          (resource) =>
            isProcessorOutput(resource, "raster-metadata", "metadata") &&
            isStructuredResource(resource),
        ),
      };
    }
    case "text":
      return {
        ...common,
        family,
        text:
          resources.find(
            (resource) =>
              isProcessorOutput(resource, "bounded-text-preview", "extractedText") &&
              isTextResource(resource),
          ) ?? (primary && isTextResource(primary) ? primary : undefined),
        syntaxHint: syntaxHint(fileName),
        markdown: primary?.mediaType === "text/markdown" || /\.mdx?$/i.test(fileName),
      };
    case "json":
      return {
        ...common,
        family,
        data:
          resources.find(
            (resource) =>
              isProcessorOutput(resource, "structured-table-sample", "preview") &&
              isStructuredResource(resource),
          ) ?? (primary?.fetchSafe ? primary : undefined),
      };
    case "csv":
      return {
        ...common,
        family,
        data:
          resources.find(
            (resource) =>
              isProcessorOutput(resource, "structured-table-sample", "preview") &&
              isStructuredResource(resource),
          ) ?? (primary?.fetchSafe ? primary : undefined),
        delimiter:
          primary?.mediaType === "text/tab-separated-values" || /\.tsv$/i.test(fileName)
            ? "\t"
            : ",",
      };
    case "pdf":
      return {
        ...common,
        family,
        pages: resources
          .filter(
            (resource) =>
              isProcessorOutput(resource, "pdf-page-preview", "preview") && isRasterImage(resource),
          )
          .sort((left, right) => left.ordinal - right.ordinal),
        extractedText: resources.find(
          (resource) =>
            isProcessorOutput(resource, "pdf-safe-preview", "extractedText") &&
            isTextResource(resource),
        ),
        metadata: resources.find(
          (resource) =>
            isProcessorOutput(resource, "pdf-safe-preview", "metadata") &&
            isStructuredResource(resource),
        ),
        isolatedViewerRequired: true,
      };
    case "office":
      return {
        ...common,
        family,
        officeKind: officeKind(fileName, primary?.declaredMediaType ?? mediaType),
        pdfPreview: resources.find(
          (resource) =>
            isProcessorOutput(resource, "office-safe-preview", "preview") &&
            resource.mediaType === "application/pdf",
        ),
        extractedText: resources.find(
          (resource) => resource.kind === "derived" && isTextResource(resource),
        ),
        grid: resources.find(
          (resource) =>
            isProcessorOutput(resource, "office-safe-preview", "table") &&
            resource.mediaType === "text/csv",
        ),
        isolatedViewerRequired: true,
      };
    case "audio":
      return {
        ...common,
        family,
        audio: primary && isAudioResource(primary) ? primary : undefined,
        metadata: resources.find(
          (resource) =>
            isProcessorOutput(resource, "media-metadata", "metadata") &&
            isStructuredResource(resource),
        ),
        waveform:
          resources.find(
            (resource) =>
              isProcessorOutput(resource, "media-waveform", "preview") &&
              isStructuredResource(resource),
          ) ?? firstResourceWithRoles(resources, ["waveform", "preview"], isRasterImage),
        transcript: firstResourceWithRoles(
          resources,
          ["transcript", "extracted_text"],
          isTextResource,
        ),
      };
    case "video":
      return {
        ...common,
        family,
        video: primary && isVideoResource(primary) ? primary : undefined,
        metadata: resources.find(
          (resource) =>
            isProcessorOutput(resource, "media-metadata", "metadata") &&
            isStructuredResource(resource),
        ),
        poster: resources.find(
          (resource) =>
            isProcessorOutput(resource, "media-poster", "preview") && isRasterImage(resource),
        ),
        transcript: firstResourceWithRoles(
          resources,
          ["transcript", "extracted_text"],
          isTextResource,
        ),
      };
    case "directory":
      return {
        ...common,
        family,
        manifest:
          resources.find(
            (resource) =>
              isProcessorOutput(resource, "directory-manifest", "metadata") &&
              isStructuredResource(resource),
          ) ?? (primary && isStructuredResource(primary) ? primary : undefined),
        entries: resources
          .filter((resource) => resource.kind === "revision" && resource.role !== "primary")
          .map((resource) => ({
            path: resource.relativePath ?? resource.fileName,
            fileName: resource.fileName,
            mediaType: resource.mediaType,
            sizeBytes: resource.sizeBytes,
            resource,
          }))
          .sort((left, right) => left.path.localeCompare(right.path)),
      };
    case "archive":
      return {
        ...common,
        family,
        inventory: resources.find(
          (resource) =>
            isProcessorOutput(resource, "archive-inventory", "metadata") &&
            isStructuredResource(resource),
        ),
        automaticExtractionAllowed: false,
      };
    case "unknown":
      return {
        ...common,
        family,
        metadata: resources.find(
          (resource) =>
            isProcessorOutput(resource, "generic-metadata", "metadata") &&
            isStructuredResource(resource),
        ),
        reason: unknownReason(primary),
      };
  }
}

export function filePreviewFamily(
  source: Pick<FilePreviewSource, "sourceKind" | "resources">,
  primary?: FilePreviewResource,
): FilePreviewFamily {
  if (source.sourceKind === "directory") return "directory";
  const fileName = primary?.fileName ?? source.resources[0]?.fileName ?? "";
  const mediaType =
    primary?.mediaType ??
    normalizeMediaType(
      source.resources[0]?.detectedMediaType ?? source.resources[0]?.declaredMediaType,
    ) ??
    "application/octet-stream";
  if (mediaType === "application/pdf" || /\.pdf$/i.test(fileName)) return "pdf";
  if (
    isOfficeFile(fileName, mediaType) ||
    isOfficeFile(fileName, primary?.declaredMediaType ?? "")
  ) {
    return "office";
  }
  if (ARCHIVE_MEDIA_TYPES.has(mediaType) || /\.(?:zip|tar|tgz|gz|7z|rar)$/i.test(fileName)) {
    return "archive";
  }
  if (mediaType.startsWith("image/")) return "image";
  if (mediaType.startsWith("audio/")) return "audio";
  if (mediaType.startsWith("video/")) return "video";
  if (
    mediaType === "text/csv" ||
    mediaType === "text/tab-separated-values" ||
    /\.(?:csv|tsv)$/i.test(fileName)
  ) {
    return "csv";
  }
  if (
    mediaType === "application/json" ||
    mediaType === "application/x-ndjson" ||
    /\.(?:json|jsonl|ndjson)$/i.test(fileName)
  ) {
    return "json";
  }
  if (
    !["text/html", "application/xhtml+xml", "application/xml", "text/xml"].includes(mediaType) &&
    (mediaType.startsWith("text/") ||
      /\.(?:txt|md|mdx|js|jsx|ts|tsx|css|py|rs|go|java|c|cc|cpp|h|hpp|sh|sql|yaml|yml)$/i.test(
        fileName,
      ))
  ) {
    return "text";
  }
  return "unknown";
}

export function recommendedPreviewDerivations(
  family: FilePreviewFamily,
  primary?: FilePreviewResource,
  resources: FilePreviewResource[] = [],
): RequestSourceDerivationRequest[] {
  if (!primary) return [];
  switch (family) {
    case "image":
      return primary?.mediaType === "image/svg+xml"
        ? imagePreviewDerivationRequests(CORE_DERIVATIVE_PROCESSORS.svgSafePreview)
        : [
            ...imagePreviewDerivationRequests(CORE_DERIVATIVE_PROCESSORS.rasterThumbnail),
            derivationRequest(CORE_DERIVATIVE_PROCESSORS.rasterMetadata),
          ];
    case "text":
      return [derivationRequest(CORE_DERIVATIVE_PROCESSORS.boundedTextPreview)];
    case "json":
    case "csv":
      return [
        derivationRequest(CORE_DERIVATIVE_PROCESSORS.structuredTableSample),
        derivationRequest(CORE_DERIVATIVE_PROCESSORS.boundedTextPreview),
      ];
    case "pdf":
      return [
        derivationRequest(CORE_DERIVATIVE_PROCESSORS.pdfPagePreview),
        derivationRequest(CORE_DERIVATIVE_PROCESSORS.pdfSafePreview),
      ];
    case "office":
      return [derivationRequest(CORE_DERIVATIVE_PROCESSORS.officeSafePreview)];
    case "audio":
      return [
        derivationRequest(CORE_DERIVATIVE_PROCESSORS.mediaWaveform),
        derivationRequest(CORE_DERIVATIVE_PROCESSORS.mediaMetadata),
      ];
    case "video":
      return [
        derivationRequest(CORE_DERIVATIVE_PROCESSORS.mediaPoster),
        derivationRequest(CORE_DERIVATIVE_PROCESSORS.mediaMetadata),
      ];
    case "directory":
      return [
        derivationRequest(CORE_DERIVATIVE_PROCESSORS.directoryManifest),
        ...(resources.some(
          (resource) =>
            resource.kind === "revision" && resource.role !== "primary" && isRasterImage(resource),
        )
          ? [derivationRequest(CORE_DERIVATIVE_PROCESSORS.directoryContactSheet)]
          : []),
      ];
    case "archive":
      return [derivationRequest(CORE_DERIVATIVE_PROCESSORS.archiveInventory)];
    case "unknown":
      return [derivationRequest(CORE_DERIVATIVE_PROCESSORS.genericMetadata)];
  }
}

function previewEnhancement({
  derivations,
  derivedAvailable,
  nativeReady,
  operation,
  canRegenerate,
}: {
  derivations: SourceDerivationView[] | undefined;
  derivedAvailable: boolean;
  nativeReady: boolean;
  operation: FilePreviewBuildOptions["operation"];
  canRegenerate: boolean;
}): FilePreviewEnhancement {
  if (derivedAvailable) {
    return {
      phase: "ready",
      message: "A derived preview is ready.",
      canRegenerate,
    };
  }
  const running = (derivations ?? []).find((view) =>
    ["queued", "running"].includes(view.derivation.state),
  );
  if (running) {
    const regenerating = operation === "regenerate";
    return {
      phase: regenerating ? "regenerating" : "loading",
      message: regenerating ? "Regenerating preview…" : "Preparing preview…",
      canRegenerate: false,
    };
  }
  const failed = (derivations ?? []).find((view) =>
    ["failed", "cancelled", "quarantined"].includes(view.derivation.state),
  );
  if (failed) {
    const retryable = failed.derivation.state === "failed" && canRegenerate;
    return {
      phase: "failed",
      message:
        failed.derivation.state === "quarantined"
          ? "The preview was quarantined; the original remains available."
          : "Preview generation failed; the original remains available.",
      canRegenerate: retryable,
      errorCode: failed.derivation.errorCode,
    };
  }
  if (nativeReady) {
    return {
      phase: "ready",
      message: "The original can be previewed safely.",
      canRegenerate,
    };
  }
  return {
    phase: "unavailable",
    message: "No safe preview is available; the original can still be downloaded.",
    canRegenerate,
  };
}

function nativePreviewReady(family: FilePreviewFamily, primary?: FilePreviewResource) {
  if (!primary) return false;
  if (family === "image") return isRasterImage(primary);
  if (family === "audio") return isAudioResource(primary);
  if (family === "video") return isVideoResource(primary);
  return ["text", "json", "csv"].includes(family) && primary.fetchSafe;
}

function relevantDerivedAvailable(family: FilePreviewFamily, resources: FilePreviewResource[]) {
  const derived = resources.filter((resource) => resource.kind === "derived");
  switch (family) {
    case "image":
      return Boolean(
        derived.find(
          (resource) =>
            isRasterImage(resource) &&
            (isProcessorOutput(resource, "raster-thumbnail", "preview") ||
              isProcessorOutput(resource, "svg-safe-preview", "preview")),
        ),
      );
    case "text":
      return Boolean(
        derived.find(
          (resource) =>
            isProcessorOutput(resource, "bounded-text-preview", "extractedText") &&
            isTextResource(resource),
        ),
      );
    case "json":
    case "csv":
      return Boolean(
        derived.find(
          (resource) =>
            isProcessorOutput(resource, "structured-table-sample", "preview") &&
            isStructuredResource(resource),
        ),
      );
    case "pdf":
      return Boolean(
        derived.find(
          (resource) =>
            (isProcessorOutput(resource, "pdf-page-preview", "preview") &&
              isRasterImage(resource)) ||
            (isProcessorOutput(resource, "pdf-safe-preview", "extractedText") &&
              isTextResource(resource)),
        ),
      );
    case "office":
      return Boolean(
        derived.find(
          (resource) =>
            isProcessorOutput(resource, "office-safe-preview", "preview") &&
            resource.mediaType === "application/pdf",
        ),
      );
    case "audio":
      return Boolean(
        derived.find(
          (resource) =>
            isProcessorOutput(resource, "media-metadata", "metadata") &&
            isStructuredResource(resource),
        ),
      );
    case "video":
      return Boolean(
        derived.find(
          (resource) =>
            (isProcessorOutput(resource, "media-poster", "preview") && isRasterImage(resource)) ||
            (isProcessorOutput(resource, "media-metadata", "metadata") &&
              isStructuredResource(resource)),
        ),
      );
    case "directory":
      return Boolean(
        derived.find(
          (resource) =>
            isProcessorOutput(resource, "directory-manifest", "metadata") &&
            isStructuredResource(resource),
        ),
      );
    case "archive":
      return Boolean(
        derived.find(
          (resource) =>
            isProcessorOutput(resource, "archive-inventory", "metadata") &&
            isStructuredResource(resource),
        ),
      );
    case "unknown":
      return Boolean(
        derived.find(
          (resource) =>
            isProcessorOutput(resource, "generic-metadata", "metadata") &&
            isStructuredResource(resource),
        ),
      );
  }
}

function displayName(source: FilePreviewSource, primary?: FilePreviewResource) {
  return safeFileName(primary?.fileName ?? source.title ?? source.resources[0]?.fileName ?? "file");
}

function downloadFallback(
  primary: FilePreviewResource | undefined,
  fileName: string,
  mediaType: string,
  sizeBytes: number,
): FileDownloadFallback {
  return {
    enabled: Boolean(primary),
    ...(primary ? { href: primary.contentUrl } : {}),
    fileName,
    mediaType,
    sizeBytes,
    ariaLabel: `Download ${accessibleText(fileName)}`,
    ...(!primary ? { reason: "Managed source bytes are unavailable." } : {}),
  };
}

function previewAccessibility(
  fileName: string,
  family: FilePreviewFamily,
): FilePreviewAccessibility {
  const name = accessibleText(fileName);
  return {
    regionLabel: `${familyLabel(family)} preview for ${name}`,
    downloadLabel: `Download ${name}`,
    regenerateLabel: `Regenerate preview for ${name}`,
    statusLabel: `Preview status for ${name}`,
  };
}

function familyLabel(family: FilePreviewFamily) {
  if (family === "json") return "JSON";
  if (family === "csv") return "table";
  if (family === "pdf") return "PDF";
  return family;
}

function derivationRequest(
  identity: (typeof CORE_DERIVATIVE_PROCESSORS)[keyof typeof CORE_DERIVATIVE_PROCESSORS],
  configuration?: Record<string, unknown>,
): RequestSourceDerivationRequest {
  return {
    ...identity,
    durability: "cache",
    ...(configuration ? { configuration } : {}),
  };
}

function imagePreviewDerivationRequests(
  identity: (typeof CORE_DERIVATIVE_PROCESSORS)[keyof typeof CORE_DERIVATIVE_PROCESSORS],
) {
  return IMAGE_PREVIEW_DIMENSIONS.map((maximumDimension) =>
    derivationRequest(identity, { maximumDimension }),
  );
}

function isOfficeFile(fileName: string, mediaType: string) {
  return (
    mediaType.includes("officedocument") ||
    mediaType.includes("msword") ||
    mediaType.includes("ms-excel") ||
    mediaType.includes("ms-powerpoint") ||
    mediaType === "application/vnd.oasis.opendocument.text" ||
    mediaType === "application/vnd.oasis.opendocument.spreadsheet" ||
    mediaType === "application/vnd.oasis.opendocument.presentation" ||
    /\.(?:docx?|xlsx?|pptx?|odt|ods|odp)$/i.test(fileName)
  );
}

function officeKind(fileName: string, mediaType: string) {
  if (
    mediaType.includes("spreadsheet") ||
    mediaType.includes("ms-excel") ||
    /\.(?:xlsx?|ods)$/i.test(fileName)
  ) {
    return "spreadsheet" as const;
  }
  if (
    mediaType.includes("presentation") ||
    mediaType.includes("ms-powerpoint") ||
    /\.(?:pptx?|odp)$/i.test(fileName)
  ) {
    return "presentation" as const;
  }
  return "document" as const;
}

function isStructuredResource(resource: FilePreviewResource) {
  return (
    resource.fetchSafe &&
    (resource.mediaType === "application/json" ||
      resource.mediaType === "application/x-ndjson" ||
      resource.mediaType.startsWith("text/"))
  );
}

function syntaxHint(fileName: string) {
  const extension = /\.([a-z0-9]+)$/i.exec(fileName)?.[1]?.toLowerCase();
  return extension && extension !== "txt" ? extension : undefined;
}

function unknownReason(primary: FilePreviewResource | undefined) {
  if (!primary) return "Managed source bytes are unavailable.";
  if (
    ["text/html", "application/xhtml+xml", "image/svg+xml", "application/xml", "text/xml"].includes(
      primary.mediaType,
    )
  ) {
    return "Active content is download-only until a safe derivative is available.";
  }
  if (primary.mediaTypeMismatch) {
    return "Declared and detected media types differ, so inline rendering is disabled.";
  }
  return "This file type has no registered safe preview.";
}

export function safeFileName(value: string) {
  const leaf = value.split(/[\\/]/).pop() ?? "file";
  const normalized = leaf
    .normalize("NFC")
    .replace(/[\0-\x1f\x7f]/g, "_")
    .trim()
    .slice(0, 255);
  return normalized || "file";
}

function accessibleText(value: string) {
  return safeFileName(value).replace(/\s+/g, " ");
}
