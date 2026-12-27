/**
 * Trust-boundary schemas for `daemon/src/backup/http-routes.ts` (issue #9
 * item 5(b) / U14).
 *
 * Every route here is origin-checked (`handleBackupHttpRoute` rejects a
 * disallowed `Origin` header before dispatch) and is issued by local control,
 * never by a peer daemon, so all five schemas are STRICT.
 *
 * `bundle` on `ImportBackupRequest` is the full portable-state dump (every
 * backed-up table) — modeling it field-for-field here would duplicate the
 * entire backup format and, worse, would have to be kept in lockstep with it
 * forever. This boundary only needs to prove the request is a well-formed
 * *envelope*: `bundle` is validated as a non-null object (so a caller cannot
 * smuggle a string/array/primitive past the JSON-body boundary as "the
 * bundle"), and its contents are left to `importBackup`'s own table-by-table
 * handling, which already tolerates unknown/legacy shapes.
 */
import { z } from "zod";
import type {
  ExportBackupRequest,
  ExportContentBearingBackupRequest,
  ImportBackupRequest,
  RestoreContentBearingBackupRequest,
  UpdateScheduledBackupConfigRequest,
} from "../backup";

export const exportBackupRequestSchema: z.ZodType<ExportBackupRequest> = z.strictObject({
  scope: z.enum(["local", "fleet"]).optional(),
});

const backupBundleEnvelopeSchema = z.record(z.string(), z.unknown());

export const importBackupRequestSchema: z.ZodType<ImportBackupRequest> = z.strictObject({
  bundle: backupBundleEnvelopeSchema,
  mode: z.literal("merge").optional(),
}) as unknown as z.ZodType<ImportBackupRequest>;

export const exportContentBearingBackupRequestSchema: z.ZodType<ExportContentBearingBackupRequest> =
  z.strictObject({
    archivePath: z.string(),
    passphrase: z.string(),
  });

export const restoreContentBearingBackupRequestSchema: z.ZodType<RestoreContentBearingBackupRequest> =
  z.strictObject({
    archivePath: z.string(),
    passphrase: z.string(),
    mode: z.enum(["merge", "clean"]).optional(),
    confirmClean: z.literal("DELETE_EXISTING_PORTABLE_STATE").optional(),
  });

export const updateScheduledBackupConfigRequestSchema: z.ZodType<UpdateScheduledBackupConfigRequest> =
  z.strictObject({
    enabled: z.boolean().optional(),
    scope: z.enum(["local", "fleet"]).optional(),
    intervalHours: z.number().optional(),
    destinationDir: z.string().optional(),
    retention: z
      .strictObject({
        maxBackups: z.number().optional(),
        maxAgeDays: z.number().optional(),
      })
      .optional(),
  });
