import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type {
  CaptureDirectoryRequest,
  CaptureManagedFileRequest,
  CaptureSourceResponse,
  DataConnectionRecord,
} from "@agent-canvas/shared";
import { mediaTypeForPath, withVerifiedRegularFile } from "./content-store";
import type { createCaptureStore } from "./capture-store";
import type { PersistCaptureInput } from "./capture-store";
import type { createContentStore } from "./content-store";

type CaptureStore = ReturnType<typeof createCaptureStore>;
type ContentStore = ReturnType<typeof createContentStore>;

const DEFAULT_FILE_LIMIT = 1_000;
const MAX_FILE_LIMIT = 10_000;
const DEFAULT_BYTE_LIMIT = 512 * 1024 * 1024;
const MAX_REFERENCE_MANIFEST_BYTES = 4 * 1024 * 1024;
const DEFAULT_IGNORES = [".git", "node_modules"];

export function createLocalFileConnector({
  localHostId,
  getConnection,
  captureStore,
  contentStore,
  assertLocalWritable,
  assertLocalPathApproved,
  maxManagedFileBytes = DEFAULT_BYTE_LIMIT,
}: {
  localHostId: string;
  getConnection: (id: string) => DataConnectionRecord | undefined;
  captureStore: CaptureStore;
  contentStore: ContentStore;
  assertLocalWritable: (action: string) => void;
  assertLocalPathApproved: (path: string, action: string) => void;
  maxManagedFileBytes?: number;
}) {
  const assertResolvedPathApproved = async (
    connection: DataConnectionRecord,
    sourcePath: string,
    action: string,
  ) => {
    assertLocalPathApproved(sourcePath, action);
    if (connection.config.root !== undefined) {
      if (typeof connection.config.root !== "string" || !connection.config.root.trim()) {
        throw new Error("Local file root must be a non-empty path.");
      }
      const configuredRoot = await realpath(connection.config.root);
      if (!isWithin(configuredRoot, sourcePath)) {
        throw new Error(`Path is outside the data connection root: ${sourcePath}`);
      }
    }
  };

  const resolveApprovedPath = async (connectionId: string, requestedPath: string) => {
    const connection = getConnection(connectionId);
    if (!connection) throw new Error(`Unknown data connection: ${connectionId}`);
    if (connection.kind !== "local-files") {
      throw new Error(`Connection ${connection.id} does not capture local files.`);
    }
    if (connection.status === "disabled")
      throw new Error(`Data connection is disabled: ${connection.id}`);
    if (connection.connectorHostId !== localHostId) {
      throw new Error(`File capture must run on connector host ${connection.connectorHostId}.`);
    }
    const sourcePath = await realpath(requestedPath);
    await assertResolvedPathApproved(connection, sourcePath, "Local file capture");
    return { connection, sourcePath };
  };

  const captureFile = async (
    request: CaptureManagedFileRequest,
    signal?: AbortSignal,
  ): Promise<CaptureSourceResponse> => {
    signal?.throwIfAborted();
    assertLocalWritable("Capture local file");
    const { connection, sourcePath } = await resolveApprovedPath(
      request.connectionId,
      request.path,
    );
    const mode = request.mode ?? "managed_copy";
    assertCaptureMode(mode);
    const capture = await withVerifiedRegularFile<PersistCaptureInput>({
      sourcePath,
      assertResolvedPathApproved: (resolvedPath) =>
        assertResolvedPathApproved(connection, resolvedPath, "Local file capture"),
      work: async (source, sourceStat, resolvedPath) => {
        if (mode === "managed_copy" && sourceStat.size > maxManagedFileBytes) {
          throw new Error(`Managed file exceeds ${maxManagedFileBytes} bytes: ${resolvedPath}`);
        }
        const mediaType = mediaTypeForPath(resolvedPath);
        const fileName = basename(resolvedPath);
        const title = localSourceTitle(request.title, fileName);
        const fingerprint = fingerprintFor({
          path: resolvedPath,
          sizeBytes: sourceStat.size,
          modifiedAt: sourceStat.mtime.toISOString(),
          inode: sourceStat.ino,
          device: sourceStat.dev,
        });
        const representations = [];
        if (mode === "managed_copy") {
          const blob = (await contentStore.putOpenedFileWithOutcome(source, mediaType)).blob;
          signal?.throwIfAborted();
          representations.push({
            blobSha256: blob.sha256,
            mediaType,
            fileName,
            role: "primary" as const,
          });
        }
        return {
          connectionId: request.connectionId,
          externalId: resolvedPath,
          kind: mediaType.startsWith("image/") ? "image" : "file",
          title,
          externalRevision: fingerprint,
          sourceUpdatedAt: sourceStat.mtime.toISOString(),
          metadata: {
            summary: `${mode === "managed_copy" ? "Managed" : "Reference-only"} ${mediaType.startsWith("image/") ? "image" : "file"} ${title}`,
            captureMode: mode,
            sourcePath: resolvedPath,
            fileName,
            mediaType,
            sizeBytes: sourceStat.size,
            fingerprint,
            availability: mode === "managed_copy" ? "managed" : "connector_host_only",
          },
          representations,
          sourceState: mode === "reference_only" ? "host_bound" : "ready_on_main",
          trustLevel: request.trustLevel ?? "user",
          sensitivity: request.sensitivity ?? "internal",
          canvasId: request.canvasId,
          position: request.position,
        };
      },
    });
    return captureStore.persist(capture.result);
  };

  const captureDirectory = async (
    request: CaptureDirectoryRequest,
    signal?: AbortSignal,
  ): Promise<CaptureSourceResponse> => {
    signal?.throwIfAborted();
    assertLocalWritable("Capture local directory");
    const { connection, sourcePath } = await resolveApprovedPath(
      request.connectionId,
      request.path,
    );
    const sourceStat = await stat(sourcePath);
    if (!sourceStat.isDirectory())
      throw new Error(`Directory capture requires a directory: ${sourcePath}`);
    const mode = request.mode ?? "managed_copy";
    assertCaptureMode(mode);
    const fileCountLimit = boundedInteger(
      request.fileCountLimit,
      configuredNumber(connection, "fileCountLimit"),
      DEFAULT_FILE_LIMIT,
      1,
      MAX_FILE_LIMIT,
      "directory file count limit",
    );
    const byteLimit = boundedInteger(
      request.byteLimit,
      configuredNumber(connection, "byteLimit"),
      maxManagedFileBytes,
      1,
      maxManagedFileBytes,
      "directory byte limit",
    );
    const ignore = normalizeIgnoreRules(connection.config.ignore, request.ignore);
    const entries = await walkDirectory({
      root: sourcePath,
      ignore: ignore.patterns,
      fileCountLimit,
      byteLimit,
      assertLocalPathApproved,
      signal,
    });
    const fingerprint = fingerprintFor(entries);
    const manifestEntries = entries.map(({ device: _device, inode: _inode, ...entry }) => entry);
    const manifest = {
      version: 1,
      rootName: basename(sourcePath),
      captureMode: mode,
      fingerprint,
      ignoredSymlinks: true,
      files: manifestEntries,
    };
    const title = localSourceTitle(request.title, basename(sourcePath));
    const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
    if (manifestBytes.byteLength > MAX_REFERENCE_MANIFEST_BYTES) {
      throw new Error(`Directory manifest exceeds ${MAX_REFERENCE_MANIFEST_BYTES} bytes.`);
    }
    const representations: Array<{
      blobSha256: string;
      mediaType: string;
      fileName: string;
      role: "primary" | "attachment";
    }> = [];
    if (mode === "managed_copy") {
      const manifestBlob = await contentStore.putBytes(manifestBytes, "application/json");
      representations.push({
        blobSha256: manifestBlob.sha256,
        mediaType: "application/json",
        fileName: "directory-manifest.json",
        role: "primary",
      });
      for (const entry of entries) {
        signal?.throwIfAborted();
        const capture = await withVerifiedRegularFile({
          sourcePath: join(sourcePath, entry.path),
          assertResolvedPathApproved: async (resolvedPath) => {
            if (!isWithin(sourcePath, resolvedPath)) {
              throw new Error(`Directory entry escaped its root: ${entry.path}`);
            }
            await assertResolvedPathApproved(connection, resolvedPath, "Directory file capture");
          },
          work: async (source, metadata) => {
            if (
              metadata.size !== entry.sizeBytes ||
              metadata.mtime.toISOString() !== entry.modifiedAt ||
              metadata.dev !== entry.device ||
              metadata.ino !== entry.inode
            ) {
              throw new Error(`Directory entry changed while it was being captured: ${entry.path}`);
            }
            return (await contentStore.putOpenedFileWithOutcome(source, entry.mediaType)).blob;
          },
        });
        const blob = capture.result;
        representations.push({
          blobSha256: blob.sha256,
          mediaType: entry.mediaType,
          fileName: entry.path,
          role: "attachment",
        });
      }
    }
    return captureStore.persist({
      connectionId: request.connectionId,
      externalId: sourcePath,
      kind: "directory",
      title,
      externalRevision: fingerprint,
      sourceUpdatedAt: sourceStat.mtime.toISOString(),
      metadata: {
        summary: `${mode === "managed_copy" ? "Managed" : "Reference-only"} directory ${title}`,
        captureMode: mode,
        sourcePath,
        fingerprint,
        fileCount: entries.length,
        totalBytes: entries.reduce((sum, entry) => sum + entry.sizeBytes, 0),
        ignore: ignore.rules,
        availability: mode === "managed_copy" ? "managed" : "connector_host_only",
        directoryManifest: mode === "reference_only" ? manifest : undefined,
      },
      representations,
      sourceState: mode === "reference_only" ? "host_bound" : "ready_on_main",
      trustLevel: request.trustLevel ?? "user",
      sensitivity: request.sensitivity ?? "internal",
      canvasId: request.canvasId,
      position: request.position,
    });
  };

  return { captureFile, captureDirectory };
}

function localSourceTitle(value: string | undefined, fallback: string) {
  const title = value?.trim() || fallback;
  if (title.length > 200 || /[\r\n]/.test(title)) {
    throw new Error("Local source title is invalid.");
  }
  return title;
}

type DirectoryEntry = {
  path: string;
  sizeBytes: number;
  modifiedAt: string;
  mediaType: string;
  device: number;
  inode: number;
};

async function walkDirectory({
  root,
  ignore,
  fileCountLimit,
  byteLimit,
  assertLocalPathApproved,
  signal,
}: {
  root: string;
  ignore: RegExp[];
  fileCountLimit: number;
  byteLimit: number;
  assertLocalPathApproved: (path: string, action: string) => void;
  signal?: AbortSignal;
}) {
  const entries: DirectoryEntry[] = [];
  let totalBytes = 0;
  const visit = async (directory: string): Promise<void> => {
    signal?.throwIfAborted();
    const children = await readdir(directory, { withFileTypes: true });
    children.sort((left, right) => left.name.localeCompare(right.name));
    for (const child of children) {
      signal?.throwIfAborted();
      const candidate = join(directory, child.name);
      const relativePath = relative(root, candidate).split(sep).join("/");
      if (matchesIgnore(relativePath, child.name, ignore)) continue;
      if (child.isSymbolicLink()) continue;
      if (child.isDirectory()) {
        await visit(candidate);
        continue;
      }
      if (!child.isFile()) continue;
      const actualPath = await realpath(candidate);
      if (!isWithin(root, actualPath))
        throw new Error(`Directory entry escaped its root: ${relativePath}`);
      assertLocalPathApproved(actualPath, "Directory file discovery");
      const fileStat = await stat(actualPath);
      if (!fileStat.isFile()) continue;
      if (entries.length >= fileCountLimit) {
        throw new Error(`Directory exceeds the ${fileCountLimit} file limit.`);
      }
      if (fileStat.size > byteLimit - totalBytes) {
        throw new Error(`Directory exceeds the ${byteLimit} byte limit.`);
      }
      totalBytes += fileStat.size;
      entries.push({
        path: relativePath,
        sizeBytes: fileStat.size,
        modifiedAt: fileStat.mtime.toISOString(),
        mediaType: mediaTypeForPath(actualPath),
        device: fileStat.dev,
        inode: fileStat.ino,
      });
    }
  };
  await visit(root);
  return entries;
}

function normalizeIgnoreRules(configured: unknown, requested: unknown) {
  const configuredRules = Array.isArray(configured) ? configured : [];
  const requestedRules = Array.isArray(requested) ? requested : [];
  const rules = [...DEFAULT_IGNORES, ...configuredRules, ...requestedRules];
  if (!rules.every((rule) => typeof rule === "string" && rule.length > 0 && rule.length <= 256)) {
    throw new Error("Directory ignore rules must be non-empty strings up to 256 characters.");
  }
  const unique = [...new Set(rules as string[])];
  return { rules: unique, patterns: unique.map(globRegex) };
}

function globRegex(pattern: string) {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "*" && pattern[index + 1] === "*") {
      source += ".*";
      index += 1;
    } else if (character === "*") source += "[^/]*";
    else if (character === "?") source += "[^/]";
    else source += character.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  }
  return new RegExp(`^(?:${source})(?:/.*)?$`);
}

function matchesIgnore(relativePath: string, name: string, patterns: RegExp[]) {
  return patterns.some((pattern) => pattern.test(relativePath) || pattern.test(name));
}

function isWithin(root: string, candidate: string) {
  const value = relative(root, candidate);
  return value === "" || (!isAbsolute(value) && value !== ".." && !value.startsWith(`..${sep}`));
}

function fingerprintFor(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function configuredNumber(connection: DataConnectionRecord, key: string) {
  const value = connection.config[key];
  return typeof value === "number" ? value : undefined;
}

function boundedInteger(
  requested: number | undefined,
  configured: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  label: string,
) {
  const value = requested ?? configured ?? fallback;
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}

function assertCaptureMode(value: string): asserts value is "managed_copy" | "reference_only" {
  if (value !== "managed_copy" && value !== "reference_only") {
    throw new Error("File capture mode must be managed_copy or reference_only.");
  }
}
