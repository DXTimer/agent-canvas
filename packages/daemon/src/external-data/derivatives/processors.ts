import type { DerivativeProcessor } from "./types";
import { directoryManifestProcessor, genericMetadataProcessor } from "./processors/metadata";
import { rasterMetadataProcessor } from "./processors/raster";
import {
  archiveInventoryProcessor,
  directoryContactSheetProcessor,
  mediaMetadataProcessor,
  mediaPosterProcessor,
  mediaWaveformProcessor,
  officeSafePreviewProcessor,
  pdfPagePreviewProcessor,
  pdfSafePreviewProcessor,
  rasterThumbnailProcessor,
  svgSafePreviewProcessor,
} from "./processors/sandboxed";
import { boundedTextPreviewProcessor, structuredTableSampleProcessor } from "./processors/text";

export function createCoreDerivativeProcessors(): DerivativeProcessor[] {
  return [
    genericMetadataProcessor,
    boundedTextPreviewProcessor,
    structuredTableSampleProcessor,
    rasterMetadataProcessor,
    rasterThumbnailProcessor,
    svgSafePreviewProcessor,
    pdfSafePreviewProcessor,
    pdfPagePreviewProcessor,
    officeSafePreviewProcessor,
    mediaMetadataProcessor,
    mediaPosterProcessor,
    mediaWaveformProcessor,
    directoryContactSheetProcessor,
    directoryManifestProcessor,
    archiveInventoryProcessor,
  ];
}
