import { mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ByteRange } from "./ranges";

const STAGING_ID_PATTERN = /^[a-f0-9-]{36}$/;

export type UploadByteStream = AsyncIterable<Uint8Array> & {
  destroy?: (error?: Error) => void;
};

export function createFileImportStaging(rootDir: string) {
  const initialize = async () => {
    await mkdir(rootDir, { recursive: true, mode: 0o700 });
  };

  const directoryPath = (directoryId: string) => {
    assertStagingId(directoryId);
    return join(rootDir, directoryId);
  };

  const filePath = (directoryId: string, fileId: string) => {
    assertStagingId(fileId);
    return join(directoryPath(directoryId), `${fileId}.part`);
  };

  const createDirectory = async (directoryId: string) => {
    await mkdir(directoryPath(directoryId), { recursive: false, mode: 0o700 });
  };

  const createFile = async (directoryId: string, fileId: string) => {
    const handle = await open(filePath(directoryId, fileId), "wx", 0o600);
    await handle.close();
  };

  const writeRange = async ({
    directoryId,
    fileId,
    range,
    stream,
    duplicate,
    signal,
  }: {
    directoryId: string;
    fileId: string;
    range: ByteRange;
    stream: UploadByteStream;
    duplicate: boolean;
    signal?: AbortSignal;
  }) => {
    const handle = await open(filePath(directoryId, fileId), "r+");
    let received = 0;
    try {
      for await (const rawChunk of stream) {
        if (signal?.aborted) throw uploadError(409, "upload_cancelled", "Upload was cancelled.");
        const chunk = Buffer.from(rawChunk);
        if (received + chunk.byteLength > range.end - range.start) {
          throw uploadError(400, "range_size_mismatch", "Body exceeds Content-Range.");
        }
        if (duplicate) {
          const existing = Buffer.allocUnsafe(chunk.byteLength);
          const read = await handle.read(existing, 0, chunk.byteLength, range.start + received);
          if (read.bytesRead !== chunk.byteLength || !existing.equals(chunk)) {
            throw uploadError(
              409,
              "duplicate_range_mismatch",
              "Retried upload range does not match staged bytes.",
            );
          }
        } else {
          let written = 0;
          while (written < chunk.byteLength) {
            const result = await handle.write(
              chunk,
              written,
              chunk.byteLength - written,
              range.start + received + written,
            );
            if (result.bytesWritten < 1) {
              throw uploadError(507, "staging_write_failed", "Unable to persist upload bytes.");
            }
            written += result.bytesWritten;
          }
        }
        received += chunk.byteLength;
      }
      if (received !== range.end - range.start) {
        throw uploadError(400, "range_size_mismatch", "Body is shorter than Content-Range.");
      }
      if (!duplicate) await handle.sync();
      return received;
    } finally {
      await handle.close();
    }
  };

  const inspectPrefix = async (directoryId: string, fileId: string, maximum = 16 * 1024) => {
    const handle = await open(filePath(directoryId, fileId), "r");
    try {
      const buffer = Buffer.alloc(maximum);
      const read = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, read.bytesRead);
    } finally {
      await handle.close();
    }
  };

  const size = async (directoryId: string, fileId: string) =>
    (await stat(filePath(directoryId, fileId))).size;

  const removeDirectory = async (directoryId: string) => {
    await rm(directoryPath(directoryId), { recursive: true, force: true });
  };

  const listDirectoryIds = async () => {
    await initialize();
    return (await readdir(rootDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && STAGING_ID_PATTERN.test(entry.name))
      .map((entry) => entry.name);
  };

  return {
    rootDir,
    initialize,
    directoryPath,
    filePath,
    createDirectory,
    createFile,
    writeRange,
    inspectPrefix,
    size,
    removeDirectory,
    listDirectoryIds,
  };
}

function assertStagingId(value: string) {
  if (!STAGING_ID_PATTERN.test(value)) throw new Error("Invalid opaque staging identifier.");
}

function uploadError(status: number, code: string, message: string) {
  return Object.assign(new Error(message), { status, code });
}
