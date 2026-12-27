/**
 * Route table for the source-lifecycle surface of the `external-data`
 * subsystem (Issue #9 item 5(a) rollout) — every endpoint
 * `daemon/src/external-data/lifecycle/http-routes.ts` dispatches: revision
 * content, soft-delete/restore/purge previews and mutations, and source
 * origin bindings.
 *
 * Several responses here are daemon-local preview/mutation shapes with no
 * corresponding `@agent-canvas/shared` type (`SourceDeletePreview`,
 * `SourceRestorePreview`, `SourcePurgePreview`, the soft-delete/restore/purge
 * mutation results, and the content-gc summary) — those carry `unknown` per
 * the rollout's rule against inventing shared type names for types that were
 * never shared in the first place; the daemon handler keeps calling its
 * lifecycle/origins/gc modules directly rather than through `readRouteJson`.
 *
 * Note: `packages/shared/src/api-routes-external-data.ts` (a sibling batch's
 * table for `external-data/http-routes.ts`) also declares client-facing
 * entries for the `/api/source-items/*` paths, for its own client's
 * `apiPath` use — that file explicitly documents it does not own dispatch
 * for them. This table is the one `lifecycle/http-routes.ts` actually
 * dispatches through.
 */

import { defineRoute } from "./api-routes";
import type {
  SourceOriginAvailability,
  SourceOriginBindingRecord,
  SourceOriginKind,
} from "./external-data";

export const SOURCE_LIFECYCLE_ROUTES = {
  getSourceRevisionContent: defineRoute<{ sourceRevisionId: string }, void, void, unknown>(
    "GET",
    "/api/source-revisions/:sourceRevisionId/content",
  ),
  sourceItemDeletePreview: defineRoute<{ sourceItemId: string }, void, void, unknown>(
    "GET",
    "/api/source-items/:sourceItemId/delete-preview",
  ),
  sourceItemSoftDelete: defineRoute<{ sourceItemId: string }, void, void, unknown>(
    "POST",
    "/api/source-items/:sourceItemId/soft-delete",
  ),
  sourceItemRestorePreview: defineRoute<{ sourceItemId: string }, void, void, unknown>(
    "GET",
    "/api/source-items/:sourceItemId/restore-preview",
  ),
  sourceItemRestore: defineRoute<
    { sourceItemId: string },
    void,
    { presentationIds?: string[] },
    unknown
  >("POST", "/api/source-items/:sourceItemId/restore"),
  sourceItemPurgePreview: defineRoute<{ sourceItemId: string }, void, void, unknown>(
    "GET",
    "/api/source-items/:sourceItemId/purge-preview",
  ),
  sourceItemPurge: defineRoute<{ sourceItemId: string }, void, void, unknown>(
    "DELETE",
    "/api/source-items/:sourceItemId/purge",
  ),
  sourceItemOrigins: defineRoute<{ sourceItemId: string }, void, void, SourceOriginBindingRecord[]>(
    "GET",
    "/api/source-items/:sourceItemId/origins",
  ),
  createSourceItemOrigin: defineRoute<
    { sourceItemId: string },
    void,
    {
      kind?: SourceOriginKind;
      hostId?: string;
      locatorRef?: string;
      displayHint?: string;
      filesystemIdentity?: Record<string, unknown>;
      fingerprint?: Record<string, unknown>;
    },
    SourceOriginBindingRecord
  >("POST", "/api/source-items/:sourceItemId/origins"),
  updateSourceOriginBinding: defineRoute<
    { originBindingId: string },
    void,
    {
      availability?: SourceOriginAvailability;
      filesystemIdentity?: Record<string, unknown>;
      fingerprint?: Record<string, unknown>;
    },
    SourceOriginBindingRecord
  >("PATCH", "/api/source-origin-bindings/:originBindingId"),
  collectUnreferencedContent: defineRoute<void, void, { dryRun?: boolean }, unknown>(
    "POST",
    "/api/external-data/content-gc",
  ),
} as const;
