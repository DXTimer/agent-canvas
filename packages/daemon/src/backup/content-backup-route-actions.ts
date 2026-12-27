import { dirname } from "node:path";
import { lstat, realpath } from "node:fs/promises";
import type {
  ContentBearingBackupResult,
  ContentBearingRestoreResult,
  ExportContentBearingBackupRequest,
  RestoreContentBearingBackupRequest,
} from "@agent-canvas/shared";

export type ContentBackupRouteActionsDeps = {
  assertLocalWritable: (action: string) => void;
  assertLocalPathApproved: (path: string, label: string) => void;
  contentBearingBackup: {
    exportArchive: (input: {
      archivePath: string;
      passphrase: string;
    }) => Promise<ContentBearingBackupResult>;
    restoreArchive: (input: {
      archivePath: string;
      passphrase: string;
      mode?: RestoreContentBearingBackupRequest["mode"];
    }) => Promise<ContentBearingRestoreResult>;
  };
  /** Runs after a successful restore: rebuild the source-search index + reconcile derivatives. */
  onRestoreComplete: () => void | Promise<void>;
};

/**
 * Verbatim extraction of the two `createDaemonHttpServer({ backupActions })`
 * inline closures for the content-bearing (blob-inclusive) backup routes.
 */
export function createContentBackupRouteActions({
  assertLocalWritable,
  assertLocalPathApproved,
  contentBearingBackup,
  onRestoreComplete,
}: ContentBackupRouteActionsDeps) {
  const exportContentBackup = async ({
    archivePath,
    passphrase,
  }: ExportContentBearingBackupRequest): Promise<ContentBearingBackupResult> => {
    assertLocalWritable("Content backup export");
    assertLocalPathApproved(archivePath, "Content backup destination");
    const resolvedParent = await realpath(dirname(archivePath));
    assertLocalPathApproved(resolvedParent, "Content backup destination");
    return contentBearingBackup.exportArchive({ archivePath, passphrase });
  };

  const restoreContentBackup = async ({
    archivePath,
    passphrase,
    mode = "merge",
    confirmClean,
  }: RestoreContentBearingBackupRequest): Promise<ContentBearingRestoreResult> => {
    assertLocalWritable("Content backup restore");
    assertLocalPathApproved(archivePath, "Content backup source");
    const source = await lstat(archivePath);
    if (!source.isFile() || source.isSymbolicLink()) {
      throw new Error("Content backup source must be a regular, non-symlink file.");
    }
    assertLocalPathApproved(await realpath(archivePath), "Content backup source");
    if (mode === "clean" && confirmClean !== "DELETE_EXISTING_PORTABLE_STATE") {
      throw new Error("Clean content restore requires explicit destructive confirmation.");
    }
    const result = await contentBearingBackup.restoreArchive({ archivePath, passphrase, mode });
    await onRestoreComplete();
    return result;
  };

  return { exportContentBackup, restoreContentBackup };
}
