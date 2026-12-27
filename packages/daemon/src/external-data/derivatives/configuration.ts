const PROCESSOR_TOOL_ENVIRONMENT = {
  rasterizer: "AGENT_CANVAS_DERIVATIVE_RASTERIZER",
  svgRasterizer: "AGENT_CANVAS_DERIVATIVE_SVG_RASTERIZER",
  pdfText: "AGENT_CANVAS_DERIVATIVE_PDF_TEXT",
  pdfInfo: "AGENT_CANVAS_DERIVATIVE_PDF_INFO",
  pdfRenderer: "AGENT_CANVAS_DERIVATIVE_PDF_RENDERER",
  officeConverter: "AGENT_CANVAS_DERIVATIVE_OFFICE_CONVERTER",
  mediaProbe: "AGENT_CANVAS_DERIVATIVE_MEDIA_PROBE",
  mediaRenderer: "AGENT_CANVAS_DERIVATIVE_MEDIA_RENDERER",
  archiveZipInventory: "AGENT_CANVAS_DERIVATIVE_ARCHIVE_ZIP_INVENTORY",
  archiveTarInventory: "AGENT_CANVAS_DERIVATIVE_ARCHIVE_TAR_INVENTORY",
} as const;

const PROCESSOR_TOOL_DIGEST_ENVIRONMENT = {
  rasterizer: "AGENT_CANVAS_DERIVATIVE_RASTERIZER_SHA256",
  svgRasterizer: "AGENT_CANVAS_DERIVATIVE_SVG_RASTERIZER_SHA256",
  pdfText: "AGENT_CANVAS_DERIVATIVE_PDF_TEXT_SHA256",
  pdfInfo: "AGENT_CANVAS_DERIVATIVE_PDF_INFO_SHA256",
  pdfRenderer: "AGENT_CANVAS_DERIVATIVE_PDF_RENDERER_SHA256",
  officeConverter: "AGENT_CANVAS_DERIVATIVE_OFFICE_CONVERTER_SHA256",
  mediaProbe: "AGENT_CANVAS_DERIVATIVE_MEDIA_PROBE_SHA256",
  mediaRenderer: "AGENT_CANVAS_DERIVATIVE_MEDIA_RENDERER_SHA256",
  archiveZipInventory: "AGENT_CANVAS_DERIVATIVE_ARCHIVE_ZIP_INVENTORY_SHA256",
  archiveTarInventory: "AGENT_CANVAS_DERIVATIVE_ARCHIVE_TAR_INVENTORY_SHA256",
} as const;

const COMPLEX_PROCESSOR_TOOLS: Record<string, readonly string[]> = {
  "raster-thumbnail@1": ["rasterizer"],
  "svg-safe-preview@1": ["svgRasterizer"],
  "pdf-safe-preview@1": ["pdfText", "pdfInfo"],
  "pdf-page-preview@1": ["pdfRenderer"],
  "office-safe-preview@1": ["officeConverter", "pdfText", "pdfRenderer"],
  "media-metadata@1": ["mediaProbe"],
  "media-poster@1": ["mediaRenderer"],
  "media-waveform@1": ["mediaRenderer"],
  "directory-contact-sheet@1": ["rasterizer"],
  "archive-inventory@1": ["archiveZipInventory", "archiveTarInventory"],
};

/**
 * Builds deployment-owned processor configuration. Empty or partial
 * configuration is valid: the corresponding complex processor then fails
 * closed instead of searching PATH or accepting a path from a request.
 */
export function coreDerivativeProcessorConfigurations(
  environment: Readonly<Record<string, string | undefined>>,
) {
  return Object.fromEntries(
    Object.entries(COMPLEX_PROCESSOR_TOOLS).map(([processor, keys]) => {
      const tools: Record<string, string> = {};
      const toolDigests: Record<string, string> = {};
      for (const key of keys) {
        const typedKey = key as keyof typeof PROCESSOR_TOOL_ENVIRONMENT;
        const path = environment[PROCESSOR_TOOL_ENVIRONMENT[typedKey]]?.trim();
        const digest = environment[PROCESSOR_TOOL_DIGEST_ENVIRONMENT[typedKey]]
          ?.trim()
          .toLowerCase();
        if (path) tools[key] = path;
        if (digest) {
          if (!/^[a-f0-9]{64}$/.test(digest)) {
            throw new Error(`Invalid packaged derivative tool digest for ${key}.`);
          }
          toolDigests[key] = digest;
        }
      }
      return [
        processor,
        {
          ...(Object.keys(tools).length ? { tools } : {}),
          ...(Object.keys(toolDigests).length ? { toolDigests } : {}),
        },
      ];
    }),
  );
}
