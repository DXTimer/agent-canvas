import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream, existsSync, type Stats } from "node:fs";
import { chmod, link, lstat, mkdir, open, realpath, unlink, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ContentBlobRecord } from "@agent-canvas/shared";
import type { ExternalDataDatabase } from "./database";
import { contentBlobFromRow } from "./records";

const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export type ContentStoreOptions = {
  db: ExternalDataDatabase;
  rootDir: string;
  locationId: string;
  storageClass?: ContentBlobRecord["storageClass"];
  evictable?: boolean;
  now: () => string;
};

export type ContentInstallResult = {
  blob: ContentBlobRecord;
  outcome: "created" | "reused";
};

export type ContentInstallOptions = {
  replicaKind?: "main" | "host";
  writeStorageClass?: ContentBlobRecord["storageClass"];
  writeEvictable?: boolean;
};

export async function withVerifiedRegularFile<T>({
  sourcePath,
  assertResolvedPathApproved,
  work,
}: {
  sourcePath: string;
  assertResolvedPathApproved: (resolvedPath: string) => void | Promise<void>;
  work: (source: FileHandle, metadata: Stats, resolvedPath: string) => Promise<T>;
}) {
  if (!Number.isSafeInteger(constants.O_NOFOLLOW) || constants.O_NOFOLLOW === 0) {
    throw new Error("This platform cannot safely open an approved file without following links.");
  }
  const source = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await source.stat();
    assertSupportedCaptureFile(before);
    const resolvedPath = await assertDescriptorStillNamesApprovedPath({
      source,
      sourcePath,
      expected: before,
      assertResolvedPathApproved,
    });
    const result = await work(source, before, resolvedPath);
    await assertDescriptorStillNamesApprovedPath({
      source,
      sourcePath,
      expected: before,
      assertResolvedPathApproved,
    });
    return { result, metadata: before, resolvedPath };
  } finally {
    await source.close();
  }
}

export function createContentStore(options: ContentStoreOptions) {
  const storageClass = options.storageClass ?? "managed";
  const evictable = options.evictable ?? storageClass === "cache";
  const temporaryDir = join(options.rootDir, "tmp");

  const blobPath = (sha256: string) => {
    assertSha256(sha256);
    return join(options.rootDir, "sha256", sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  };

  const recordInstalledBlob = ({
    sha256,
    sizeBytes,
    mediaType,
    outcome,
    replicaKind,
    writeStorageClass,
    writeEvictable,
  }: {
    sha256: string;
    sizeBytes: number;
    mediaType: string;
    outcome: ContentInstallResult["outcome"];
    replicaKind: "main" | "host";
    writeStorageClass: ContentBlobRecord["storageClass"];
    writeEvictable: boolean;
  }): ContentInstallResult => {
    const timestamp = options.now();
    options.db
      .prepare(
        `
        INSERT INTO content_blobs (
          sha256, size_bytes, media_type, storage_class, created_at, verified_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(sha256) DO UPDATE SET
          size_bytes = excluded.size_bytes,
          storage_class = CASE
            WHEN content_blobs.storage_class = 'managed' OR excluded.storage_class = 'managed'
              THEN 'managed'
            ELSE 'cache'
          END,
          verified_at = excluded.verified_at
      `,
      )
      .run(sha256, sizeBytes, mediaType, writeStorageClass, timestamp, timestamp);
    options.db
      .prepare(
        `
        INSERT INTO content_replicas (
          blob_sha256, location_kind, location_id, state,
          last_verified_at, last_accessed_at, evictable, error
        ) VALUES (?, ?, ?, 'ready', ?, ?, ?, NULL)
        ON CONFLICT(blob_sha256, location_kind, location_id) DO UPDATE SET
          state = 'ready',
          last_verified_at = excluded.last_verified_at,
          last_accessed_at = excluded.last_accessed_at,
          evictable = excluded.evictable,
          error = NULL
      `,
      )
      .run(sha256, replicaKind, options.locationId, timestamp, timestamp, writeEvictable ? 1 : 0);

    return {
      blob: contentBlobFromRow(
        options.db.prepare("SELECT * FROM content_blobs WHERE sha256 = ?").get(sha256) as Record<
          string,
          unknown
        >,
      ),
      outcome,
    };
  };

  const finalizeTemporaryBlob = async ({
    temporaryPath,
    sha256,
    sizeBytes,
    mediaType,
    expectedSha256,
    expectedSizeBytes,
    replicaKind = storageClass === "managed" ? "main" : "host",
    writeStorageClass = storageClass,
    writeEvictable = evictable,
  }: {
    temporaryPath: string;
    sha256: string;
    sizeBytes: number;
    mediaType: string;
    expectedSha256?: string;
    expectedSizeBytes?: number;
    replicaKind?: "main" | "host";
    writeStorageClass?: ContentBlobRecord["storageClass"];
    writeEvictable?: boolean;
  }): Promise<ContentInstallResult> => {
    if (expectedSha256 && sha256 !== expectedSha256) {
      await unlink(temporaryPath).catch(() => undefined);
      throw new Error(`Content hash mismatch: expected ${expectedSha256}, received ${sha256}`);
    }
    if (expectedSizeBytes !== undefined && sizeBytes !== expectedSizeBytes) {
      await unlink(temporaryPath).catch(() => undefined);
      throw new Error(
        `Content size mismatch: expected ${expectedSizeBytes}, received ${sizeBytes}`,
      );
    }
    const target = blobPath(sha256);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    let outcome: ContentInstallResult["outcome"];
    try {
      // Staging and CAS live below the same private root, so hard-linking is an
      // atomic no-replace install. Unlike rename(), link() cannot overwrite a
      // concurrently installed immutable blob.
      await link(temporaryPath, target);
      // Publication is irreversible: another installer may already have
      // observed and reused this inode. Permission tightening and staging-link
      // cleanup are best-effort and must never remove the published target.
      await chmod(target, 0o400).catch(() => undefined);
      await unlink(temporaryPath).catch(() => undefined);
      outcome = "created";
    } catch (error) {
      if (!isAlreadyExistsError(error)) {
        await unlink(temporaryPath).catch(() => undefined);
        throw error;
      }
      const existing = await lstat(target);
      // A second link is temporarily expected while the winning install drops
      // its staging link. More links indicate a violated private-CAS policy.
      if (
        !existing.isFile() ||
        existing.isSymbolicLink() ||
        existing.nlink > 2 ||
        existing.size !== sizeBytes
      ) {
        await unlink(temporaryPath).catch(() => undefined);
        throw new Error(`Content-addressed blob collision or corruption: ${sha256}`, {
          cause: error,
        });
      }
      const existingHash = await hashFile(target);
      if (existingHash !== sha256) {
        await unlink(temporaryPath).catch(() => undefined);
        throw new Error(`Existing content-addressed blob failed verification: ${sha256}`, {
          cause: error,
        });
      }
      await unlink(temporaryPath).catch(() => undefined);
      outcome = "reused";
    }

    return recordInstalledBlob({
      sha256,
      sizeBytes,
      mediaType,
      outcome,
      replicaKind,
      writeStorageClass,
      writeEvictable,
    });
  };

  const putFile = async (sourcePath: string, mediaType: string): Promise<ContentBlobRecord> => {
    const sourceStat = await lstat(sourcePath);
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink())
      throw new Error(`Managed content must be a regular file: ${sourcePath}`);
    await mkdir(temporaryDir, { recursive: true, mode: 0o700 });
    const temporaryPath = join(temporaryDir, randomUUID());
    const hash = createHash("sha256");
    let sizeBytes = 0;
    const hasher = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        sizeBytes += chunk.byteLength;
        callback(null, chunk);
      },
    });

    try {
      await pipeline(
        createReadStream(sourcePath),
        hasher,
        createWriteStream(temporaryPath, { mode: 0o600, flags: "wx" }),
      );
      return (
        await finalizeTemporaryBlob({
          temporaryPath,
          sha256: hash.digest("hex"),
          sizeBytes,
          mediaType,
        })
      ).blob;
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  };

  const putFileWithOutcome = async (
    sourcePath: string,
    mediaType: string,
    install: ContentInstallOptions = {},
  ): Promise<ContentInstallResult> => {
    const sourceStat = await lstat(sourcePath);
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink())
      throw new Error(`Managed content must be a regular file: ${sourcePath}`);
    await mkdir(temporaryDir, { recursive: true, mode: 0o700 });
    const temporaryPath = join(temporaryDir, randomUUID());
    const hash = createHash("sha256");
    let sizeBytes = 0;
    const hasher = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        sizeBytes += chunk.byteLength;
        callback(null, chunk);
      },
    });

    try {
      await pipeline(
        createReadStream(sourcePath),
        hasher,
        createWriteStream(temporaryPath, { mode: 0o600, flags: "wx" }),
      );
      return await finalizeTemporaryBlob({
        temporaryPath,
        sha256: hash.digest("hex"),
        sizeBytes,
        mediaType,
        ...install,
      });
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  };

  /**
   * Installs bytes from an already-open regular file. Security-sensitive
   * callers can open with O_NOFOLLOW, validate the descriptor with fstat, and
   * keep this same descriptor pinned throughout ingestion instead of reopening
   * a path that an untrusted process could swap.
   */
  const putOpenedFileWithOutcome = async (
    source: FileHandle,
    mediaType: string,
    install: ContentInstallOptions = {},
  ): Promise<ContentInstallResult> => {
    const sourceStat = await source.stat();
    assertSupportedCaptureFile(sourceStat);
    await mkdir(temporaryDir, { recursive: true, mode: 0o700 });
    const temporaryPath = join(temporaryDir, randomUUID());
    const hash = createHash("sha256");
    let sizeBytes = 0;
    const hasher = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        sizeBytes += chunk.byteLength;
        callback(null, chunk);
      },
    });

    try {
      await pipeline(
        source.createReadStream({ autoClose: false, start: 0 }),
        hasher,
        createWriteStream(temporaryPath, { mode: 0o600, flags: "wx" }),
      );
      const finalStat = await source.stat();
      assertSupportedCaptureFile(finalStat);
      if (sizeBytes !== sourceStat.size) {
        throw new Error("Opened managed content changed during ingestion.");
      }
      assertStableFileMetadata(sourceStat, finalStat);
      return await finalizeTemporaryBlob({
        temporaryPath,
        sha256: hash.digest("hex"),
        sizeBytes,
        mediaType,
        ...install,
      });
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  };

  /**
   * Publishes a private staging file into CAS without making a second
   * full-size copy. The file is opened without following its final path
   * component, hashed through that descriptor, made read-only, and then
   * hard-linked. The target inode is compared with the still-open descriptor,
   * so replacing the staging pathname cannot publish different bytes.
   *
   * Staging and CAS must be on the same filesystem. Deployments intentionally
   * keep both below the daemon data root to preserve atomic no-copy install.
   */
  const installPrivateFileWithOutcome = async ({
    sourcePath,
    mediaType,
    expectedSha256,
    expectedSizeBytes,
    replicaKind = "main",
    writeStorageClass = "managed",
    writeEvictable = false,
  }: {
    sourcePath: string;
    mediaType: string;
    expectedSha256?: string;
    expectedSizeBytes: number;
    replicaKind?: "main" | "host";
    writeStorageClass?: ContentBlobRecord["storageClass"];
    writeEvictable?: boolean;
  }): Promise<ContentInstallResult> => {
    if (expectedSha256) assertSha256(expectedSha256);
    const source = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await source.stat();
      if (!before.isFile()) {
        throw new Error("Managed content must be a regular non-symlink file.");
      }
      if (before.size !== expectedSizeBytes) {
        throw contentValidationError(
          "content_size_mismatch",
          `Content size mismatch: expected ${expectedSizeBytes}, received ${before.size}`,
        );
      }
      const hash = createHash("sha256");
      let sizeBytes = 0;
      for await (const chunk of source.createReadStream({ autoClose: false, start: 0 })) {
        hash.update(chunk);
        sizeBytes += chunk.byteLength;
      }
      const sha256 = hash.digest("hex");
      if (sizeBytes !== expectedSizeBytes) {
        throw contentValidationError(
          "content_size_mismatch",
          `Content size mismatch: expected ${expectedSizeBytes}, received ${sizeBytes}`,
        );
      }
      if (expectedSha256 && sha256 !== expectedSha256) {
        throw contentValidationError(
          "content_hash_mismatch",
          `Content hash mismatch: expected ${expectedSha256}, received ${sha256}`,
        );
      }
      const afterHash = await source.stat();
      if (
        !afterHash.isFile() ||
        afterHash.size !== before.size ||
        afterHash.mtimeMs !== before.mtimeMs ||
        afterHash.ctimeMs !== before.ctimeMs
      ) {
        throw new Error("Private staged content changed during verification.");
      }
      // The importer owns this private inode and no further writes are valid
      // after finalization begins. Tightening it before publication protects
      // the CAS hard link, which refers to the same inode.
      await source.chmod(0o400);

      const target = blobPath(sha256);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      let outcome: ContentInstallResult["outcome"];
      try {
        await link(sourcePath, target);
        const [openedStat, targetStat] = await Promise.all([source.stat(), lstat(target)]);
        if (
          !targetStat.isFile() ||
          targetStat.isSymbolicLink() ||
          targetStat.dev !== openedStat.dev ||
          targetStat.ino !== openedStat.ino ||
          targetStat.size !== sizeBytes
        ) {
          await unlink(target).catch(() => undefined);
          throw new Error("Private staged content changed before CAS publication.");
        }
        await chmod(target, 0o400).catch(() => undefined);
        outcome = "created";
      } catch (error) {
        if (!isAlreadyExistsError(error)) throw error;
        const existing = await lstat(target);
        if (
          !existing.isFile() ||
          existing.isSymbolicLink() ||
          existing.nlink > 2 ||
          existing.size !== sizeBytes
        ) {
          throw new Error(`Content-addressed blob collision or corruption: ${sha256}`, {
            cause: error,
          });
        }
        if ((await hashFile(target)) !== sha256) {
          throw new Error(`Existing content-addressed blob failed verification: ${sha256}`, {
            cause: error,
          });
        }
        outcome = "reused";
      }

      return recordInstalledBlob({
        sha256,
        sizeBytes,
        mediaType,
        outcome,
        replicaKind,
        writeStorageClass,
        writeEvictable,
      });
    } finally {
      await source.close();
    }
  };

  const putBytes = async (bytes: Uint8Array, mediaType: string): Promise<ContentBlobRecord> => {
    await mkdir(temporaryDir, { recursive: true, mode: 0o700 });
    const temporaryPath = join(temporaryDir, randomUUID());
    try {
      await writeFile(temporaryPath, bytes, { mode: 0o600, flag: "wx" });
      return (
        await finalizeTemporaryBlob({
          temporaryPath,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          sizeBytes: bytes.byteLength,
          mediaType,
        })
      ).blob;
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  };

  const putBytesWithOutcome = async (
    bytes: Uint8Array,
    mediaType: string,
    install: ContentInstallOptions = {},
  ): Promise<ContentInstallResult> => {
    await mkdir(temporaryDir, { recursive: true, mode: 0o700 });
    const temporaryPath = join(temporaryDir, randomUUID());
    try {
      await writeFile(temporaryPath, bytes, { mode: 0o600, flag: "wx" });
      return await finalizeTemporaryBlob({
        temporaryPath,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        sizeBytes: bytes.byteLength,
        mediaType,
        ...install,
      });
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  };

  const putStreamWithOutcome = async ({
    stream,
    mediaType,
    expectedSha256,
    expectedSizeBytes,
    replicaKind = "host",
    writeStorageClass = "cache",
    writeEvictable = true,
  }: {
    stream: NodeJS.ReadableStream;
    mediaType: string;
    expectedSha256: string;
    expectedSizeBytes?: number;
    replicaKind?: "main" | "host";
    writeStorageClass?: ContentBlobRecord["storageClass"];
    writeEvictable?: boolean;
  }): Promise<ContentInstallResult> => {
    assertSha256(expectedSha256);
    await mkdir(temporaryDir, { recursive: true, mode: 0o700 });
    const temporaryPath = join(temporaryDir, randomUUID());
    const hash = createHash("sha256");
    let sizeBytes = 0;
    const hasher = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        sizeBytes += chunk.byteLength;
        callback(null, chunk);
      },
    });
    try {
      await pipeline(
        stream,
        hasher,
        createWriteStream(temporaryPath, { mode: 0o600, flags: "wx" }),
      );
      return await finalizeTemporaryBlob({
        temporaryPath,
        sha256: hash.digest("hex"),
        sizeBytes,
        mediaType,
        expectedSha256,
        expectedSizeBytes,
        replicaKind,
        writeStorageClass,
        writeEvictable,
      });
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  };

  const putStream = async (
    input: Parameters<typeof putStreamWithOutcome>[0],
  ): Promise<ContentBlobRecord> => (await putStreamWithOutcome(input)).blob;

  const has = async (sha256: string) => {
    const path = blobPath(sha256);
    if (!existsSync(path)) return false;
    const metadata = await lstat(path);
    return metadata.isFile() && !metadata.isSymbolicLink();
  };

  const verify = async (sha256: string) => {
    const record = get(sha256);
    if (!record) return false;
    if (!(await has(sha256))) {
      options.db
        .prepare(
          `
          UPDATE content_replicas
          SET state = 'missing', error = ?
          WHERE blob_sha256 = ? AND location_id = ?
        `,
        )
        .run("Blob is missing from content-addressed storage.", sha256, options.locationId);
      return false;
    }
    const path = blobPath(sha256);
    const metadata = await lstat(path);
    const valid = metadata.size === record.sizeBytes && (await hashFile(path)) === sha256;
    const timestamp = options.now();
    options.db
      .prepare(
        `
        UPDATE content_replicas
        SET state = ?, last_verified_at = ?, error = ?
        WHERE blob_sha256 = ? AND location_id = ?
      `,
      )
      .run(
        valid ? "ready" : "corrupt",
        timestamp,
        valid ? null : "Blob failed size or SHA-256 verification.",
        sha256,
        options.locationId,
      );
    return valid;
  };

  const discardEvictableReplica = async (sha256: string, reason: string) => {
    assertSha256(sha256);
    const normalizedReason = reason.trim();
    if (!normalizedReason || normalizedReason.length > 300 || /[\r\n]/.test(normalizedReason)) {
      throw new Error("Invalid content replica discard reason.");
    }
    const replica = options.db
      .prepare(
        `SELECT replica.evictable, replica.state, blob.storage_class
         FROM content_replicas replica
         JOIN content_blobs blob ON blob.sha256 = replica.blob_sha256
         WHERE replica.blob_sha256 = ? AND replica.location_id = ?`,
      )
      .get(sha256, options.locationId) as
      | { evictable?: unknown; state?: unknown; storage_class?: unknown }
      | undefined;
    if (
      !replica ||
      Number(replica.evictable) !== 1 ||
      replica.storage_class !== "cache" ||
      !["missing", "corrupt"].includes(String(replica.state))
    ) {
      throw new Error("Only a missing or corrupt evictable cache replica may be discarded.");
    }
    await unlink(blobPath(sha256)).catch((error: unknown) => {
      if (!isMissingError(error)) throw error;
    });
    options.db
      .prepare(
        `UPDATE content_replicas
         SET state = 'missing', error = ?
         WHERE blob_sha256 = ? AND location_id = ?`,
      )
      .run(normalizedReason, sha256, options.locationId);
  };

  const get = (sha256: string): ContentBlobRecord | undefined => {
    assertSha256(sha256);
    const row = options.db.prepare("SELECT * FROM content_blobs WHERE sha256 = ?").get(sha256);
    return row ? contentBlobFromRow(row as Record<string, unknown>) : undefined;
  };

  const touch = (sha256: string) => {
    assertSha256(sha256);
    options.db
      .prepare(
        `
        UPDATE content_replicas
        SET last_accessed_at = ?
        WHERE blob_sha256 = ? AND location_id = ?
      `,
      )
      .run(options.now(), sha256, options.locationId);
  };

  return {
    blobPath,
    putFile,
    putFileWithOutcome,
    putOpenedFileWithOutcome,
    installPrivateFileWithOutcome,
    putBytes,
    putBytesWithOutcome,
    putStream,
    putStreamWithOutcome,
    has,
    verify,
    discardEvictableReplica,
    get,
    touch,
  };
}

export function assertSha256(value: string) {
  if (!SHA256_PATTERN.test(value)) throw new Error("Invalid SHA-256 content identifier.");
}

export function mediaTypeForPath(path: string) {
  const extension = path.toLowerCase().split(".").pop();
  const known: Record<string, string> = {
    avif: "image/avif",
    csv: "text/csv",
    gif: "image/gif",
    jpeg: "image/jpeg",
    jpg: "image/jpeg",
    json: "application/json",
    md: "text/markdown",
    pdf: "application/pdf",
    png: "image/png",
    svg: "image/svg+xml",
    txt: "text/plain",
    webp: "image/webp",
  };
  return extension ? (known[extension] ?? "application/octet-stream") : "application/octet-stream";
}

async function hashFile(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function assertSupportedCaptureFile(metadata: Stats) {
  if (!metadata.isFile()) {
    throw new Error("Managed content must be an opened regular file.");
  }
  if (metadata.nlink !== 1) {
    throw new Error("Managed capture rejects hardlinked files.");
  }
}

async function assertDescriptorStillNamesApprovedPath({
  source,
  sourcePath,
  expected,
  assertResolvedPathApproved,
}: {
  source: FileHandle;
  sourcePath: string;
  expected: Stats;
  assertResolvedPathApproved: (resolvedPath: string) => void | Promise<void>;
}) {
  const descriptorMetadata = await source.stat();
  assertSupportedCaptureFile(descriptorMetadata);
  assertStableFileMetadata(expected, descriptorMetadata);

  const resolvedPath = await realpath(sourcePath);
  await assertResolvedPathApproved(resolvedPath);
  const pathMetadata = await lstat(resolvedPath);
  if (
    !pathMetadata.isFile() ||
    pathMetadata.isSymbolicLink() ||
    pathMetadata.dev !== descriptorMetadata.dev ||
    pathMetadata.ino !== descriptorMetadata.ino
  ) {
    throw new Error("Managed capture source path changed during ingestion.");
  }
  return resolvedPath;
}

function assertStableFileMetadata(expected: Stats, actual: Stats) {
  if (
    actual.dev !== expected.dev ||
    actual.ino !== expected.ino ||
    actual.size !== expected.size ||
    actual.mtimeMs !== expected.mtimeMs ||
    actual.ctimeMs !== expected.ctimeMs ||
    actual.nlink !== expected.nlink
  ) {
    throw new Error("Managed capture source changed during ingestion.");
  }
}

function contentValidationError(
  code: "content_hash_mismatch" | "content_size_mismatch",
  message: string,
) {
  return Object.assign(new Error(message), { code });
}

function isAlreadyExistsError(error: unknown) {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as Error & { code?: string }).code === "EEXIST"
  );
}

function isMissingError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}
