import { open } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import type { SourceRevisionResourceRecord } from "@agent-canvas/shared";
import type { DerivativeProcessorInput, DerivativeProcessorOutput } from "../types";

export const MAXIMUM_INSPECTED_BYTES = 1024 * 1024;
export const MAXIMUM_TABLE_ROWS = 250;
export const MAXIMUM_TABLE_COLUMNS = 64;
export const MAXIMUM_ARCHIVE_ENTRIES = 10_000;

const TOOL_BASENAMES = new Set([
  "magick",
  "convert",
  "rsvg-convert",
  "pdftotext",
  "pdfinfo",
  "pdftoppm",
  "ffprobe",
  "ffmpeg",
  "soffice",
  "libreoffice",
  "unzip",
  "bsdtar",
]);

export function primaryResource(input: DerivativeProcessorInput) {
  const resource =
    input.resources.find((candidate) => candidate.role === "primary") ?? input.resources[0];
  if (!resource?.blobSha256) throw new Error("Derivative input has no managed primary bytes.");
  const path = input.inputPaths.get(resource.id);
  if (!path) throw new Error("Derivative input is unavailable.");
  return { resource, path };
}

export function normalizedMediaType(resource: SourceRevisionResourceRecord) {
  return (resource.detectedMediaType ?? resource.declaredMediaType ?? "application/octet-stream")
    .split(";", 1)[0]!
    .trim()
    .toLowerCase();
}

export async function readBounded(path: string, byteLimit = MAXIMUM_INSPECTED_BYTES) {
  const file = await open(path, "r");
  try {
    const size = Math.max(0, Math.min(byteLimit, Number((await file.stat()).size)));
    const bytes = new Uint8Array(size);
    const { bytesRead } = await file.read(bytes, 0, size, 0);
    return { bytes: bytes.subarray(0, bytesRead), truncated: (await file.stat()).size > bytesRead };
  } finally {
    await file.close();
  }
}

export function jsonOutput(
  role: string,
  fileName: string,
  value: unknown,
): DerivativeProcessorOutput {
  return {
    role,
    mediaType: "application/json",
    fileName,
    bytes: new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`),
  };
}

export function textOutput(
  role: string,
  fileName: string,
  value: string,
): DerivativeProcessorOutput {
  return { role, mediaType: "text/plain", fileName, bytes: new TextEncoder().encode(value) };
}

export function safeStem(fileName: string) {
  const stem = fileName
    .replace(/\.[^.]*$/, "")
    .replace(/[^a-z0-9._-]+/gi, "_")
    .slice(0, 180);
  return stem || "document";
}

/**
 * Obtains a deployment-provisioned processor executable. Tool paths are never
 * discovered from PATH or derived from source metadata: the daemon deployment
 * must provide an absolute path under `configuration.tools` and the tool name
 * must be one of the reviewed packaged executables.
 */
export function packagedTool(input: DerivativeProcessorInput, key: string) {
  const tools = input.configuration.tools;
  const candidate =
    tools && typeof tools === "object" && !Array.isArray(tools)
      ? (tools as Record<string, unknown>)[key]
      : undefined;
  if (typeof candidate !== "string" || !isAbsolute(candidate)) {
    throw new Error(`Required packaged processor tool is unavailable: ${key}.`);
  }
  const executable = basename(candidate);
  if (!TOOL_BASENAMES.has(executable)) {
    throw new Error(`Unapproved processor executable for ${key}: ${executable}.`);
  }
  const toolDigests = input.configuration.toolDigests;
  const expectedDigest =
    toolDigests && typeof toolDigests === "object" && !Array.isArray(toolDigests)
      ? (toolDigests as Record<string, unknown>)[key]
      : undefined;
  if (typeof expectedDigest !== "string" || !/^[a-f0-9]{64}$/.test(expectedDigest)) {
    throw new Error(`Required packaged processor tool digest is unavailable: ${key}.`);
  }
  return candidate;
}

export function boundedTimeout(input: DerivativeProcessorInput, requested = 15_000) {
  return Math.max(1, Math.min(requested, input.limits.wallClockMs, input.limits.maximumCpuMs));
}

export function outputPath(input: DerivativeProcessorInput, fileName: string) {
  if (basename(fileName) !== fileName || !fileName || /[\0\r\n]/.test(fileName)) {
    throw new Error("Unsafe processor output filename.");
  }
  return join(input.outputDirectory, fileName);
}

export function requireSignal(input: DerivativeProcessorInput) {
  if (input.signal.aborted) throw new Error("Derivative processor was cancelled.");
}

export function sourceSummary(resource: SourceRevisionResourceRecord) {
  return {
    role: resource.role,
    fileName: resource.fileName,
    relativePath: resource.relativePath,
    declaredMediaType: resource.declaredMediaType,
    detectedMediaType: resource.detectedMediaType,
    sizeBytes: resource.sizeBytes,
    ordinal: resource.ordinal,
    availability: resource.availability,
  };
}
