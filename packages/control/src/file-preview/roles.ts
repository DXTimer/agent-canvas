/**
 * Output roles emitted by the T4a core processor registry. Keep role
 * normalization at this boundary while shared records intentionally retain a
 * string role for forward-compatible processor extensions.
 */
export const CORE_DERIVED_RESOURCE_ROLES = {
  preview: "preview",
  metadata: "metadata",
  extractedText: "extracted_text",
  table: "table",
} as const;

export type CoreDerivedResourceRole =
  (typeof CORE_DERIVED_RESOURCE_ROLES)[keyof typeof CORE_DERIVED_RESOURCE_ROLES];

export const CORE_DERIVATIVE_PROCESSORS = {
  genericMetadata: { processor: "generic-metadata", processorVersion: "1" },
  boundedTextPreview: { processor: "bounded-text-preview", processorVersion: "1" },
  structuredTableSample: { processor: "structured-table-sample", processorVersion: "1" },
  rasterMetadata: { processor: "raster-metadata", processorVersion: "1" },
  rasterThumbnail: { processor: "raster-thumbnail", processorVersion: "1" },
  svgSafePreview: { processor: "svg-safe-preview", processorVersion: "1" },
  pdfSafePreview: { processor: "pdf-safe-preview", processorVersion: "1" },
  pdfPagePreview: { processor: "pdf-page-preview", processorVersion: "1" },
  officeSafePreview: { processor: "office-safe-preview", processorVersion: "1" },
  mediaMetadata: { processor: "media-metadata", processorVersion: "1" },
  mediaPoster: { processor: "media-poster", processorVersion: "1" },
  mediaWaveform: { processor: "media-waveform", processorVersion: "1" },
  directoryManifest: { processor: "directory-manifest", processorVersion: "1" },
  directoryContactSheet: { processor: "directory-contact-sheet", processorVersion: "1" },
  archiveInventory: { processor: "archive-inventory", processorVersion: "1" },
} as const;
