import type {
  SessionStatus,
  SessionUsagePage,
  SessionUsagePageQuery,
  SessionUsageQuery,
  UsageBreakdownRow,
  UsageSessionSummaryRow,
  UsageSummaryResponse,
  UsageTotals,
} from "@agent-canvas/shared";
import { usageFromRow } from "../sessions/records";
import type { SessionStoreDatabase } from "../sessions/store";

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;
const SUMMARY_SESSION_LIMIT = 200;

type UsageCursor = {
  timestamp: string;
  id: string;
};

type SqlFilter = {
  where: string;
  params: unknown[];
};

const SUMMARY_TOTAL_COLUMNS = `
  COALESCE(SUM(records), 0) AS records,
  COALESCE(SUM(cost_records), 0) AS cost_records,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
  COALESCE(SUM(cache_creation_input_tokens), 0) AS cache_creation_input_tokens,
  COALESCE(SUM(cache_read_input_tokens), 0) AS cache_read_input_tokens,
  COALESCE(SUM(cache_write_input_tokens), 0) AS cache_write_input_tokens,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(reasoning_output_tokens), 0) AS reasoning_output_tokens,
  COALESCE(SUM(total_tokens), 0) AS total_tokens,
  COALESCE(SUM(total_cost_usd), 0) AS total_cost_usd
`;

function boundedLimit(value: number | undefined) {
  if (value === undefined) return DEFAULT_PAGE_SIZE;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("limit must be a positive integer.");
  }
  return Math.min(value, MAX_PAGE_SIZE);
}

function encodeCursor(cursor: UsageCursor) {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function usageCursorForRecord(record: { timestamp: string; id: string }) {
  return encodeCursor({ timestamp: record.timestamp, id: record.id });
}

function decodeCursor(value: string | undefined): UsageCursor | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as {
      timestamp?: unknown;
      id?: unknown;
    };
    if (typeof parsed.timestamp !== "string" || typeof parsed.id !== "string") {
      throw new Error("invalid cursor");
    }
    return { timestamp: parsed.timestamp, id: parsed.id };
  } catch {
    throw new Error("cursor is invalid.");
  }
}

function usageFilter(query: SessionUsageQuery, cursor?: UsageCursor): SqlFilter {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const add = (clause: string, ...values: unknown[]) => {
    clauses.push(clause);
    params.push(...values);
  };

  if (query.sessionId) add("u.session_id = ?", query.sessionId);
  if (query.sessionIds)
    add("u.session_id IN (SELECT value FROM json_each(?))", JSON.stringify(query.sessionIds));
  if (query.hostId) add("COALESCE(s.host_id, u.host_id) = ?", query.hostId);
  if (query.adapter) {
    add("COALESCE(s.runtime_adapter, u.runtime_adapter) = ?", query.adapter);
  }
  if (query.model) add("COALESCE(u.model, 'unknown') = ?", query.model);
  if (query.status) add("COALESCE(s.status, u.session_status) = ?", query.status);
  if (query.from) add("u.timestamp >= ?", query.from);
  if (query.to) add("u.timestamp <= ?", query.to);
  if (cursor) {
    add(
      "(u.timestamp < ? OR (u.timestamp = ? AND u.id < ?))",
      cursor.timestamp,
      cursor.timestamp,
      cursor.id,
    );
  }

  return {
    where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

function eligibleUsageCte(filter: SqlFilter) {
  return `
    WITH filtered_usage AS (
      SELECT
        u.*,
        COALESCE(s.host_id, u.host_id, 'unknown') AS effective_host_id,
        COALESCE(s.runtime_adapter, u.runtime_adapter, 'unknown') AS effective_adapter,
        COALESCE(s.status, u.session_status, 'archived') AS effective_status,
        COALESCE(s.title, u.session_title, u.session_id) AS effective_title,
        COALESCE(s.updated_at, u.timestamp) AS effective_updated_at,
        COALESCE(u.model, 'unknown') AS effective_model
      FROM session_usage u
      LEFT JOIN sessions s ON s.id = u.session_id
      ${filter.where}
    ),
    eligible_usage AS (
      SELECT candidate.*
      FROM filtered_usage candidate
      WHERE NOT (
        (
          candidate.usage_kind = 'child_aggregate'
          OR (
            candidate.usage_relation = 'child'
            AND candidate.scope = 'run'
            AND json_valid(candidate.metadata_json)
            AND json_type(candidate.metadata_json, '$.totalToolUseCount') IN ('integer', 'real')
          )
        )
        AND candidate.child_session_id IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM filtered_usage detailed
          WHERE detailed.session_id = candidate.session_id
            AND detailed.child_session_id = candidate.child_session_id
            AND detailed.usage_kind = 'child_request'
        )
      )
    )
  `;
}

function utcDayStart(value: string) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return undefined;
  const date = new Date(timestamp);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function summaryDimensionFilter(query: SessionUsageQuery): SqlFilter {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const add = (clause: string, ...values: unknown[]) => {
    clauses.push(clause);
    params.push(...values);
  };
  if (query.sessionId) add("r.session_id = ?", query.sessionId);
  if (query.sessionIds)
    add("r.session_id IN (SELECT value FROM json_each(?))", JSON.stringify(query.sessionIds));
  if (query.hostId) add("COALESCE(s.host_id, r.host_id) = ?", query.hostId);
  if (query.adapter) add("COALESCE(s.runtime_adapter, r.runtime_adapter) = ?", query.adapter);
  if (query.model) add("r.model = ?", query.model);
  if (query.status) add("COALESCE(s.status, r.session_status) = ?", query.status);
  return {
    where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

function summarySource(query: SessionUsageQuery) {
  const dimensionFilter = summaryDimensionFilter(query);
  const fromDay = query.from ? utcDayStart(query.from) : undefined;
  const toDay = query.to ? utcDayStart(query.to) : undefined;
  const invalidRange =
    (query.from !== undefined && fromDay === undefined) ||
    (query.to !== undefined && toDay === undefined) ||
    (query.from !== undefined &&
      query.to !== undefined &&
      Date.parse(query.from) > Date.parse(query.to));

  if (invalidRange) {
    const rawFilter = usageFilter(query);
    return {
      params: rawFilter.params,
      sql: `
        ${eligibleUsageCte(rawFilter)},
        summary_usage AS (
          SELECT
            session_id,
            effective_host_id,
            effective_adapter,
            effective_status,
            effective_title,
            effective_updated_at,
            effective_model,
            usage_relation,
            COUNT(*) AS records,
            SUM(CASE WHEN total_cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS cost_records,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
            COALESCE(SUM(cache_creation_input_tokens), 0) AS cache_creation_input_tokens,
            COALESCE(SUM(cache_read_input_tokens), 0) AS cache_read_input_tokens,
            COALESCE(SUM(cache_write_input_tokens), 0) AS cache_write_input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(reasoning_output_tokens), 0) AS reasoning_output_tokens,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            COALESCE(SUM(total_cost_usd), 0) AS total_cost_usd
          FROM eligible_usage
          GROUP BY
            session_id,
            effective_host_id,
            effective_adapter,
            effective_status,
            effective_title,
            effective_updated_at,
            effective_model,
            usage_relation
        )
      `,
    };
  }

  const rollupTimeClauses: string[] = [];
  const rollupTimeParams: unknown[] = [];
  if (fromDay !== undefined) {
    rollupTimeClauses.push("r.bucket_day > ?");
    rollupTimeParams.push(new Date(fromDay).toISOString().slice(0, 10));
  }
  if (toDay !== undefined) {
    rollupTimeClauses.push("r.bucket_day < ?");
    rollupTimeParams.push(new Date(toDay).toISOString().slice(0, 10));
  }
  const rollupWhere = [dimensionFilter.where.replace(/^WHERE /u, ""), ...rollupTimeClauses]
    .filter(Boolean)
    .join(" AND ");
  const rollupParams = dimensionFilter.params.concat(rollupTimeParams);

  const boundaryClauses: string[] = [];
  const boundaryParams: unknown[] = [];
  if (fromDay !== undefined) {
    const nextDay = new Date(fromDay + 24 * 60 * 60 * 1_000).toISOString();
    boundaryClauses.push("(u.timestamp >= ? AND u.timestamp < ?)");
    boundaryParams.push(query.from, nextDay);
  }
  if (toDay !== undefined) {
    const dayStart = new Date(toDay).toISOString();
    const boundary = "(u.timestamp >= ? AND u.timestamp <= ?)";
    if (!boundaryClauses.includes(boundary)) boundaryClauses.push(boundary);
    boundaryParams.push(dayStart, query.to);
  }
  const rawDimensions = usageFilter({ ...query, from: undefined, to: undefined });
  const rawClauses = [
    rawDimensions.where.replace(/^WHERE /u, ""),
    boundaryClauses.length ? `(${boundaryClauses.join(" OR ")})` : "",
  ].filter(Boolean);
  const rawFilter: SqlFilter = {
    where: rawClauses.length ? `WHERE ${rawClauses.join(" AND ")}` : "",
    params: rawDimensions.params.concat(boundaryParams),
  };
  const includeRawBoundaries = boundaryClauses.length > 0;

  return {
    params: rollupParams.concat(includeRawBoundaries ? rawFilter.params : []),
    sql: `
      WITH rolled_usage AS (
        SELECT
          r.session_id,
          COALESCE(s.host_id, r.host_id) AS effective_host_id,
          COALESCE(s.runtime_adapter, r.runtime_adapter) AS effective_adapter,
          COALESCE(s.status, r.session_status) AS effective_status,
          COALESCE(s.title, r.session_title) AS effective_title,
          COALESCE(s.updated_at, r.bucket_day || 'T23:59:59.999Z') AS effective_updated_at,
          r.model AS effective_model,
          r.usage_relation,
          r.records,
          r.cost_records,
          r.input_tokens,
          r.cached_input_tokens,
          r.cache_creation_input_tokens,
          r.cache_read_input_tokens,
          r.cache_write_input_tokens,
          r.output_tokens,
          r.reasoning_output_tokens,
          r.total_tokens,
          r.total_cost_usd
        FROM session_usage_daily_rollups r
        LEFT JOIN sessions s ON s.id = r.session_id
        ${rollupWhere ? `WHERE ${rollupWhere}` : ""}
      )
      ${
        includeRawBoundaries
          ? `,
        filtered_boundary_usage AS (
          SELECT
            u.*,
            COALESCE(s.host_id, u.host_id, 'unknown') AS effective_host_id,
            COALESCE(s.runtime_adapter, u.runtime_adapter, 'unknown') AS effective_adapter,
            COALESCE(s.status, u.session_status, 'archived') AS effective_status,
            COALESCE(s.title, u.session_title, u.session_id) AS effective_title,
            COALESCE(s.updated_at, u.timestamp) AS effective_updated_at,
            COALESCE(u.model, 'unknown') AS effective_model
          FROM session_usage u
          LEFT JOIN sessions s ON s.id = u.session_id
          ${rawFilter.where}
        ),
        eligible_boundary_usage AS (
          SELECT candidate.*
          FROM filtered_boundary_usage candidate
          WHERE NOT (
            (
              candidate.usage_kind = 'child_aggregate'
              OR (
                candidate.usage_relation = 'child'
                AND candidate.scope = 'run'
                AND json_valid(candidate.metadata_json)
                AND json_type(candidate.metadata_json, '$.totalToolUseCount')
                  IN ('integer', 'real')
              )
            )
            AND candidate.child_session_id IS NOT NULL
            AND EXISTS (
              SELECT 1
              FROM session_usage detailed
              WHERE detailed.session_id = candidate.session_id
                AND detailed.child_session_id = candidate.child_session_id
                AND detailed.usage_kind = 'child_request'
            )
          )
        ),
        boundary_usage AS (
          SELECT
            session_id,
            effective_host_id,
            effective_adapter,
            effective_status,
            effective_title,
            effective_updated_at,
            effective_model,
            usage_relation,
            COUNT(*) AS records,
            SUM(CASE WHEN total_cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS cost_records,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
            COALESCE(SUM(cache_creation_input_tokens), 0) AS cache_creation_input_tokens,
            COALESCE(SUM(cache_read_input_tokens), 0) AS cache_read_input_tokens,
            COALESCE(SUM(cache_write_input_tokens), 0) AS cache_write_input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(reasoning_output_tokens), 0) AS reasoning_output_tokens,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            COALESCE(SUM(total_cost_usd), 0) AS total_cost_usd
          FROM eligible_boundary_usage
          GROUP BY
            session_id,
            effective_host_id,
            effective_adapter,
            effective_status,
            effective_title,
            effective_updated_at,
            effective_model,
            usage_relation
        )`
          : ""
      },
      summary_usage AS (
        SELECT * FROM rolled_usage
        ${includeRawBoundaries ? "UNION ALL SELECT * FROM boundary_usage" : ""}
      )
    `,
  };
}

function totalsFromRow(row: Record<string, unknown>): UsageTotals {
  return {
    records: Number(row.records) || 0,
    costRecords: Number(row.cost_records) || 0,
    inputTokens: Number(row.input_tokens) || 0,
    cachedInputTokens: Number(row.cached_input_tokens) || 0,
    cacheCreationInputTokens: Number(row.cache_creation_input_tokens) || 0,
    cacheReadInputTokens: Number(row.cache_read_input_tokens) || 0,
    cacheWriteInputTokens: Number(row.cache_write_input_tokens) || 0,
    outputTokens: Number(row.output_tokens) || 0,
    reasoningOutputTokens: Number(row.reasoning_output_tokens) || 0,
    totalTokens: Number(row.total_tokens) || 0,
    totalCostUsd: Number(row.total_cost_usd) || 0,
  };
}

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

function breakdownRow(row: Record<string, unknown>): UsageBreakdownRow {
  return {
    id: String(row.id),
    ...totalsFromRow(row),
  };
}

function validSessionStatus(value: unknown): SessionStatus {
  const status = String(value);
  if (
    status === "created" ||
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "needs_attention" ||
    status === "finished" ||
    status === "failed" ||
    status === "stopping" ||
    status === "stopped" ||
    status === "archived"
  ) {
    return status;
  }
  return "archived";
}

export function listUsagePage(
  db: SessionStoreDatabase,
  query: SessionUsagePageQuery = {},
): SessionUsagePage {
  const limit = boundedLimit(query.limit);
  const cursor = decodeCursor(query.cursor);
  const filter = usageFilter(query, cursor);
  const rows = db
    .prepare(
      `
        ${eligibleUsageCte(filter)}
        SELECT *
        FROM eligible_usage
        ORDER BY timestamp DESC, id DESC
        LIMIT ?
      `,
    )
    .all(...filter.params, limit + 1) as Array<Record<string, unknown>>;
  const hasMore = rows.length > limit;
  const visibleRows = hasMore ? rows.slice(0, limit) : rows;
  const last = visibleRows.at(-1);
  return {
    records: visibleRows.map(usageFromRow),
    nextCursor:
      hasMore && last
        ? encodeCursor({ timestamp: String(last.timestamp), id: String(last.id) })
        : undefined,
    partial: false,
    failures: [],
  };
}

export function summarizeUsage(
  db: SessionStoreDatabase,
  query: SessionUsageQuery = {},
  generatedAt = new Date().toISOString(),
): UsageSummaryResponse {
  const source = summarySource(query);
  const groupingRows = db
    .prepare(
      `
        ${source.sql}
        SELECT 'total' AS kind, 'all' AS id, ${SUMMARY_TOTAL_COLUMNS}
        FROM summary_usage
        UNION ALL
        SELECT 'total' AS kind, 'direct' AS id, ${SUMMARY_TOTAL_COLUMNS}
        FROM summary_usage
        WHERE usage_relation = 'direct'
        UNION ALL
        SELECT 'total' AS kind, 'child' AS id, ${SUMMARY_TOTAL_COLUMNS}
        FROM summary_usage
        WHERE usage_relation = 'child'
        UNION ALL
        SELECT 'adapter' AS kind, effective_adapter AS id, ${SUMMARY_TOTAL_COLUMNS}
        FROM summary_usage
        GROUP BY effective_adapter
        UNION ALL
        SELECT 'model' AS kind, effective_model AS id, ${SUMMARY_TOTAL_COLUMNS}
        FROM summary_usage
        GROUP BY effective_model
        UNION ALL
        SELECT 'host' AS kind, effective_host_id AS id, ${SUMMARY_TOTAL_COLUMNS}
        FROM summary_usage
        GROUP BY effective_host_id
        UNION ALL
        SELECT 'status' AS kind, effective_status AS id, ${SUMMARY_TOTAL_COLUMNS}
        FROM summary_usage
        GROUP BY effective_status
      `,
    )
    .all(...source.params) as Array<Record<string, unknown>>;

  const sessionRows = db
    .prepare(
      `
        ${source.sql}
        SELECT
          session_id AS id,
          MAX(effective_title) AS title,
          MAX(effective_host_id) AS host_id,
          MAX(effective_adapter) AS adapter,
          MAX(effective_status) AS status,
          MAX(effective_updated_at) AS updated_at,
          COALESCE(SUM(CASE WHEN usage_relation = 'direct' THEN total_tokens ELSE 0 END), 0)
            AS direct_tokens,
          COALESCE(SUM(CASE WHEN usage_relation = 'child' THEN total_tokens ELSE 0 END), 0)
            AS child_tokens,
          ${SUMMARY_TOTAL_COLUMNS}
        FROM summary_usage
        GROUP BY session_id
        ORDER BY total_tokens DESC, updated_at DESC, id DESC
        LIMIT ?
      `,
    )
    .all(...source.params, SUMMARY_SESSION_LIMIT + 1) as Array<Record<string, unknown>>;

  const totalRows = new Map(
    groupingRows
      .filter((row) => row.kind === "total")
      .map((row) => [String(row.id), totalsFromRow(row)]),
  );
  const rowsFor = (kind: string) =>
    groupingRows
      .filter((row) => row.kind === kind)
      .map(breakdownRow)
      .sort(
        (left, right) => right.totalTokens - left.totalTokens || left.id.localeCompare(right.id),
      );
  const sessions = sessionRows.slice(0, SUMMARY_SESSION_LIMIT).map(
    (row): UsageSessionSummaryRow => ({
      id: String(row.id),
      title: String(row.title),
      hostId: String(row.host_id),
      adapter: String(row.adapter),
      status: validSessionStatus(row.status),
      updatedAt: String(row.updated_at),
      directTokens: Number(row.direct_tokens) || 0,
      childTokens: Number(row.child_tokens) || 0,
      ...totalsFromRow(row),
    }),
  );
  const adapters = rowsFor("adapter");
  const models = rowsFor("model");
  const hosts = rowsFor("host");
  const statuses = rowsFor("status");

  return {
    generatedAt,
    partial: false,
    failures: [],
    totals: totalRows.get("all") ?? emptyTotals(),
    directTotals: totalRows.get("direct") ?? emptyTotals(),
    childTotals: totalRows.get("child") ?? emptyTotals(),
    adapters,
    models,
    hosts,
    sessions,
    sessionsTruncated: sessionRows.length > SUMMARY_SESSION_LIMIT,
    options: {
      adapters: adapters.map((row) => row.id),
      models: models.map((row) => row.id),
      hostIds: hosts.map((row) => row.id),
      statuses: statuses.map((row) => validSessionStatus(row.id)),
    },
  };
}
