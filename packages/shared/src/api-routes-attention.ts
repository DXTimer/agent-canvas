/**
 * Route table for the `attention` subsystem (Issue #9 item 5(a) rollout).
 * Covers every endpoint `daemon/src/attention/http-routes.ts` handles today.
 *
 * `fleetAttention` (`GET /api/attention`) is WIRE-COMPAT EXEMPT (issue #9
 * standing rule): this table entry only describes its path/method for
 * `matchApiRoute` — its response shape/behavior must not change.
 *
 * `resolveAttention`'s response is a daemon-local inline type
 * (`{ item: AttentionItemRecord }`, declared in `http-routes.ts`, not
 * exported from `@agent-canvas/shared`), so it is reproduced here as an
 * inline type built from the shared `AttentionItemRecord` rather than an
 * invented shared type name.
 */

import { defineRoute } from "./api-routes";
import type { AttentionItemRecord, ResolveAttentionRequest } from "./index";

export const ATTENTION_ROUTES = {
  fleetAttention: defineRoute<void, void, void, AttentionItemRecord[]>("GET", "/api/attention"),
  resolveAttention: defineRoute<
    { itemId: string },
    void,
    ResolveAttentionRequest,
    { item: AttentionItemRecord }
  >("POST", "/api/attention/:itemId/resolve"),
} as const;
