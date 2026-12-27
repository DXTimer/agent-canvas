import type {
  HostRecord,
  SessionPage,
  SessionPageQuery,
  SessionRecord,
} from "@agent-canvas/shared";
import {
  reconcileSessionPlacements,
  sessionHasAuthoritativePlacement,
  sessionPlacement,
  validateSessionPageIds,
} from "@agent-canvas/shared";
import { fanOutToFleet } from "../hosts/fleet-fan-out";
import { sessionCursorForRecord } from "./store";

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;

export function sessionPageSearchParams(query: SessionPageQuery, scope = "local") {
  const params = new URLSearchParams({ scope });
  if (query.cursor) params.set("cursor", query.cursor);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.hostId) params.set("hostId", query.hostId);
  if (query.status) params.set("status", query.status);
  if (query.sessionIds !== undefined)
    params.set("sessionIds", JSON.stringify(validateSessionPageIds(query.sessionIds)));
  return params;
}

function limitFor(query: SessionPageQuery) {
  return Math.min(query.limit ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
}

function compareSessions(left: SessionRecord, right: SessionRecord) {
  return (
    Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || right.id.localeCompare(left.id)
  );
}

export async function fleetSessionPage({
  local,
  query,
  remoteHosts,
  fetchRemotePage,
  markHostFetchFailed,
}: {
  local: SessionPage;
  query: SessionPageQuery;
  remoteHosts: HostRecord[];
  fetchRemotePage: (host: HostRecord) => Promise<SessionPage>;
  markHostFetchFailed: (host: HostRecord) => void;
}): Promise<SessionPage> {
  const { results, failures } = await fanOutToFleet({
    remoteHosts,
    fetch: async (host) => {
      const page = await fetchRemotePage(host);
      return {
        ...page,
        sessions: page.sessions.filter(
          (session) =>
            session.hostId === host.id &&
            sessionHasAuthoritativePlacement(session) &&
            sessionPlacement(session).ownerHostId === host.id,
        ),
      };
    },
    onHostFailure: markHostFetchFailed,
  });
  const pages = [local, ...results.map(({ value }) => value)];
  const limit = limitFor(query);
  const requestedIds =
    query.sessionIds === undefined ? undefined : new Set(validateSessionPageIds(query.sessionIds));
  const sessions = pages
    .flatMap((page) => page.sessions)
    .filter((session) => !requestedIds || requestedIds.has(session.id));
  const selectedSessions = reconcileSessionPlacements(sessions)
    .sort(compareSessions)
    .slice(0, limit);
  const hasMore =
    pages.some((page) => Boolean(page.nextCursor)) ||
    pages.reduce((count, page) => count + page.sessions.length, 0) > selectedSessions.length;
  const last = selectedSessions.at(-1);

  return {
    sessions: selectedSessions,
    nextCursor: hasMore && last ? sessionCursorForRecord(last) : undefined,
    partial: failures.length > 0 || pages.some((page) => page.partial),
    failures: failures.concat(pages.flatMap((page) => page.failures)),
  };
}
