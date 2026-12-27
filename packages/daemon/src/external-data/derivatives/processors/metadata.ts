import type { DerivativeProcessor } from "../types";
import { jsonOutput, sourceSummary } from "./common";

export const genericMetadataProcessor: DerivativeProcessor = {
  id: "generic-metadata",
  version: "1",
  isolation: "in_process_safe",
  async process(input) {
    return [
      jsonOutput("metadata", "metadata.json", {
        sourceRevisionId: input.sourceRevisionId,
        renderer: "download_only",
        resources: input.resources.map(sourceSummary),
      }),
    ];
  },
};

export const directoryManifestProcessor: DerivativeProcessor = {
  id: "directory-manifest",
  version: "1",
  isolation: "in_process_safe",
  async process(input) {
    const entries = input.resources.map((resource) => ({
      path: resource.relativePath ?? resource.fileName,
      role: resource.role,
      sizeBytes: resource.sizeBytes,
      mediaType:
        resource.detectedMediaType ?? resource.declaredMediaType ?? "application/octet-stream",
      sha256: resource.blobSha256,
      availability: resource.availability,
    }));
    return [
      jsonOutput("metadata", "directory-manifest.json", { entryCount: entries.length, entries }),
    ];
  },
};
