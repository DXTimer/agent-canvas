// Pure, dependency-free helpers shared between service.ts (the generic
// file-import domain) and image-edit-service.ts (the saved-image-edit
// domain). Living here — rather than being exported from either domain
// file — keeps the module graph a DAG: both domain files import from this
// leaf module, but never from each other's runtime exports, so
// service.ts's factory can construct the image-edit service internally
// without a circular import.
import { createHash } from "node:crypto";
import type { FileImportRecord } from "@agent-canvas/shared";
import { rasterDimensions } from "../raster-dimensions";
import { canonicalJson } from "./validation";
import type { FileImportActor } from "./service";

export function protocolError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

export function requiredStagingId(value: string | undefined, label: string) {
  if (!value) throw protocolError(409, `Missing ${label}.`);
  return value;
}

export function inspectRasterDimensions(prefix: Uint8Array) {
  try {
    const dimensions = rasterDimensions(prefix);
    return dimensions.width > 0 && dimensions.height > 0 ? dimensions : undefined;
  } catch {
    return undefined;
  }
}

export function hashManifest(
  resources: Array<{
    blobSha256: string;
    role: "primary" | "attachment";
    fileName: string;
    relativePath?: string;
    declaredMediaType?: string;
    detectedMediaType: string;
    sizeBytes: number;
  }>,
) {
  return createHash("sha256")
    .update(
      canonicalJson(
        resources.map((resource, ordinal) => ({
          ordinal,
          blobSha256: resource.blobSha256,
          role: resource.role,
          fileName: resource.fileName,
          relativePath: resource.relativePath,
          declaredMediaType: resource.declaredMediaType,
          detectedMediaType: resource.detectedMediaType,
          sizeBytes: resource.sizeBytes,
        })),
      ),
    )
    .digest("hex");
}

export function digestIdempotencyKey(actor: FileImportActor, key: string) {
  return createHash("sha256").update(`${actor.kind}\0${actor.id}\0${key}`).digest("hex");
}

export function assertActor(actor: FileImportActor) {
  if (!["user", "daemon", "session", "system"].includes(actor.kind)) {
    throw protocolError(400, "Invalid file import actor kind.");
  }
  if (!actor.id.trim() || actor.id.length > 300 || /[\r\n\u0000]/.test(actor.id)) {
    throw protocolError(400, "Invalid file import actor id.");
  }
}

export function assertImportActor(fileImport: FileImportRecord, actor: FileImportActor) {
  assertActor(actor);
  if (fileImport.actorKind !== actor.kind || fileImport.actorId !== actor.id) {
    throw protocolError(403, "File import belongs to another actor.");
  }
}
