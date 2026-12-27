import type {
  HostRecord,
  SessionUsagePage,
  SessionUsagePageQuery,
  SessionUsageRecord,
} from "@agent-canvas/shared";
import { fanOutToFleet } from "../hosts/fleet-fan-out";
import { usageCursorForRecord } from "./query-store";

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;

function limitFor(query: SessionUsagePageQuery) {
  return Math.min(query.limit ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
}

function compareUsage(left: SessionUsageRecord, right: SessionUsageRecord) {
  return (
    Date.parse(right.timestamp) - Date.parse(left.timestamp) || right.id.localeCompare(left.id)
  );
}

export async function fleetUsagePage({
  local,
  query,
  remoteHosts,
  fetchRemotePage,
  markHostFetchFailed,
}: {
  local: SessionUsagePage;
  query: SessionUsagePageQuery;
  remoteHosts: HostRecord[];
  fetchRemotePage: (host: HostRecord) => Promise<SessionUsagePage>;
  markHostFetchFailed: (host: HostRecord) => void;
}): Promise<SessionUsagePage> {
  const { results, failures } = await fanOutToFleet({
    remoteHosts,
    fetch: fetchRemotePage,
    onHostFailure: markHostFetchFailed,
  });
  const pages = [local, ...results.map(({ value }) => value)];
  const limit = limitFor(query);
  const records = pages
    .flatMap((page) => page.records)
    .sort(compareUsage)
    .slice(0, limit);
  const hasMore =
    pages.some((page) => Boolean(page.nextCursor)) ||
    pages.reduce((count, page) => count + page.records.length, 0) > records.length;
  const last = records.at(-1);

  return {
    records,
    nextCursor: hasMore && last ? usageCursorForRecord(last) : undefined,
    partial: failures.length > 0 || pages.some((page) => page.partial),
    failures: failures.concat(pages.flatMap((page) => page.failures)),
  };
}
