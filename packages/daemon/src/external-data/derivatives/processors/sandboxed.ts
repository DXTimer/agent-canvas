import { copyFile, readFile, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DerivativeProcessor } from "../types";
import { imagePreviewDimension } from "../image-preview-tiers";
import {
  MAXIMUM_ARCHIVE_ENTRIES,
  boundedTimeout,
  jsonOutput,
  normalizedMediaType,
  outputPath,
  packagedTool,
  primaryResource,
  requireSignal,
  safeStem,
} from "./common";

/**
 * These processors deliberately do no complex parsing in the daemon. A missing
 * deployment-provisioned tool or OS sandbox is a failure, leaving the original
 * source usable and its generic metadata/download renderer available.
 */
export const rasterThumbnailProcessor: DerivativeProcessor = {
  id: "raster-thumbnail",
  version: "1",
  isolation: "bounded_process",
  async process(input) {
    const { resource, path } = primaryResource(input);
    if (
      !normalizedMediaType(resource).startsWith("image/") ||
      normalizedMediaType(resource) === "image/svg+xml"
    )
      throw new Error("Raster thumbnail requires an image.");
    const tiered = Object.hasOwn(input.configuration, "maximumDimension");
    const maximumDimension = imagePreviewDimension(input.configuration);
    const tool = packagedTool(input, "rasterizer");
    const fileName = tiered
      ? `${safeStem(resource.fileName)}.thumbnail-${maximumDimension}.png`
      : `${safeStem(resource.fileName)}.thumbnail.png`;
    const target = outputPath(input, fileName);
    await input.runSandboxedProcess({
      executable: tool,
      args: [
        "-limit",
        "memory",
        String(input.limits.maximumMemoryBytes),
        "-limit",
        "map",
        String(input.limits.maximumMemoryBytes),
        "-limit",
        "thread",
        "1",
        path,
        "-thumbnail",
        `${maximumDimension}x${maximumDimension}>`,
        target,
      ],
      timeoutMs: boundedTimeout(input),
      maximumLogBytes: input.limits.maximumLogBytes,
    });
    return [{ role: "preview", mediaType: "image/png", fileName, path: target }];
  },
};

export const directoryContactSheetProcessor: DerivativeProcessor = {
  id: "directory-contact-sheet",
  version: "1",
  isolation: "bounded_process",
  async process(input) {
    const resources = input.resources
      .filter((resource) => {
        const mediaType = normalizedMediaType(resource);
        return (
          resource.role !== "primary" &&
          resource.availability === "managed" &&
          Boolean(resource.blobSha256) &&
          ["image/avif", "image/gif", "image/jpeg", "image/png", "image/webp"].includes(mediaType)
        );
      })
      .sort(
        (left, right) =>
          left.ordinal - right.ordinal ||
          (left.relativePath ?? left.fileName).localeCompare(right.relativePath ?? right.fileName),
      )
      .slice(0, 4);
    if (!resources.length) {
      throw new Error("Directory contact sheet requires at least one safe raster image.");
    }
    const paths = resources.map((resource) => {
      const path = input.inputPaths.get(resource.id);
      if (!path) throw new Error(`Directory contact-sheet input is unavailable: ${resource.id}.`);
      return path;
    });
    const tool = packagedTool(input, "rasterizer");
    if (basename(tool) !== "magick") {
      throw new Error("Directory contact sheets require the packaged ImageMagick executable.");
    }
    const fileName = "directory-contact-sheet.png";
    const target = outputPath(input, fileName);
    await input.runSandboxedProcess({
      executable: tool,
      args: [
        "montage",
        "-limit",
        "memory",
        String(input.limits.maximumMemoryBytes),
        "-limit",
        "map",
        String(input.limits.maximumMemoryBytes),
        "-limit",
        "thread",
        "1",
        ...paths,
        "-auto-orient",
        "-thumbnail",
        "240x240>",
        "-background",
        "#111319",
        "-gravity",
        "center",
        "-extent",
        "240x240",
        "-tile",
        resources.length > 2 ? "2x2" : `${resources.length}x1`,
        "-geometry",
        "+8+8",
        target,
      ],
      timeoutMs: boundedTimeout(input),
      maximumLogBytes: input.limits.maximumLogBytes,
    });
    return [{ role: "preview", mediaType: "image/png", fileName, path: target }];
  },
};

export const svgSafePreviewProcessor: DerivativeProcessor = {
  id: "svg-safe-preview",
  version: "1",
  isolation: "bounded_process",
  async process(input) {
    const { resource, path } = primaryResource(input);
    if (normalizedMediaType(resource) !== "image/svg+xml")
      throw new Error("SVG safe preview requires SVG media type.");
    const tiered = Object.hasOwn(input.configuration, "maximumDimension");
    const maximumDimension = tiered ? imagePreviewDimension(input.configuration) : 1024;
    const tool = packagedTool(input, "svgRasterizer");
    const fileName = tiered
      ? `${safeStem(resource.fileName)}.safe-${maximumDimension}.png`
      : `${safeStem(resource.fileName)}.safe.png`;
    const target = outputPath(input, fileName);
    await input.runSandboxedProcess({
      executable: tool,
      args: tiered
        ? [
            path,
            "--output",
            target,
            "--keep-aspect-ratio",
            "--width",
            String(maximumDimension),
            "--height",
            String(maximumDimension),
          ]
        : [path, "--output", target, "--width", String(maximumDimension)],
      timeoutMs: boundedTimeout(input),
      maximumLogBytes: input.limits.maximumLogBytes,
    });
    return [{ role: "preview", mediaType: "image/png", fileName, path: target }];
  },
};

export const pdfSafePreviewProcessor: DerivativeProcessor = {
  id: "pdf-safe-preview",
  version: "1",
  isolation: "bounded_process",
  async process(input) {
    const { resource, path } = primaryResource(input);
    if (normalizedMediaType(resource) !== "application/pdf")
      throw new Error("PDF safe preview requires a PDF.");
    const textTool = packagedTool(input, "pdfText");
    const infoTool = packagedTool(input, "pdfInfo");
    const textFileName = `${safeStem(resource.fileName)}.extracted.txt`;
    const textPath = outputPath(input, textFileName);
    const info = await input.runSandboxedProcess({
      executable: infoTool,
      args: [path],
      timeoutMs: boundedTimeout(input),
      maximumLogBytes: input.limits.maximumLogBytes,
    });
    await input.runSandboxedProcess({
      executable: textTool,
      args: [path, textPath],
      timeoutMs: boundedTimeout(input),
      maximumLogBytes: input.limits.maximumLogBytes,
    });
    return [
      {
        role: "metadata",
        mediaType: "text/plain",
        fileName: `${safeStem(resource.fileName)}.pdfinfo.txt`,
        bytes: info.stdout,
      },
      { role: "extracted_text", mediaType: "text/plain", fileName: textFileName, path: textPath },
    ];
  },
};

export const pdfPagePreviewProcessor: DerivativeProcessor = {
  id: "pdf-page-preview",
  version: "1",
  isolation: "bounded_process",
  async process(input) {
    const { resource, path } = primaryResource(input);
    if (normalizedMediaType(resource) !== "application/pdf")
      throw new Error("PDF page preview requires a PDF.");
    if (input.limits.maximumPageCount < 1) {
      throw new Error("PDF page preview exceeds the configured page limit.");
    }
    const tool = packagedTool(input, "pdfRenderer");
    const baseName = `${safeStem(resource.fileName)}.page-1`;
    const fileName = `${baseName}.png`;
    await input.runSandboxedProcess({
      executable: tool,
      args: ["-f", "1", "-l", "1", "-png", "-singlefile", path, outputPath(input, baseName)],
      timeoutMs: boundedTimeout(input),
      maximumLogBytes: input.limits.maximumLogBytes,
    });
    return [
      { role: "preview", mediaType: "image/png", fileName, path: outputPath(input, fileName) },
    ];
  },
};

export const officeSafePreviewProcessor: DerivativeProcessor = {
  id: "office-safe-preview",
  version: "1",
  isolation: "bounded_process",
  async process(input) {
    const { resource, path } = primaryResource(input);
    const mediaType = normalizedMediaType(resource);
    if (!isOfficeMediaType(mediaType))
      throw new Error(`Office safe preview does not support ${mediaType}.`);
    const tool = packagedTool(input, "officeConverter");
    const textTool = packagedTool(input, "pdfText");
    const extension = extensionForOffice(resource.fileName, mediaType);
    const stagedInput = outputPath(input, `source${extension}`);
    await copyFile(path, stagedInput);
    requireSignal(input);
    // LibreOffice otherwise creates or reuses a host user profile. Keep the
    // profile inside the sandbox's only writable output directory so a failed
    // conversion cannot mutate user state or serialize with another run.
    const profileUrl = pathToFileURL(join(input.outputDirectory, ".libreoffice-profile")).href;
    await input.runSandboxedProcess({
      executable: tool,
      args: [
        `-env:UserInstallation=${profileUrl}`,
        "--headless",
        "--convert-to",
        "pdf",
        "--outdir",
        input.outputDirectory,
        stagedInput,
      ],
      timeoutMs: boundedTimeout(input, 25_000),
      maximumLogBytes: input.limits.maximumLogBytes,
    });
    const fileName = "source.pdf";
    const pageBaseName = `${safeStem(resource.fileName)}.page-1`;
    const pageFileName = `${pageBaseName}.png`;
    const pdfRenderer = packagedTool(input, "pdfRenderer");
    await input.runSandboxedProcess({
      executable: pdfRenderer,
      args: [
        "-f",
        "1",
        "-l",
        "1",
        "-png",
        "-singlefile",
        outputPath(input, fileName),
        outputPath(input, pageBaseName),
      ],
      timeoutMs: boundedTimeout(input),
      maximumLogBytes: input.limits.maximumLogBytes,
    });
    const textFileName = `${safeStem(resource.fileName)}.extracted.txt`;
    const textPath = outputPath(input, textFileName);
    await input.runSandboxedProcess({
      executable: textTool,
      args: [outputPath(input, fileName), textPath],
      timeoutMs: boundedTimeout(input),
      maximumLogBytes: input.limits.maximumLogBytes,
    });
    const outputs = [
      {
        role: "preview",
        mediaType: "application/pdf",
        fileName,
        path: outputPath(input, fileName),
      },
      {
        role: "canvas_preview",
        mediaType: "image/png",
        fileName: pageFileName,
        path: outputPath(input, pageFileName),
      },
      {
        role: "extracted_text",
        mediaType: "text/plain",
        fileName: textFileName,
        path: textPath,
      },
    ];
    if (isSpreadsheetOffice(resource.fileName, mediaType)) {
      await input.runSandboxedProcess({
        executable: tool,
        args: [
          `-env:UserInstallation=${profileUrl}`,
          "--headless",
          "--convert-to",
          "csv:Text - txt - csv (StarCalc):44,34,76,1",
          "--outdir",
          input.outputDirectory,
          stagedInput,
        ],
        timeoutMs: boundedTimeout(input, 25_000),
        maximumLogBytes: input.limits.maximumLogBytes,
      });
      outputs.push({
        role: "table",
        mediaType: "text/csv",
        fileName: "source.csv",
        path: outputPath(input, "source.csv"),
      });
    }
    return outputs;
  },
};

export const mediaMetadataProcessor: DerivativeProcessor = {
  id: "media-metadata",
  version: "1",
  isolation: "bounded_process",
  async process(input) {
    const { resource, path } = primaryResource(input);
    const mediaType = normalizedMediaType(resource);
    if (!mediaType.startsWith("audio/") && !mediaType.startsWith("video/"))
      throw new Error("Media metadata requires audio or video input.");
    const tool = packagedTool(input, "mediaProbe");
    const result = await input.runSandboxedProcess({
      executable: tool,
      args: ["-v", "error", "-show_format", "-show_streams", "-of", "json", path],
      timeoutMs: boundedTimeout(input),
      maximumLogBytes: input.limits.maximumLogBytes,
    });
    let metadata: unknown;
    try {
      metadata = JSON.parse(new TextDecoder().decode(result.stdout));
    } catch {
      throw new Error("Media probe returned malformed JSON.");
    }
    return [jsonOutput("metadata", `${safeStem(resource.fileName)}.media.json`, metadata)];
  },
};

export const mediaPosterProcessor: DerivativeProcessor = {
  id: "media-poster",
  version: "1",
  isolation: "bounded_process",
  async process(input) {
    const { resource, path } = primaryResource(input);
    if (!normalizedMediaType(resource).startsWith("video/"))
      throw new Error("Media poster requires video input.");
    const tool = packagedTool(input, "mediaRenderer");
    const fileName = `${safeStem(resource.fileName)}.poster.jpg`;
    const target = outputPath(input, fileName);
    await input.runSandboxedProcess({
      executable: tool,
      args: ["-v", "error", "-i", path, "-frames:v", "1", "-threads", "1", "-q:v", "3", target],
      timeoutMs: boundedTimeout(input),
      maximumLogBytes: input.limits.maximumLogBytes,
    });
    return [{ role: "preview", mediaType: "image/jpeg", fileName, path: target }];
  },
};

export const mediaWaveformProcessor: DerivativeProcessor = {
  id: "media-waveform",
  version: "1",
  isolation: "bounded_process",
  async process(input) {
    const { resource, path } = primaryResource(input);
    if (!normalizedMediaType(resource).startsWith("audio/")) {
      throw new Error("Media waveform requires audio input.");
    }
    const tool = packagedTool(input, "mediaRenderer");
    const sampleRate = 100;
    const rawFileName = `${safeStem(resource.fileName)}.waveform.f32le`;
    const rawPath = outputPath(input, rawFileName);
    await input.runSandboxedProcess({
      executable: tool,
      args: [
        "-v",
        "error",
        "-i",
        path,
        "-vn",
        "-ac",
        "1",
        "-ar",
        String(sampleRate),
        "-f",
        "f32le",
        rawPath,
      ],
      timeoutMs: boundedTimeout(input),
      maximumLogBytes: input.limits.maximumLogBytes,
    });
    const outputSize = Number((await stat(rawPath)).size);
    if (
      !Number.isSafeInteger(outputSize) ||
      outputSize <= 0 ||
      outputSize > input.limits.maximumOutputBytes
    ) {
      throw new Error("Media waveform exceeds the configured output limit.");
    }
    const raw = await readFile(rawPath);
    if (raw.byteLength % 4 !== 0) throw new Error("Media waveform output is malformed.");
    const samples = new Float32Array(raw.byteLength / 4);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let index = 0; index < samples.length; index += 1) {
      const sample = view.getFloat32(index * 4, true);
      if (!Number.isFinite(sample)) throw new Error("Media waveform output is malformed.");
      samples[index] = sample;
    }
    const peaks = boundedWaveformPeaks(samples, 1_200);
    return [
      jsonOutput("preview", `${safeStem(resource.fileName)}.waveform.json`, {
        duration: samples.length / sampleRate,
        sampleRate,
        peaks,
      }),
    ];
  },
};

function boundedWaveformPeaks(samples: Float32Array, maximumPeaks: number) {
  const peakCount = Math.max(1, Math.min(maximumPeaks, samples.length));
  const peaks: number[] = [];
  let maximum = 0;
  for (let peakIndex = 0; peakIndex < peakCount; peakIndex += 1) {
    const start = Math.floor((peakIndex * samples.length) / peakCount);
    const end = Math.max(start + 1, Math.floor(((peakIndex + 1) * samples.length) / peakCount));
    let peak = 0;
    for (let sampleIndex = start; sampleIndex < end; sampleIndex += 1) {
      const sample = samples[sampleIndex] ?? 0;
      if (Math.abs(sample) > Math.abs(peak)) peak = sample;
    }
    maximum = Math.max(maximum, Math.abs(peak));
    peaks.push(peak);
  }
  if (maximum > 1) return peaks.map((peak) => Number((peak / maximum).toFixed(5)));
  return peaks.map((peak) => Number(peak.toFixed(5)));
}

export const archiveInventoryProcessor: DerivativeProcessor = {
  id: "archive-inventory",
  version: "1",
  isolation: "bounded_process",
  async process(input) {
    const { resource, path } = primaryResource(input);
    const archiveFormat = supportedArchiveFormat(resource.fileName, normalizedMediaType(resource));
    if (!archiveFormat) {
      throw new Error(
        `Archive inventory does not support ${resource.fileName || normalizedMediaType(resource)}.`,
      );
    }
    const isZip = archiveFormat === "zip";
    const tool = packagedTool(input, isZip ? "archiveZipInventory" : "archiveTarInventory");
    const args = isZip ? ["-Z", "-l", path] : ["-tvf", path];
    const result = await input.runSandboxedProcess({
      executable: tool,
      args,
      timeoutMs: boundedTimeout(input),
      maximumLogBytes: Math.min(input.limits.maximumLogBytes, 512 * 1024),
    });
    const text = new TextDecoder("utf-8", { fatal: false }).decode(result.stdout);
    const entries = isZip ? parseZipInventory(text) : parseTarInventory(text);
    const maximumEntries = Math.min(MAXIMUM_ARCHIVE_ENTRIES, input.limits.maximumFileCount);
    if (entries.length > maximumEntries) {
      throw new Error(`Archive inventory exceeds ${maximumEntries} entries.`);
    }
    let expandedBytes = 0;
    let compressedBytes = 0;
    for (const entry of entries) {
      assertSafeArchiveEntry(entry);
      expandedBytes += entry.sizeBytes;
      compressedBytes += entry.compressedBytes ?? 0;
      if (expandedBytes > input.limits.maximumMemoryBytes) {
        throw new Error("Archive expanded size exceeds the configured limit.");
      }
    }
    const denominator = isZip ? compressedBytes : resource.sizeBytes;
    if (expandedBytes > 0 && denominator === 0) {
      throw new Error("Archive has an invalid zero-byte compressed representation.");
    }
    if (denominator > 0 && expandedBytes / denominator > 100) {
      throw new Error("Archive compression ratio exceeds the configured limit.");
    }
    return [
      jsonOutput("metadata", `${safeStem(resource.fileName)}.archive.json`, {
        entryCount: entries.length,
        expandedBytes,
        compressedBytes: isZip ? compressedBytes : undefined,
        entries,
        materialized: false,
        note: "Inventory only. Archive entries are not extracted or promoted to sources.",
      }),
    ];
  },
};

function supportedArchiveFormat(fileName: string, mediaType: string): "zip" | "tar" | undefined {
  const normalizedName = fileName.toLowerCase();
  if (normalizedName.endsWith(".zip") || mediaType === "application/zip") return "zip";
  if (
    normalizedName.endsWith(".tar") ||
    normalizedName.endsWith(".tgz") ||
    normalizedName.endsWith(".tar.gz") ||
    mediaType.includes("tar")
  ) {
    return "tar";
  }
  return undefined;
}

type ArchiveInventoryEntry = {
  path: string;
  kind: "file" | "directory" | "other";
  sizeBytes: number;
  compressedBytes?: number;
};

function parseZipInventory(text: string): ArchiveInventoryEntry[] {
  const entries: ArchiveInventoryEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(
      /^\s*(\S+)\s+\S+\s+\S+\s+(\d+)\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s+(.*)$/,
    );
    if (!match) continue;
    const mode = match[1]!;
    entries.push({
      path: match[4]!,
      kind: mode.startsWith("-") ? "file" : mode.startsWith("d") ? "directory" : "other",
      sizeBytes: Number(match[2]),
      compressedBytes: Number(match[3]),
    });
  }
  if (!entries.length && text.trim()) {
    throw new Error("Archive inventory tool returned an unrecognized ZIP listing.");
  }
  return entries;
}

function parseTarInventory(text: string): ArchiveInventoryEntry[] {
  const entries: ArchiveInventoryEntry[] = [];
  for (const line of text.split(/\r?\n/).filter(Boolean)) {
    const fields = line.trim().split(/\s+/);
    const mode = fields[0] ?? "";
    const timeIndex = fields.findIndex((field, index) => index > 2 && /^\d{2}:\d{2}/.test(field));
    let sizeIndex = -1;
    for (let index = 1; index < timeIndex; index += 1) {
      if (/^\d+$/.test(fields[index]!)) sizeIndex = index;
    }
    if (!mode || timeIndex < 0 || sizeIndex < 0 || timeIndex + 1 >= fields.length) {
      throw new Error("Archive inventory tool returned an unrecognized tar listing.");
    }
    const path = fields.slice(timeIndex + 1).join(" ");
    entries.push({
      path,
      kind: mode.startsWith("-") ? "file" : mode.startsWith("d") ? "directory" : "other",
      sizeBytes: Number(fields[sizeIndex]),
    });
  }
  return entries;
}

function assertSafeArchiveEntry(entry: ArchiveInventoryEntry) {
  if (entry.kind === "other") {
    throw new Error(`Archive contains a link or special entry: ${entry.path}`);
  }
  if (
    !Number.isSafeInteger(entry.sizeBytes) ||
    entry.sizeBytes < 0 ||
    (entry.compressedBytes !== undefined &&
      (!Number.isSafeInteger(entry.compressedBytes) || entry.compressedBytes < 0))
  ) {
    throw new Error(`Archive contains invalid entry sizes: ${entry.path}`);
  }
  const segments = entry.path.split("/");
  if (
    !entry.path ||
    entry.path.length > 1_024 ||
    entry.path.startsWith("/") ||
    entry.path.startsWith("\\") ||
    /^[a-z]:/i.test(entry.path) ||
    entry.path.includes("\\") ||
    /[\0-\x1f\x7f]/.test(entry.path) ||
    segments.includes("..") ||
    segments.length > 32 ||
    segments.some((segment) => segment.length > 255)
  ) {
    throw new Error(`Archive contains an unsafe entry path: ${entry.path}`);
  }
  if (entry.kind === "file" && /\.(?:zip|7z|rar|tar|tgz|tbz2|txz|gz|bz2|xz)$/i.test(entry.path)) {
    throw new Error(`Archive contains a nested archive: ${entry.path}`);
  }
}

function isOfficeMediaType(mediaType: string) {
  return (
    mediaType.includes("officedocument") ||
    mediaType.includes("msword") ||
    mediaType.includes("ms-excel") ||
    mediaType.includes("ms-powerpoint") ||
    mediaType === "application/vnd.oasis.opendocument.text" ||
    mediaType === "application/vnd.oasis.opendocument.spreadsheet" ||
    mediaType === "application/vnd.oasis.opendocument.presentation"
  );
}

function isSpreadsheetOffice(fileName: string, mediaType: string) {
  return (
    mediaType.includes("spreadsheet") ||
    mediaType.includes("ms-excel") ||
    /\.(?:xlsx?|ods)$/i.test(fileName)
  );
}

function extensionForOffice(fileName: string, mediaType: string) {
  const extension = extname(fileName);
  if (/^\.[a-z0-9]{1,10}$/i.test(extension)) return extension;
  if (mediaType.includes("spreadsheet") || mediaType.includes("ms-excel")) return ".xlsx";
  if (mediaType.includes("presentation") || mediaType.includes("ms-powerpoint")) return ".pptx";
  return ".docx";
}
