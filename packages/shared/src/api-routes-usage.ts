/**
 * Route table for the `usage` subsystem (Issue #9 item 5(a) pilot) — small
 * companion to `sessions`, wired through the same pilot.
 */

import { defineRoute } from "./api-routes";
import type {
  SessionUsagePage,
  SessionUsagePageQuery,
  SessionUsageQuery,
  SessionUsageRecord,
  UsageSummaryResponse,
} from "./sessions";

type UsageQueryParams = SessionUsageQuery & { scope?: "local" | "fleet" };
type UsagePageQueryParams = SessionUsagePageQuery & { scope?: "local" | "fleet" };

export const USAGE_ROUTES = {
  usageSummary: defineRoute<void, UsageQueryParams, void, UsageSummaryResponse>(
    "GET",
    "/api/usage/summary",
  ),
  listUsagePage: defineRoute<void, UsagePageQueryParams, void, SessionUsagePage>(
    "GET",
    "/api/usage/page",
  ),
  listUsage: defineRoute<void, UsageQueryParams, void, SessionUsageRecord[]>("GET", "/api/usage"),
  backfillUsage: defineRoute<void, void, void, { ok: boolean }>("POST", "/api/usage/backfill"),
} as const;
