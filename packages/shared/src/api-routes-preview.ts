/**
 * Route table for preview environments.
 *
 * `getContextPreview` is a PURE read: it probes liveness fresh, but never
 * emits a delta and never persists. Only the daemon's shared tick emits
 * `preview` deltas — see docs/specs/preview-environment-spec.md, "Reads and
 * probes". A read that writes as a side effect is a shape this codebase has
 * been bitten by repeatedly.
 */

import { defineRoute } from "./api-routes";
import type {
  DestroyPreviewEnvironmentResponse,
  PreviewEnvironmentListResponse,
  PreviewEnvironmentResponse,
} from "./preview";

export const PREVIEW_ROUTES = {
  /** One context's environment. Absent `environment` when it has none. */
  getContextPreview: defineRoute<{ contextId: string }, void, void, PreviewEnvironmentResponse>(
    "GET",
    "/api/contexts/:contextId/preview",
  ),
  /** Every environment on the local host, orphans included. */
  listPreviews: defineRoute<void, void, void, PreviewEnvironmentListResponse>(
    "GET",
    "/api/preview",
  ),
  /**
   * Tear down one environment. Only valid while its worktree still exists:
   * `penv destroy` resolves the id from cwd and runs the repo's teardown.sh
   * from inside the worktree. Orphans whose path is gone are read-only until
   * penv grows `destroy --id`.
   */
  destroyPreview: defineRoute<{ penvId: string }, void, void, DestroyPreviewEnvironmentResponse>(
    "POST",
    "/api/preview/:penvId/destroy",
  ),
} as const;
