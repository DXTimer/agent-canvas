import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  SessionUsagePage,
  SessionUsagePageQuery,
  SessionUsageQuery,
  SessionUsageRecord,
  UsageSummaryResponse,
} from "@agent-canvas/shared";
import { matchApiRoute, USAGE_ROUTES } from "@agent-canvas/shared/api-routes";
import { httpError, sendJson } from "../http";
import { usagePageQueryFromUrl, usageQueryFromUrl } from "./filters";

type UsageHttpRouteActions = {
  listUsage: (query?: SessionUsageQuery) => SessionUsageRecord[];
  fleetUsage: (query?: SessionUsageQuery) => Promise<SessionUsageRecord[]>;
  listUsagePage: (query?: SessionUsagePageQuery) => SessionUsagePage;
  fleetUsagePage: (query?: SessionUsagePageQuery) => Promise<SessionUsagePage>;
  usageSummary: (query?: SessionUsageQuery) => UsageSummaryResponse;
  fleetUsageSummary: (query?: SessionUsageQuery) => Promise<UsageSummaryResponse>;
  backfillUsage: (options?: { fromScratch?: boolean }) => Promise<void> | void;
};

export async function handleUsageHttpRoute({
  request,
  response,
  url,
  actions,
  sessionScope,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: UsageHttpRouteActions;
  sessionScope?: () => string[] | undefined;
}) {
  if (matchApiRoute(USAGE_ROUTES.usageSummary, request.method ?? "", url.pathname)) {
    const query = usageQueryFromUrl(url);
    query.sessionIds = sessionScope?.() ?? query.sessionIds;
    sendJson(
      response,
      url.searchParams.get("scope") === "local"
        ? actions.usageSummary(query)
        : await actions.fleetUsageSummary(query),
    );
    return true;
  }

  if (matchApiRoute(USAGE_ROUTES.listUsagePage, request.method ?? "", url.pathname)) {
    let query: SessionUsagePageQuery;
    try {
      query = usagePageQueryFromUrl(url);
      query.sessionIds = sessionScope?.() ?? query.sessionIds;
    } catch (error) {
      throw httpError(400, error instanceof Error ? error.message : String(error));
    }
    sendJson(
      response,
      url.searchParams.get("scope") === "local"
        ? actions.listUsagePage(query)
        : await actions.fleetUsagePage(query),
    );
    return true;
  }

  if (matchApiRoute(USAGE_ROUTES.listUsage, request.method ?? "", url.pathname)) {
    const query = usageQueryFromUrl(url);
    query.sessionIds = sessionScope?.() ?? query.sessionIds;
    sendJson(
      response,
      url.searchParams.get("scope") === "local"
        ? actions.listUsage(query)
        : await actions.fleetUsage(query),
    );
    return true;
  }

  if (matchApiRoute(USAGE_ROUTES.backfillUsage, request.method ?? "", url.pathname)) {
    // Awaited, and from scratch: this endpoint is the explicit repair, so it
    // forgets the reconciliation marks and re-examines all retained history.
    // Reporting ok before the work finished would make a repair unverifiable.
    await actions.backfillUsage({ fromScratch: true });
    sendJson(response, { ok: true });
    return true;
  }

  return false;
}
