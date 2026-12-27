/**
 * Route table for the `backup` subsystem (Issue #9 item 5(a) rollout). Covers
 * every endpoint `daemon/src/backup/http-routes.ts` handles today — portable
 * backup export/import, content-bearing backup export/restore, and the
 * scheduled-backup surface (schedule config, manual run, retry/validate/
 * restore of a specific scheduled backup).
 *
 * The three `/api/backups/scheduled/:backupId/:action` endpoints were one
 * combined regex in the pre-migration handler (`(retry|validate|restore)`);
 * they are three separate table entries here since `matchApiRoute` matches
 * one literal path template per route, same as every other multi-action
 * static-suffix group already split out in `api-routes-sessions.ts`.
 */

import { defineRoute } from "./api-routes";
import type {
  ContentBearingBackupResult,
  ContentBearingRestoreResult,
  ExportBackupRequest,
  ExportBackupResponse,
  ExportContentBearingBackupRequest,
  ImportBackupRequest,
  ImportBackupResult,
  RestoreContentBearingBackupRequest,
  ScheduledBackupRecord,
  ScheduledBackupRestoreResponse,
  ScheduledBackupStateResponse,
  ScheduledBackupValidationResponse,
  UpdateScheduledBackupConfigRequest,
} from "./index";

export const BACKUP_ROUTES = {
  exportBackup: defineRoute<void, void, ExportBackupRequest, ExportBackupResponse>(
    "POST",
    "/api/backups/export",
  ),
  importBackup: defineRoute<void, void, ImportBackupRequest, ImportBackupResult>(
    "POST",
    "/api/backups/import",
  ),
  exportContentBackup: defineRoute<
    void,
    void,
    ExportContentBearingBackupRequest,
    ContentBearingBackupResult
  >("POST", "/api/backups/content/export"),
  restoreContentBackup: defineRoute<
    void,
    void,
    RestoreContentBearingBackupRequest,
    ContentBearingRestoreResult
  >("POST", "/api/backups/content/restore"),
  scheduledBackupState: defineRoute<void, void, void, ScheduledBackupStateResponse>(
    "GET",
    "/api/backups/schedule",
  ),
  updateScheduledBackupConfig: defineRoute<
    void,
    void,
    UpdateScheduledBackupConfigRequest,
    ScheduledBackupStateResponse
  >("PATCH", "/api/backups/schedule"),
  runScheduledBackup: defineRoute<void, void, void, ScheduledBackupRecord>(
    "POST",
    "/api/backups/run",
  ),
  retryScheduledBackup: defineRoute<{ backupId: string }, void, void, ScheduledBackupRecord>(
    "POST",
    "/api/backups/scheduled/:backupId/retry",
  ),
  validateScheduledBackup: defineRoute<
    { backupId: string },
    void,
    void,
    ScheduledBackupValidationResponse
  >("POST", "/api/backups/scheduled/:backupId/validate"),
  restoreScheduledBackup: defineRoute<
    { backupId: string },
    void,
    void,
    ScheduledBackupRestoreResponse
  >("POST", "/api/backups/scheduled/:backupId/restore"),
} as const;
