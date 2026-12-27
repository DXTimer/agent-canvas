import type {
  SourceDerivationView,
  SourceDerivedResourceRecord,
  SourceRevisionResourceRecord,
} from "@agent-canvas/shared";
import { sourceDerivedResourceContentUrl, sourceRevisionResourceContentUrl } from "./resource-urls";
import { CORE_DERIVED_RESOURCE_ROLES } from "./roles";
import type { FilePreviewResource, FilePreviewSource } from "./types";

const RASTER_IMAGE_TYPES = new Set([
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const ACTIVE_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/xml",
  "text/xml",
]);
const AUDIO_TYPES = new Set([
  "audio/aac",
  "audio/flac",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
]);
const VIDEO_TYPES = new Set(["video/mp4", "video/ogg", "video/webm"]);

export function collectPreviewResources(source: FilePreviewSource): FilePreviewResource[] {
  const revisionResources = source.resources
    .filter((resource) => resource.availability === "managed" && Boolean(resource.blobSha256))
    .map(revisionResource);
  const derivedResources = (source.derivations ?? [])
    .filter((view) => view.derivation.state === "completed")
    .flatMap((view) => view.resources.map((resource) => derivedResource(resource, view)));
  return [...revisionResources, ...derivedResources];
}

export function primaryPreviewResource(resources: FilePreviewResource[]) {
  return (
    resources
      .filter((resource) => resource.kind === "revision" && resource.role === "primary")
      .sort(resourceOrder)[0] ??
    resources.filter((resource) => resource.kind === "revision").sort(resourceOrder)[0]
  );
}

export function resourcesWithRoles(
  resources: FilePreviewResource[],
  roles: readonly string[],
  predicate: (resource: FilePreviewResource) => boolean = () => true,
) {
  const rank = new Map(roles.map((role, index) => [role, index]));
  return resources
    .filter((resource) => rank.has(normalizeRole(resource.role)) && predicate(resource))
    .sort(
      (left, right) =>
        (rank.get(normalizeRole(left.role)) ?? Number.MAX_SAFE_INTEGER) -
          (rank.get(normalizeRole(right.role)) ?? Number.MAX_SAFE_INTEGER) ||
        resourceOrder(left, right),
    );
}

export function firstResourceWithRoles(
  resources: FilePreviewResource[],
  roles: readonly string[],
  predicate?: (resource: FilePreviewResource) => boolean,
) {
  return resourcesWithRoles(resources, roles, predicate)[0];
}

export function isRasterImage(resource: FilePreviewResource) {
  return RASTER_IMAGE_TYPES.has(resource.mediaType) && resource.inlineSafe;
}

export function isTextResource(resource: FilePreviewResource) {
  return (
    resource.fetchSafe &&
    !ACTIVE_TYPES.has(resource.mediaType) &&
    (resource.mediaType.startsWith("text/") ||
      resource.mediaType === "application/json" ||
      resource.mediaType === "application/x-ndjson")
  );
}

export function isAudioResource(resource: FilePreviewResource) {
  return AUDIO_TYPES.has(resource.mediaType) && resource.inlineSafe;
}

export function isVideoResource(resource: FilePreviewResource) {
  return VIDEO_TYPES.has(resource.mediaType) && resource.inlineSafe;
}

export function normalizeMediaType(value: string | undefined) {
  if (!value) return undefined;
  const normalized = value.split(";", 1)[0]!.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(normalized)
    ? normalized
    : undefined;
}

export function normalizeRole(value: string) {
  return value.trim().toLowerCase().replaceAll("-", "_");
}

export function completedDerivations(derivations: SourceDerivationView[] | undefined) {
  return (derivations ?? []).filter((view) => view.derivation.state === "completed");
}

function revisionResource(resource: SourceRevisionResourceRecord): FilePreviewResource {
  const declared = normalizeMediaType(resource.declaredMediaType);
  const detected = normalizeMediaType(resource.detectedMediaType);
  const mediaType = detected ?? declared ?? "application/octet-stream";
  const mismatch = Boolean(declared && detected && declared !== detected);
  return {
    id: resource.id,
    kind: "revision",
    role: normalizeRole(resource.role),
    fileName: resource.fileName,
    relativePath: resource.relativePath,
    mediaType,
    declaredMediaType: declared,
    detectedMediaType: detected,
    mediaTypeMismatch: mismatch,
    sizeBytes: resource.sizeBytes,
    ordinal: resource.ordinal,
    contentUrl: sourceRevisionResourceContentUrl(resource.id),
    inlineSafe: !mismatch && inlineMediaType(mediaType),
    fetchSafe: !ACTIVE_TYPES.has(mediaType),
  };
}

function derivedResource(
  resource: SourceDerivedResourceRecord,
  view: SourceDerivationView,
): FilePreviewResource {
  const mediaType = normalizeMediaType(resource.mediaType) ?? "application/octet-stream";
  return {
    id: resource.id,
    kind: "derived",
    role: normalizeRole(resource.role),
    fileName: resource.fileName,
    mediaType,
    declaredMediaType: mediaType,
    detectedMediaType: mediaType,
    mediaTypeMismatch: false,
    sizeBytes: resource.sizeBytes,
    ordinal: resource.ordinal,
    sourceDerivationId: view.derivation.id,
    processor: view.derivation.processor,
    processorVersion: view.derivation.processorVersion,
    contentUrl: sourceDerivedResourceContentUrl(resource.id),
    inlineSafe: inlineMediaType(mediaType),
    fetchSafe: !ACTIVE_TYPES.has(mediaType),
  };
}

export function isCoreDerivedRole(
  resource: FilePreviewResource,
  role: keyof typeof CORE_DERIVED_RESOURCE_ROLES,
) {
  return resource.role === CORE_DERIVED_RESOURCE_ROLES[role];
}

export function isProcessorOutput(
  resource: FilePreviewResource,
  processor: string,
  role?: keyof typeof CORE_DERIVED_RESOURCE_ROLES,
) {
  return (
    resource.kind === "derived" &&
    resource.processor === processor &&
    (role === undefined || isCoreDerivedRole(resource, role))
  );
}

function inlineMediaType(mediaType: string) {
  return (
    RASTER_IMAGE_TYPES.has(mediaType) ||
    AUDIO_TYPES.has(mediaType) ||
    VIDEO_TYPES.has(mediaType) ||
    mediaType === "text/plain" ||
    mediaType === "text/csv" ||
    mediaType === "text/tab-separated-values"
  );
}

function resourceOrder(left: FilePreviewResource, right: FilePreviewResource) {
  return left.ordinal - right.ordinal || left.id.localeCompare(right.id);
}
