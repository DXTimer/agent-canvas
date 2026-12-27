/**
 * Route table for the `file-import` subsystem (Issue #9 item 5(a) rollout) —
 * every endpoint `daemon/src/external-data/file-import/http-routes.ts`
 * dispatches. That handler owns TWO logical domains behind one origin-check
 * gate: `/api/file-imports/*` and the saved-image-edit surface, which is
 * reachable under three different path shapes (`/api/image-edits/*`,
 * `/api/source-items/:id/image-edit`, and
 * `/api/source-revisions/:id/image-edit(/document)?`). The combined
 * ownership gate (`isFileImportRoute` / `isImageEditRoute`) stays a plain
 * `startsWith`/regex test in the daemon file, exactly as before — it decides
 * whether this handler owns the path at all, before any individual route is
 * matched, the same way `isWorkflowRequestPath` does for the workflow
 * handler. Only the per-route dispatch below it is converted.
 *
 * `finalizeSavedImageEdit`/`getSavedImageEdit`/`getCurrentSavedImageEdit`
 * responses are wrapped in an ad hoc `{ imageEdit, contentUrl }` shape
 * (`imageEditMetadata` in the daemon file) that has no corresponding
 * `@agent-canvas/shared` type, so those — along with the other daemon-local
 * shapes here — carry `unknown` per the rollout's rule against inventing
 * shared type names for types that were never shared in the first place.
 */

import { defineRoute } from "./api-routes";
import type {
  CreateFileImportRequest,
  CreateFileImportResponse,
  FileImportView,
  FinalizeFileImportResponse,
  RetryFileImportResponse,
  UploadFileImportContentResponse,
} from "./file-import";
import type { CreateSavedImageEditRequest, CreateSavedImageEditResponse } from "./image-edit";

export const FILE_IMPORT_ROUTES = {
  // --- saved image edits --------------------------------------------------
  createSavedImageEdit: defineRoute<
    void,
    void,
    CreateSavedImageEditRequest,
    CreateSavedImageEditResponse
  >("POST", "/api/image-edits"),
  uploadSavedImageEditContent: defineRoute<
    { importId: string; fileId: string },
    void,
    void,
    UploadFileImportContentResponse
  >("PUT", "/api/image-edits/:importId/files/:fileId/content"),
  finalizeSavedImageEdit: defineRoute<{ importId: string }, void, void, unknown>(
    "POST",
    "/api/image-edits/:importId/finalize",
  ),
  getStagedImageEdit: defineRoute<{ importId: string }, void, void, FileImportView>(
    "GET",
    "/api/image-edits/:importId",
  ),
  getCurrentSavedImageEdit: defineRoute<{ sourceItemId: string }, void, void, unknown>(
    "GET",
    "/api/source-items/:sourceItemId/image-edit",
  ),
  getSavedImageEdit: defineRoute<{ sourceRevisionId: string }, void, void, unknown>(
    "GET",
    "/api/source-revisions/:sourceRevisionId/image-edit",
  ),
  /** Binary document response (streamed file), not JSON — GET or HEAD. */
  getSavedImageEditDocument: defineRoute<{ sourceRevisionId: string }, void, void, unknown>(
    "GET",
    "/api/source-revisions/:sourceRevisionId/image-edit/document",
  ),

  // --- file imports --------------------------------------------------------
  listFileImports: defineRoute<void, void, void, FileImportView[]>("GET", "/api/file-imports"),
  createFileImport: defineRoute<void, void, CreateFileImportRequest, CreateFileImportResponse>(
    "POST",
    "/api/file-imports",
  ),
  uploadFileImportContent: defineRoute<
    { importId: string; fileId: string },
    void,
    void,
    UploadFileImportContentResponse
  >("PUT", "/api/file-imports/:importId/files/:fileId/content"),
  finalizeFileImport: defineRoute<{ importId: string }, void, void, FinalizeFileImportResponse>(
    "POST",
    "/api/file-imports/:importId/finalize",
  ),
  retryFileImport: defineRoute<{ importId: string }, void, void, RetryFileImportResponse>(
    "POST",
    "/api/file-imports/:importId/retry",
  ),
  pauseFileImport: defineRoute<{ importId: string }, void, void, FileImportView>(
    "POST",
    "/api/file-imports/:importId/pause",
  ),
  getFileImport: defineRoute<{ importId: string }, void, void, FileImportView>(
    "GET",
    "/api/file-imports/:importId",
  ),
  cancelFileImport: defineRoute<{ importId: string }, void, void, FileImportView>(
    "DELETE",
    "/api/file-imports/:importId",
  ),
} as const;
