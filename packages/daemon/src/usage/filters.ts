import type {
  RuntimeAdapter,
  SessionRecord,
  SessionUsagePageQuery,
  SessionUsageQuery,
  SessionUsageRecord,
  SessionStatus,
} from "@agent-canvas/shared";

export function usageQueryFromUrl(url: URL): SessionUsageQuery {
  return compactQuery({
    sessionIds: usageSessionIds(url),
    sessionId: url.searchParams.get("sessionId") ?? undefined,
    hostId: url.searchParams.get("hostId") ?? undefined,
    adapter: runtimeAdapterParam(url.searchParams.get("adapter")),
    model: url.searchParams.get("model") ?? undefined,
    status: sessionStatusParam(url.searchParams.get("status")),
    from: url.searchParams.get("from") ?? undefined,
    to: url.searchParams.get("to") ?? undefined,
  });
}

export function usagePageQueryFromUrl(url: URL): SessionUsagePageQuery {
  const query = usageQueryFromUrl(url);
  const rawLimit = url.searchParams.get("limit");
  let limit: number | undefined;
  if (rawLimit !== null) {
    limit = Number(rawLimit);
    if (!/^\d+$/u.test(rawLimit) || !Number.isSafeInteger(limit) || limit < 1) {
      throw new Error("limit must be a positive integer.");
    }
  }
  return compactQuery({
    ...query,
    cursor: url.searchParams.get("cursor") ?? undefined,
    limit,
  }) as SessionUsagePageQuery;
}

export function usageSearchParams(query: SessionUsagePageQuery = {}, scope?: "local" | "fleet") {
  const params = new URLSearchParams();
  if (scope) params.set("scope", scope);
  if (query.sessionId) params.set("sessionId", query.sessionId);
  if (query.sessionIds) params.set("sessionIds", JSON.stringify(query.sessionIds));
  if (query.hostId) params.set("hostId", query.hostId);
  if (query.adapter) params.set("adapter", query.adapter);
  if (query.model) params.set("model", query.model);
  if (query.status) params.set("status", query.status);
  if (query.from) params.set("from", query.from);
  if (query.to) params.set("to", query.to);
  if (query.cursor) params.set("cursor", query.cursor);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  return params;
}

export function filterUsageRecords({
  usage,
  sessions,
  query,
}: {
  usage: SessionUsageRecord[];
  sessions: SessionRecord[];
  query: SessionUsageQuery;
}) {
  const sessionsById = new Map(sessions.map((session) => [session.id, session]));
  const fromMs = timestampMs(query.from);
  const toMs = timestampMs(query.to);

  return usage.filter((record) => {
    const session = sessionsById.get(record.sessionId);
    if (query.sessionId && record.sessionId !== query.sessionId) return false;
    if (query.sessionIds && !query.sessionIds.includes(record.sessionId)) return false;
    if (query.hostId && (session?.hostId ?? record.hostId) !== query.hostId) return false;
    if (query.adapter && (session?.runtimeAdapter ?? record.runtimeAdapter) !== query.adapter)
      return false;
    if (query.status && (session?.status ?? record.sessionStatus) !== query.status) return false;

    if (fromMs !== undefined || toMs !== undefined) {
      const recordMs = timestampMs(record.timestamp);
      if (recordMs === undefined) return false;
      if (fromMs !== undefined && recordMs < fromMs) return false;
      if (toMs !== undefined && recordMs > toMs) return false;
    }
    return true;
  });
}

function usageSessionIds(url: URL): string[] | undefined {
  const raw = url.searchParams.get("sessionIds");
  if (!raw) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("Invalid usage session scope.");
  }
  if (
    !Array.isArray(value) ||
    value.length > 20_000 ||
    value.some((id) => typeof id !== "string" || id.length > 200)
  )
    throw new Error("Invalid usage session scope.");
  return value;
}

function compactQuery<T extends object>(query: T): T {
  return Object.fromEntries(
    Object.entries(query).filter(([, value]) => value !== undefined && value !== ""),
  ) as T;
}

function runtimeAdapterParam(value: string | null): RuntimeAdapter | undefined {
  if (value === "claude-code" || value === "codex-cli") return value;
  return undefined;
}

function sessionStatusParam(value: string | null): SessionStatus | undefined {
  if (
    value === "created" ||
    value === "queued" ||
    value === "starting" ||
    value === "running" ||
    value === "needs_attention" ||
    value === "finished" ||
    value === "failed" ||
    value === "stopping" ||
    value === "stopped" ||
    value === "archived"
  ) {
    return value;
  }
  return undefined;
}

function timestampMs(value: string | undefined) {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
