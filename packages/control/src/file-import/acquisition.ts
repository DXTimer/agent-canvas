import type { FileImportDirectoryLimits } from "@agent-canvas/shared";
import type { AcquiredFile } from "./types";

export const DEFAULT_BROWSER_DIRECTORY_LIMITS = {
  maxFiles: 1_000,
  maxBytes: 2 * 1024 * 1024 * 1024,
  maxDepth: 64,
  maxFileNameBytes: 255,
} as const satisfies Required<FileImportDirectoryLimits>;

const MAX_BROWSER_IMPORT_FILE_BYTES = 512 * 1024 * 1024;

export type AcquiredDrop = {
  acquisitionChannel: "drop" | "directory";
  files: AcquiredFile[];
};

export function acquireFromPicker(files: FileList | ArrayLike<File>): AcquiredFile[] {
  return arrayFrom(files).map((file) => fileToAcquired(file));
}

export function acquireFromDirectoryPicker(
  files: FileList | ArrayLike<File>,
  limits?: FileImportDirectoryLimits,
): AcquiredFile[] {
  const acquired = arrayFrom(files).map((file) => {
    const relativePath = file.webkitRelativePath?.replace(/^\/+/, "");
    if (!relativePath) {
      throw new Error("Directory picker files require a browser relative path.");
    }
    return fileToAcquired(file, relativePath);
  });
  validateDirectoryFiles(acquired, limits);
  return acquired;
}

export function acquireFromPaste(data: DataTransfer): AcquiredFile[] {
  const directFiles = arrayFrom(data.files);
  if (directFiles.length > 0) return directFiles.map((file) => fileToAcquired(file));
  return arrayFrom(data.items)
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => Boolean(file))
    .map((file) => fileToAcquired(file));
}

export async function acquireFromClipboardItems(
  items: readonly ClipboardItem[],
): Promise<AcquiredFile[]> {
  const files: AcquiredFile[] = [];
  for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
    const item = items[itemIndex];
    const mediaType = preferredClipboardType(item.types);
    if (!mediaType) continue;
    const blob = await item.getType(mediaType);
    files.push({
      blob,
      fileName: `pasted-${itemIndex + 1}${extensionForMediaType(mediaType)}`,
      declaredMediaType: mediaType,
    });
  }
  return files;
}

export async function acquireFromDirectoryHandle(
  directory: BrowserDirectoryHandle,
  limits?: FileImportDirectoryLimits,
): Promise<AcquiredFile[]> {
  const collector = new DirectoryFileCollector(limits);
  await acquireDirectoryHandle(directory, directory.name, collector);
  return collector.files;
}

export async function acquireFromDrop(
  data: DataTransfer,
  limits?: FileImportDirectoryLimits,
): Promise<AcquiredDrop> {
  const items = arrayFrom(data.items);
  const entries = items
    .filter((item) => item.kind === "file")
    .map((item) => legacyEntry(item))
    .filter((entry): entry is LegacyFileSystemEntry => Boolean(entry));
  if (entries.length === 0) {
    return {
      acquisitionChannel: "drop",
      files: arrayFrom(data.files).map((file) => fileToAcquired(file)),
    };
  }
  const includesDirectory = entries.some((entry) => entry.isDirectory);
  if (!includesDirectory) {
    const files: AcquiredFile[] = [];
    for (const entry of entries) {
      if (!entry.isFile) continue;
      files.push(fileToAcquired(await readFileEntry(entry as LegacyFileSystemFileEntry)));
    }
    return { acquisitionChannel: "drop", files };
  }
  const collector = new DirectoryFileCollector(limits);
  for (const entry of entries) {
    await acquireEntry(entry, entry.isDirectory ? entry.name : "", collector);
  }
  return {
    acquisitionChannel: "directory",
    files: collector.files,
  };
}

export type BrowserFileHandle = {
  kind: "file";
  name: string;
  getFile(): Promise<File>;
};

export type BrowserDirectoryHandle = {
  kind: "directory";
  name: string;
  values(): AsyncIterable<BrowserFileHandle | BrowserDirectoryHandle>;
};

type LegacyFileSystemEntry = {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
};

type LegacyFileSystemFileEntry = LegacyFileSystemEntry & {
  isFile: true;
  file(success: (file: File) => void, failure?: (error: DOMException) => void): void;
};

type LegacyFileSystemDirectoryReader = {
  readEntries(
    success: (entries: LegacyFileSystemEntry[]) => void,
    failure?: (error: DOMException) => void,
  ): void;
};

type LegacyFileSystemDirectoryEntry = LegacyFileSystemEntry & {
  isDirectory: true;
  createReader(): LegacyFileSystemDirectoryReader;
};

function legacyEntry(item: DataTransferItem): LegacyFileSystemEntry | undefined {
  const candidate = item as DataTransferItem & {
    webkitGetAsEntry?: () => LegacyFileSystemEntry | null;
    getAsEntry?: () => LegacyFileSystemEntry | null;
  };
  return candidate.getAsEntry?.() ?? candidate.webkitGetAsEntry?.() ?? undefined;
}

async function acquireEntry(
  entry: LegacyFileSystemEntry,
  relativeDirectory: string,
  collector: DirectoryFileCollector,
): Promise<void> {
  if (entry.isFile) {
    const file = await readFileEntry(entry as LegacyFileSystemFileEntry);
    const relativePath = relativeDirectory
      ? `${relativeDirectory}/${file.name}`.replace(/^\/+/, "")
      : file.name;
    collector.add(fileToAcquired(file, relativePath));
    return;
  }
  if (!entry.isDirectory) return;
  const directory = entry as LegacyFileSystemDirectoryEntry;
  const reader = directory.createReader();
  for (;;) {
    const children = await readDirectoryEntries(reader);
    if (children.length === 0) return;
    for (const child of children) {
      await acquireEntry(
        child,
        child.isDirectory
          ? relativeDirectory
            ? `${relativeDirectory}/${child.name}`
            : child.name
          : relativeDirectory,
        collector,
      );
    }
  }
}

function readFileEntry(entry: LegacyFileSystemFileEntry) {
  return new Promise<File>((resolve, reject) => entry.file(resolve, reject));
}

async function acquireDirectoryHandle(
  directory: BrowserDirectoryHandle,
  relativeDirectory: string,
  collector: DirectoryFileCollector,
): Promise<void> {
  for await (const handle of directory.values()) {
    if (handle.kind === "file") {
      const file = await handle.getFile();
      collector.add(fileToAcquired(file, `${relativeDirectory}/${file.name}`));
    } else {
      await acquireDirectoryHandle(handle, `${relativeDirectory}/${handle.name}`, collector);
    }
  }
}

function readDirectoryEntries(reader: LegacyFileSystemDirectoryReader) {
  return new Promise<LegacyFileSystemEntry[]>((resolve, reject) =>
    reader.readEntries(resolve, reject),
  );
}

export function validateDirectoryFiles(
  files: readonly AcquiredFile[],
  requestedLimits?: FileImportDirectoryLimits,
): Required<FileImportDirectoryLimits> {
  const collector = new DirectoryFileCollector(requestedLimits);
  for (const file of files) collector.add(file);
  return collector.limits;
}

class DirectoryFileCollector {
  readonly files: AcquiredFile[] = [];
  readonly limits: Required<FileImportDirectoryLimits>;
  #totalBytes = 0;

  constructor(requestedLimits?: FileImportDirectoryLimits) {
    this.limits = normalizeDirectoryLimits(requestedLimits);
  }

  add(file: AcquiredFile) {
    const relativePath = file.relativePath;
    if (!relativePath) throw new Error("Directory files require a relative path.");
    validateRelativePath(relativePath, this.limits);
    if (!Number.isSafeInteger(file.blob.size) || file.blob.size < 0) {
      throw new Error("Directory file size must be a non-negative safe integer.");
    }
    if (file.blob.size > MAX_BROWSER_IMPORT_FILE_BYTES) {
      throw new Error("A directory file exceeds the browser upload policy.");
    }
    if (this.files.length + 1 > this.limits.maxFiles) {
      throw new Error("Directory file count exceeds the browser upload policy.");
    }
    const totalBytes = this.#totalBytes + file.blob.size;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > this.limits.maxBytes) {
      throw new Error("Directory byte size exceeds the browser upload policy.");
    }
    this.#totalBytes = totalBytes;
    this.files.push(file);
  }
}

function normalizeDirectoryLimits(
  requested: FileImportDirectoryLimits | undefined,
): Required<FileImportDirectoryLimits> {
  return {
    maxFiles: boundedDirectoryLimit(
      requested?.maxFiles,
      DEFAULT_BROWSER_DIRECTORY_LIMITS.maxFiles,
      "file count",
    ),
    maxBytes: boundedDirectoryLimit(
      requested?.maxBytes,
      DEFAULT_BROWSER_DIRECTORY_LIMITS.maxBytes,
      "byte",
    ),
    maxDepth: boundedDirectoryLimit(
      requested?.maxDepth,
      DEFAULT_BROWSER_DIRECTORY_LIMITS.maxDepth,
      "depth",
    ),
    maxFileNameBytes: boundedDirectoryLimit(
      requested?.maxFileNameBytes,
      DEFAULT_BROWSER_DIRECTORY_LIMITS.maxFileNameBytes,
      "file name",
    ),
  };
}

function boundedDirectoryLimit(value: number | undefined, maximum: number, label: string) {
  if (value === undefined) return maximum;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Directory ${label} limit must be a positive safe integer.`);
  }
  return Math.min(value, maximum);
}

function validateRelativePath(value: string, limits: Required<FileImportDirectoryLimits>) {
  if (
    !value ||
    value.startsWith("/") ||
    value.startsWith("\\") ||
    /^[a-z]:/i.test(value) ||
    value.includes("\\")
  ) {
    throw new Error("Directory files require a safe relative path.");
  }
  const segments = value.normalize("NFC").split("/");
  if (
    segments.length > limits.maxDepth ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error("Directory path exceeds the browser depth policy.");
  }
  if (
    segments.some(
      (segment) => new TextEncoder().encode(segment).byteLength > limits.maxFileNameBytes,
    )
  ) {
    throw new Error("Directory path segment exceeds the browser file-name policy.");
  }
}

function fileToAcquired(file: File, relativePath?: string): AcquiredFile {
  return {
    blob: file,
    fileName: file.name,
    relativePath,
    declaredMediaType: file.type || undefined,
    lastModified: file.lastModified,
  };
}

function preferredClipboardType(types: readonly string[]) {
  return (
    types.find((type) => type.startsWith("image/")) ??
    types.find((type) => type.startsWith("audio/") || type.startsWith("video/")) ??
    types.find((type) => type === "application/pdf") ??
    types.find((type) => type !== "text/html")
  );
}

function extensionForMediaType(mediaType: string) {
  const extensions: Record<string, string> = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "application/pdf": ".pdf",
    "text/plain": ".txt",
  };
  return extensions[mediaType] ?? "";
}

function arrayFrom<T>(value: ArrayLike<T>): T[] {
  return Array.from({ length: value.length }, (_, index) => value[index]);
}
