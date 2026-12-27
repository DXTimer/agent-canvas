import type {
  HostRecord,
  UsageBreakdownRow,
  UsageSessionSummaryRow,
  UsageSummaryResponse,
  UsageTotals,
} from "@agent-canvas/shared";
import { fanOutToFleet } from "../hosts/fleet-fan-out";

const FLEET_SESSION_LIMIT = 200;

function addTotals(left: UsageTotals, right: UsageTotals): UsageTotals {
  return {
    records: left.records + right.records,
    costRecords: left.costRecords + right.costRecords,
    inputTokens: left.inputTokens + right.inputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    cacheCreationInputTokens: left.cacheCreationInputTokens + right.cacheCreationInputTokens,
    cacheReadInputTokens: left.cacheReadInputTokens + right.cacheReadInputTokens,
    cacheWriteInputTokens: left.cacheWriteInputTokens + right.cacheWriteInputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    reasoningOutputTokens: left.reasoningOutputTokens + right.reasoningOutputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    totalCostUsd: left.totalCostUsd + right.totalCostUsd,
  };
}

function mergeBreakdowns(
  summaries: UsageSummaryResponse[],
  select: (summary: UsageSummaryResponse) => UsageBreakdownRow[],
) {
  const merged = new Map<string, UsageBreakdownRow>();
  for (const summary of summaries) {
    for (const row of select(summary)) {
      const previous = merged.get(row.id);
      merged.set(row.id, previous ? { id: row.id, ...addTotals(previous, row) } : row);
    }
  }
  return [...merged.values()].sort(
    (left, right) => right.totalTokens - left.totalTokens || left.id.localeCompare(right.id),
  );
}

function mergeSessions(summaries: UsageSummaryResponse[]) {
  const sessions = new Map<string, UsageSessionSummaryRow>();
  for (const summary of summaries) {
    for (const row of summary.sessions) {
      const previous = sessions.get(row.id);
      if (!previous || Date.parse(row.updatedAt) >= Date.parse(previous.updatedAt)) {
        sessions.set(row.id, row);
      }
    }
  }
  return [...sessions.values()].sort(
    (left, right) =>
      right.totalTokens - left.totalTokens ||
      Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
      left.id.localeCompare(right.id),
  );
}

function uniq(values: string[]) {
  return [...new Set(values)].sort();
}

export async function fleetUsageSummary({
  local,
  remoteHosts,
  fetchRemoteSummary,
  markHostFetchFailed,
  generatedAt = new Date().toISOString(),
}: {
  local: UsageSummaryResponse;
  remoteHosts: HostRecord[];
  fetchRemoteSummary: (host: HostRecord) => Promise<UsageSummaryResponse>;
  markHostFetchFailed: (host: HostRecord) => void;
  generatedAt?: string;
}): Promise<UsageSummaryResponse> {
  const { results, failures } = await fanOutToFleet({
    remoteHosts,
    fetch: fetchRemoteSummary,
    onHostFailure: markHostFetchFailed,
  });
  const summaries = [local, ...results.map(({ value }) => value)];
  const sessions = mergeSessions(summaries);
  const adapters = mergeBreakdowns(summaries, (summary) => summary.adapters);
  const models = mergeBreakdowns(summaries, (summary) => summary.models);
  const hosts = mergeBreakdowns(summaries, (summary) => summary.hosts);
  const statuses = uniq(summaries.flatMap((summary) => summary.options.statuses));

  return {
    generatedAt,
    partial: failures.length > 0 || summaries.some((summary) => summary.partial),
    failures: failures.concat(summaries.flatMap((summary) => summary.failures)),
    totals: summaries.map((summary) => summary.totals).reduce(addTotals),
    directTotals: summaries.map((summary) => summary.directTotals).reduce(addTotals),
    childTotals: summaries.map((summary) => summary.childTotals).reduce(addTotals),
    adapters,
    models,
    hosts,
    sessions: sessions.slice(0, FLEET_SESSION_LIMIT),
    sessionsTruncated:
      sessions.length > FLEET_SESSION_LIMIT ||
      summaries.some((summary) => summary.sessionsTruncated),
    options: {
      adapters: adapters.map((row) => row.id),
      models: models.map((row) => row.id),
      hostIds: hosts.map((row) => row.id),
      statuses: statuses as UsageSummaryResponse["options"]["statuses"],
    },
  };
}
