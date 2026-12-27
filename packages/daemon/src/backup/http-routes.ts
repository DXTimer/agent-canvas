import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  ExportBackupRequest,
  ExportBackupResponse,
  ExportContentBearingBackupRequest,
  ImportBackupRequest,
  ImportBackupResult,
  ContentBearingBackupResult,
  ContentBearingRestoreResult,
  RestoreContentBearingBackupRequest,
  ScheduledBackupRecord,
  ScheduledBackupRestoreResponse,
  ScheduledBackupStateResponse,
  ScheduledBackupValidationResponse,
  UpdateScheduledBackupConfigRequest,
} from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import { BACKUP_ROUTES } from "@agent-canvas/shared/api-routes";
import { httpError, readValidatedJson, sendJson } from "../http";
import {
  exportBackupRequestSchema,
  exportContentBearingBackupRequestSchema,
  importBackupRequestSchema,
  restoreContentBearingBackupRequestSchema,
  updateScheduledBackupConfigRequestSchema,
} from "@agent-canvas/shared/schemas/backup";

type BackupHttpRouteActions = {
  exportBackup: (request?: ExportBackupRequest) => Promise<ExportBackupResponse>;
  importBackup: (request: ImportBackupRequest) => Promise<ImportBackupResult>;
  exportContentBackup: (
    request: ExportContentBearingBackupRequest,
  ) => Promise<ContentBearingBackupResult>;
  restoreContentBackup: (
    request: RestoreContentBearingBackupRequest,
  ) => Promise<ContentBearingRestoreResult>;
  scheduledBackupState: () => ScheduledBackupStateResponse;
  updateScheduledBackupConfig: (
    request: UpdateScheduledBackupConfigRequest,
  ) => Promise<ScheduledBackupStateResponse>;
  runScheduledBackup: () => Promise<ScheduledBackupRecord>;
  retryScheduledBackup: (backupId: string) => Promise<ScheduledBackupRecord>;
  validateScheduledBackup: (backupId: string) => Promise<ScheduledBackupValidationResponse>;
  restoreScheduledBackup: (backupId: string) => Promise<ScheduledBackupRestoreResponse>;
};

export async function handleBackupHttpRoute({
  request,
  response,
  url,
  actions,
  allowedOrigins,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: BackupHttpRouteActions;
  allowedOrigins: string[];
}) {
  const method = request.method ?? "";
  if (
    !Object.values(BACKUP_ROUTES).some((route) =>
      matchApiRoute<unknown>(route, method, url.pathname),
    )
  )
    return false;
  const origin = singleHeader(request.headers.origin);
  if (origin && !allowedOrigins.includes(origin)) {
    throw httpError(403, "Backup origin is not allowed.");
  }

  if (matchApiRoute(BACKUP_ROUTES.exportBackup, method, url.pathname)) {
    // `exportBackup` already treats an absent body as "no filter": validate
    // through the optional form directly rather than defaulting to `{}`
    // ourselves, so an empty body and an explicit `{}` are handled identically.
    const body = await readValidatedJson(request, exportBackupRequestSchema.optional());
    sendJson(response, await actions.exportBackup(body));
    return true;
  }

  if (matchApiRoute(BACKUP_ROUTES.importBackup, method, url.pathname)) {
    const body = await readValidatedJson(request, importBackupRequestSchema);
    sendJson(response, await actions.importBackup(body));
    return true;
  }

  if (matchApiRoute(BACKUP_ROUTES.exportContentBackup, method, url.pathname)) {
    const body = await readValidatedJson(request, exportContentBearingBackupRequestSchema);
    sendJson(response, await actions.exportContentBackup(body), 201);
    return true;
  }

  if (matchApiRoute(BACKUP_ROUTES.restoreContentBackup, method, url.pathname)) {
    const body = await readValidatedJson(request, restoreContentBearingBackupRequestSchema);
    if (body.mode === "clean" && body.confirmClean !== "DELETE_EXISTING_PORTABLE_STATE") {
      throw httpError(400, "Clean content restore requires explicit destructive confirmation.");
    }
    sendJson(response, await actions.restoreContentBackup(body));
    return true;
  }

  if (matchApiRoute(BACKUP_ROUTES.scheduledBackupState, method, url.pathname)) {
    sendJson(response, actions.scheduledBackupState());
    return true;
  }

  if (matchApiRoute(BACKUP_ROUTES.updateScheduledBackupConfig, method, url.pathname)) {
    const body = await readValidatedJson(request, updateScheduledBackupConfigRequestSchema);
    sendJson(response, await actions.updateScheduledBackupConfig(body));
    return true;
  }

  if (matchApiRoute(BACKUP_ROUTES.runScheduledBackup, method, url.pathname)) {
    sendJson(response, await actions.runScheduledBackup(), 201);
    return true;
  }

  const retryScheduledParams = matchApiRoute(
    BACKUP_ROUTES.retryScheduledBackup,
    method,
    url.pathname,
  );
  if (retryScheduledParams) {
    const backupId = decodeURIComponent(retryScheduledParams.backupId);
    sendJson(response, await actions.retryScheduledBackup(backupId), 201);
    return true;
  }

  const validateScheduledParams = matchApiRoute(
    BACKUP_ROUTES.validateScheduledBackup,
    method,
    url.pathname,
  );
  if (validateScheduledParams) {
    const backupId = decodeURIComponent(validateScheduledParams.backupId);
    sendJson(response, await actions.validateScheduledBackup(backupId));
    return true;
  }

  const restoreScheduledParams = matchApiRoute(
    BACKUP_ROUTES.restoreScheduledBackup,
    method,
    url.pathname,
  );
  if (restoreScheduledParams) {
    const backupId = decodeURIComponent(restoreScheduledParams.backupId);
    sendJson(response, await actions.restoreScheduledBackup(backupId));
    return true;
  }

  return false;
}

function singleHeader(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}
