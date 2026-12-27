import type {
  HostRecord,
  RuntimeAdapter,
  SessionRecord,
  SessionStatus,
  SessionUsageRecord,
  UsageSummaryResponse,
} from "@agent-canvas/shared";

export type InsightsWindow = "all" | "24h" | "7d" | "30d";

export type InsightsFilters = {
  adapter: "all" | RuntimeAdapter;
  model: "all" | string;
  hostId: "all" | string;
  status: "all" | SessionStatus;
  window: InsightsWindow;
  selectedSessionId: string;
};

type UsageTotals = {
  records: number;
  costRecords: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  totalCostUsd: number;
};

export type InsightsSessionRow = UsageTotals & {
  id: string;
  title: string;
  host: string;
  adapter: string;
  status: SessionRecord["status"];
  updatedAt: string;
  selected: boolean;
  directTokens: number;
  childTokens: number;
};

export type InsightsBreakdownRow = UsageTotals & {
  id: string;
  label: string;
  share: number;
};

export type InsightsUsageRecordRow = {
  id: string;
  timestamp: string;
  source: SessionUsageRecord["source"];
  scope: SessionUsageRecord["scope"];
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  totalCostUsd?: number;
  durationMs?: number;
  numTurns?: number;
  serviceTier?: string;
  model?: string;
  usageRelation: "direct" | "child";
  childSessionId?: string;
  childAgentType?: string;
  workflowRunId?: string;
  workflowName?: string;
};

export type InsightsOption = { id: string; label: string };

export type InsightsCostReporting = {
  status: "reported" | "partial" | "not_reported";
  detail: string;
};

export type InsightsModel = {
  totals: UsageTotals;
  directTotals: UsageTotals;
  childTotals: UsageTotals;
  adapterRows: InsightsBreakdownRow[];
  modelRows: InsightsBreakdownRow[];
  hostRows: InsightsBreakdownRow[];
  sessionRows: InsightsSessionRow[];
  selectedSession?: InsightsSessionRow;
  selectedUsageRows: InsightsUsageRecordRow[];
  hasCost: boolean;
  costReporting: InsightsCostReporting;
  hasChildUsage: boolean;
  filters: InsightsFilters;
  options: {
    adapters: InsightsOption[];
    models: InsightsOption[];
    hosts: InsightsOption[];
    statuses: InsightsOption[];
    windows: InsightsOption[];
  };
  partial: boolean;
  failureMessages: string[];
  sessionsTruncated: boolean;
};

const emptyTotals = (): UsageTotals => ({
  records: 0,
  costRecords: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 0,
  reasoningOutputTokens: 0,
  totalTokens: 0,
  totalCostUsd: 0,
});

export function buildInsightsModel({
  usage,
  sessions,
  hosts,
  filters,
  referenceTime = Date.now(),
}: {
  usage: SessionUsageRecord[];
  sessions: SessionRecord[];
  hosts: HostRecord[];
  filters: InsightsFilters;
  referenceTime?: number;
}): InsightsModel {
  const sessionsById = new Map(sessions.map((session) => [session.id, session]));
  const hostNames = new Map(hosts.map((host) => [host.id, host.name || host.address || host.id]));
  const filteredUsage = withoutSupersededChildAggregates(
    usage.filter((record) =>
      usageMatchesFilters(record, sessionsById.get(record.sessionId), filters, referenceTime),
    ),
  );
  const totals = sumUsage(filteredUsage);
  const directTotals = sumUsage(
    filteredUsage.filter((record) => usageRelation(record) === "direct"),
  );
  const childTotals = sumUsage(filteredUsage.filter((record) => usageRelation(record) === "child"));
  const adapterMap = new Map<string, SessionUsageRecord[]>();
  const modelMap = new Map<string, SessionUsageRecord[]>();
  const hostMap = new Map<string, SessionUsageRecord[]>();
  const sessionMap = new Map<string, SessionUsageRecord[]>();

  for (const record of filteredUsage) {
    const session = sessionsById.get(record.sessionId);
    const adapter = session?.runtimeAdapter ?? record.runtimeAdapter ?? "unknown";
    const model = record.model ?? "unknown";
    const hostId = session?.hostId ?? record.hostId ?? "unknown";
    pushGroup(adapterMap, adapter, record);
    pushGroup(modelMap, model, record);
    pushGroup(hostMap, hostId, record);
    pushGroup(sessionMap, record.sessionId, record);
  }

  const selectedSessionId = sessionMap.has(filters.selectedSessionId)
    ? filters.selectedSessionId
    : "";

  const adapterRows = [...adapterMap.entries()]
    .map(([id, records]) => breakdownRow(id, adapterLabel(id), records, totals.totalTokens))
    .sort(sortByTokens);
  const modelRows = [...modelMap.entries()]
    .map(([id, records]) => breakdownRow(id, modelLabel(id), records, totals.totalTokens))
    .sort(sortByTokens);
  const hostRows = [...hostMap.entries()]
    .map(([id, records]) => breakdownRow(id, hostNames.get(id) ?? id, records, totals.totalTokens))
    .sort(sortByTokens);
  const sessionRows = [...sessionMap.entries()]
    .map(([id, records]) =>
      sessionRow(id, records, sessionsById, hostNames, id === selectedSessionId),
    )
    .sort(sortSessionRows);
  const selectedSession = sessionRows.find((row) => row.selected) ?? sessionRows[0];
  const selectedUsageRows = selectedSession
    ? (sessionMap.get(selectedSession.id) ?? [])
        .slice()
        .sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp))
        .map(usageRecordRow)
    : [];

  return {
    totals,
    directTotals,
    childTotals,
    adapterRows,
    modelRows,
    hostRows,
    sessionRows: sessionRows.map((row) => ({
      ...row,
      selected: selectedSession ? row.id === selectedSession.id : false,
    })),
    selectedSession,
    selectedUsageRows,
    hasCost: totals.costRecords > 0,
    costReporting: costReporting(filteredUsage, totals),
    hasChildUsage: childTotals.records > 0,
    filters,
    options: buildOptions({ usage, sessions, hosts, hostNames }),
    partial: false,
    failureMessages: [],
    sessionsTruncated: false,
  };
}

export function buildInsightsModelFromSummary({
  summary,
  usage,
  hosts,
  filters,
}: {
  summary: UsageSummaryResponse | null;
  usage: SessionUsageRecord[];
  hosts: HostRecord[];
  filters: InsightsFilters;
}): InsightsModel {
  if (!summary) {
    return buildInsightsModel({ usage: [], sessions: [], hosts, filters });
  }

  const hostNames = new Map(hosts.map((host) => [host.id, host.name || host.address || host.id]));
  const selectedId = summary.sessions.some((row) => row.id === filters.selectedSessionId)
    ? filters.selectedSessionId
    : summary.sessions[0]?.id;
  const sessionRows: InsightsSessionRow[] = summary.sessions.map((row) => ({
    ...row,
    host: hostNames.get(row.hostId) ?? row.hostId,
    selected: row.id === selectedId,
  }));
  const selectedSession = sessionRows.find((row) => row.selected);
  const breakdown = (
    rows: UsageSummaryResponse["adapters"],
    label: (id: string) => string,
  ): InsightsBreakdownRow[] =>
    rows.map((row) => ({
      ...row,
      label: label(row.id),
      share: summary.totals.totalTokens > 0 ? row.totalTokens / summary.totals.totalTokens : 0,
    }));
  const selectedUsageRows = usage
    .slice()
    .sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp))
    .map(usageRecordRow);
  const costStatus: InsightsCostReporting =
    summary.totals.records > 0 && summary.totals.costRecords === summary.totals.records
      ? {
          status: "reported",
          detail: "Every visible usage record includes provider-reported cost.",
        }
      : summary.totals.costRecords > 0
        ? {
            status: "partial",
            detail: `${summary.totals.costRecords.toLocaleString()} of ${summary.totals.records.toLocaleString()} matching records include provider-reported cost.`,
          }
        : {
            status: "not_reported",
            detail: "The selected providers did not report monetary cost for these records.",
          };

  return {
    totals: summary.totals,
    directTotals: summary.directTotals,
    childTotals: summary.childTotals,
    adapterRows: breakdown(summary.adapters, adapterLabel),
    modelRows: breakdown(summary.models, modelLabel),
    hostRows: breakdown(summary.hosts, (id) => hostNames.get(id) ?? id),
    sessionRows,
    selectedSession,
    selectedUsageRows,
    hasCost: summary.totals.costRecords > 0,
    costReporting: costStatus,
    hasChildUsage: summary.childTotals.records > 0,
    filters,
    options: {
      adapters: [{ id: "all", label: "All adapters" }].concat(
        summary.options.adapters.map((id) => ({ id, label: adapterLabel(id) })),
      ),
      models: [{ id: "all", label: "All models" }].concat(
        summary.options.models.map((id) => ({ id, label: modelLabel(id) })),
      ),
      hosts: [{ id: "all", label: "All machines" }].concat(
        summary.options.hostIds.map((id) => ({ id, label: hostNames.get(id) ?? id })),
      ),
      statuses: [{ id: "all", label: "All statuses" }].concat(
        summary.options.statuses.map((id) => ({ id, label: statusLabel(id) })),
      ),
      windows: [
        { id: "all", label: "All time" },
        { id: "24h", label: "24 hours" },
        { id: "7d", label: "7 days" },
        { id: "30d", label: "30 days" },
      ],
    },
    partial: summary.partial,
    failureMessages: summary.failures.map((failure) => `${failure.hostId}: ${failure.message}`),
    sessionsTruncated: summary.sessionsTruncated,
  };
}

function costReporting(records: SessionUsageRecord[], totals: UsageTotals): InsightsCostReporting {
  if (totals.costRecords === totals.records && totals.records > 0) {
    return {
      status: "reported",
      detail: "Every visible usage record includes provider-reported cost.",
    };
  }
  if (totals.costRecords > 0) {
    return {
      status: "partial",
      detail: `${totals.costRecords.toLocaleString()} of ${totals.records.toLocaleString()} visible records include provider-reported cost.`,
    };
  }
  if (records.length > 0 && records.every((record) => record.source === "claude-code-transcript")) {
    return {
      status: "not_reported",
      detail:
        "Claude Code PTY transcripts report tokens and models, but do not emit monetary cost.",
    };
  }
  return {
    status: "not_reported",
    detail: "The selected providers did not report monetary cost for these records.",
  };
}

function usageMatchesFilters(
  record: SessionUsageRecord,
  session: SessionRecord | undefined,
  filters: InsightsFilters,
  referenceTime: number,
) {
  if (
    filters.adapter !== "all" &&
    (session?.runtimeAdapter ?? record.runtimeAdapter) !== filters.adapter
  )
    return false;
  if (filters.model !== "all" && (record.model ?? "unknown") !== filters.model) return false;
  if (filters.hostId !== "all" && (session?.hostId ?? record.hostId) !== filters.hostId)
    return false;
  if (filters.status !== "all" && (session?.status ?? record.sessionStatus) !== filters.status)
    return false;

  const windowStart = windowStartMs(filters.window, referenceTime);
  if (windowStart !== undefined && Date.parse(record.timestamp) < windowStart) return false;
  return true;
}

function sessionRow(
  id: string,
  records: SessionUsageRecord[],
  sessionsById: Map<string, SessionRecord>,
  hostNames: Map<string, string>,
  selected: boolean,
): InsightsSessionRow {
  const session = sessionsById.get(id);
  const rowTotals = sumUsage(records);
  const latestRecord = records[records.length - 1];
  return {
    id,
    title: session?.title ?? latestRecord?.sessionTitle ?? id,
    host:
      hostNames.get(session?.hostId ?? latestRecord?.hostId ?? "") ??
      session?.hostId ??
      latestRecord?.hostId ??
      "unknown",
    adapter: session?.runtimeAdapter ?? latestRecord?.runtimeAdapter ?? "unknown",
    status: session?.status ?? latestRecord?.sessionStatus ?? "archived",
    updatedAt: session?.updatedAt ?? latestRecord?.timestamp ?? "",
    selected,
    directTokens: sumUsage(records.filter((record) => usageRelation(record) === "direct"))
      .totalTokens,
    childTokens: sumUsage(records.filter((record) => usageRelation(record) === "child"))
      .totalTokens,
    ...rowTotals,
  };
}

function usageRecordRow(record: SessionUsageRecord): InsightsUsageRecordRow {
  return {
    id: record.id,
    timestamp: record.timestamp,
    source: record.source,
    scope: record.scope,
    inputTokens: record.inputTokens,
    cachedInputTokens: record.cachedInputTokens,
    cacheCreationInputTokens: record.cacheCreationInputTokens,
    cacheReadInputTokens: record.cacheReadInputTokens,
    outputTokens: record.outputTokens,
    reasoningOutputTokens: record.reasoningOutputTokens,
    totalTokens: record.totalTokens,
    totalCostUsd: record.totalCostUsd,
    durationMs: record.durationMs,
    numTurns: record.numTurns,
    serviceTier: record.serviceTier,
    model: record.model,
    usageRelation: usageRelation(record),
    childSessionId:
      record.metadata && typeof record.metadata.childSessionId === "string"
        ? record.metadata.childSessionId
        : undefined,
    childAgentType:
      record.metadata && typeof record.metadata.childAgentType === "string"
        ? record.metadata.childAgentType
        : undefined,
    workflowRunId:
      record.metadata && typeof record.metadata.workflowRunId === "string"
        ? record.metadata.workflowRunId
        : undefined,
    workflowName:
      record.metadata && typeof record.metadata.workflowName === "string"
        ? record.metadata.workflowName
        : undefined,
  };
}

function usageRelation(record: SessionUsageRecord): "direct" | "child" {
  return record.metadata?.usageRelation === "child" ? "child" : "direct";
}

function withoutSupersededChildAggregates(records: SessionUsageRecord[]) {
  const detailedChildren = new Set(
    records
      .filter((record) => record.metadata?.usageKind === "child_request")
      .flatMap((record) =>
        typeof record.metadata?.childSessionId === "string"
          ? [`${record.sessionId}:${record.metadata.childSessionId}`]
          : [],
      ),
  );
  return records.filter((record) => {
    const childSessionId =
      typeof record.metadata?.childSessionId === "string"
        ? record.metadata.childSessionId
        : undefined;
    const isAggregate =
      record.metadata?.usageKind === "child_aggregate" ||
      (record.metadata?.usageRelation === "child" &&
        record.scope === "run" &&
        typeof record.metadata?.totalToolUseCount === "number");
    return (
      !isAggregate ||
      !childSessionId ||
      !detailedChildren.has(`${record.sessionId}:${childSessionId}`)
    );
  });
}

function buildOptions({
  usage,
  sessions,
  hosts,
  hostNames,
}: {
  usage: SessionUsageRecord[];
  sessions: SessionRecord[];
  hosts: HostRecord[];
  hostNames: Map<string, string>;
}) {
  const sessionsWithUsage = new Set(usage.map((record) => record.sessionId));
  const relevantSessions = sessions.filter((session) => sessionsWithUsage.has(session.id));
  const knownSessionIds = new Set(sessions.map((session) => session.id));
  const usageOnly = usage.filter((record) => !knownSessionIds.has(record.sessionId));
  const adapterIds = uniq(
    relevantSessions
      .map((session) => session.runtimeAdapter)
      .concat(usageOnly.flatMap((record) => record.runtimeAdapter ?? [])),
  );
  const hostIds = uniq(
    relevantSessions
      .map((session) => session.hostId)
      .concat(usageOnly.flatMap((record) => record.hostId ?? [])),
  );
  const statusIds = uniq(
    relevantSessions
      .map((session) => session.status)
      .concat(usageOnly.flatMap((record) => record.sessionStatus ?? [])),
  );
  const modelIds = uniq(usage.map((record) => record.model ?? "unknown"));

  return {
    adapters: [{ id: "all", label: "All adapters" }].concat(
      adapterIds.map((id) => ({ id, label: adapterLabel(id) })),
    ),
    models: [{ id: "all", label: "All models" }].concat(
      modelIds.map((id) => ({ id, label: modelLabel(id) })),
    ),
    hosts: [{ id: "all", label: "All machines" }].concat(
      hostIds.map((id) => ({
        id,
        label: hostNames.get(id) ?? hosts.find((host) => host.id === id)?.address ?? id,
      })),
    ),
    statuses: [{ id: "all", label: "All statuses" }].concat(
      statusIds.map((id) => ({ id, label: statusLabel(id) })),
    ),
    windows: [
      { id: "all", label: "All time" },
      { id: "24h", label: "24 hours" },
      { id: "7d", label: "7 days" },
      { id: "30d", label: "30 days" },
    ],
  };
}

function pushGroup(
  map: Map<string, SessionUsageRecord[]>,
  key: string,
  record: SessionUsageRecord,
) {
  const group = map.get(key);
  if (group) group.push(record);
  else map.set(key, [record]);
}

function breakdownRow(
  id: string,
  label: string,
  records: SessionUsageRecord[],
  denominator: number,
): InsightsBreakdownRow {
  const totals = sumUsage(records);
  return {
    id,
    label,
    share: denominator > 0 ? totals.totalTokens / denominator : 0,
    ...totals,
  };
}

function sumUsage(records: SessionUsageRecord[]): UsageTotals {
  return records.reduce((total, record) => {
    total.records += 1;
    if (record.totalCostUsd !== undefined) total.costRecords += 1;
    total.inputTokens += record.inputTokens;
    total.cachedInputTokens += record.cachedInputTokens;
    total.cacheCreationInputTokens += record.cacheCreationInputTokens;
    total.cacheReadInputTokens += record.cacheReadInputTokens;
    total.cacheWriteInputTokens += record.cacheWriteInputTokens;
    total.outputTokens += record.outputTokens;
    total.reasoningOutputTokens += record.reasoningOutputTokens;
    total.totalTokens += record.totalTokens;
    total.totalCostUsd += record.totalCostUsd ?? 0;
    return total;
  }, emptyTotals());
}

function adapterLabel(adapter: string) {
  if (adapter === "codex-cli") return "Codex";
  if (adapter === "claude-code") return "Claude";
  return adapter;
}

function modelLabel(model: string) {
  return model === "unknown" ? "Unknown model" : model;
}

function statusLabel(status: string) {
  return status.replace(/_/g, " ");
}

function uniq<T>(values: T[]) {
  return [...new Set(values)].sort();
}

function windowStartMs(window: InsightsWindow, referenceTime: number) {
  if (window === "24h") return referenceTime - 24 * 60 * 60 * 1000;
  if (window === "7d") return referenceTime - 7 * 24 * 60 * 60 * 1000;
  if (window === "30d") return referenceTime - 30 * 24 * 60 * 60 * 1000;
  return undefined;
}

function sortByTokens(left: UsageTotals, right: UsageTotals) {
  return right.totalTokens - left.totalTokens;
}

function sortSessionRows(left: InsightsSessionRow, right: InsightsSessionRow) {
  const tokenDelta = right.totalTokens - left.totalTokens;
  if (tokenDelta !== 0) return tokenDelta;
  return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
}
