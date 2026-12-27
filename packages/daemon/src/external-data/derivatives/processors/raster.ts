import type { DerivativeProcessor } from "../types";
import { rasterDimensions } from "../../raster-dimensions";
import { jsonOutput, normalizedMediaType, primaryResource, readBounded, safeStem } from "./common";

export const rasterMetadataProcessor: DerivativeProcessor = {
  id: "raster-metadata",
  version: "1",
  isolation: "in_process_safe",
  async process(input) {
    const { resource, path } = primaryResource(input);
    const mediaType = normalizedMediaType(resource);
    if (!mediaType.startsWith("image/") || mediaType === "image/svg+xml") {
      throw new Error(`Raster metadata does not support ${mediaType}.`);
    }
    const { bytes, truncated } = await readBounded(path, 128 * 1024);
    const dimensions = rasterDimensions(bytes);
    return [
      jsonOutput("metadata", `${safeStem(resource.fileName)}.image.json`, {
        format: dimensions.format,
        width: dimensions.width,
        height: dimensions.height,
        animated: dimensions.animated,
        inspectedBytes: bytes.byteLength,
        truncated,
        preview:
          "A thumbnail requires the bounded raster-thumbnail processor and a packaged rasterizer.",
      }),
    ];
  },
};
