import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  CaptureBetterStackQueryRequest,
  CapturePostHogQueryRequest,
  CaptureSourceResponse,
  DataConnectionRecord,
} from "@agent-canvas/shared";
import type { createCaptureStore } from "./capture-store";

type QueryRows = {
  rows: unknown[][];
  columns: string[];
  providerMetadata?: Record<string, unknown>;
};
type QueryOptions = {
  rowLimit: number;
  byteLimit: number;
  timeoutMs: number;
  signal?: AbortSignal;
};

export type PostHogQueryRunner = (
  connection: DataConnectionRecord,
  credential: string,
  query: string,
  options: QueryOptions,
) => Promise<QueryRows>;

export type BetterStackQueryRunner = PostHogQueryRunner;

export function createTelemetryConnectors({
  getConnection,
  resolveCredential,
  captureStore,
  localHostId,
  runPostHog = runPostHogQuery,
  runBetterStack = runBetterStackQuery,
}: {
  getConnection: (id: string) => DataConnectionRecord | undefined;
  resolveCredential: (id: string) => string | undefined | Promise<string | undefined>;
  captureStore: ReturnType<typeof createCaptureStore>;
  localHostId: string;
  runPostHog?: PostHogQueryRunner;
  runBetterStack?: BetterStackQueryRunner;
}) {
  const capture = async (
    provider: "posthog" | "better-stack",
    request: CapturePostHogQueryRequest | CaptureBetterStackQueryRequest,
    signal?: AbortSignal,
  ): Promise<CaptureSourceResponse> => {
    const connection = getConnection(request.connectionId);
    if (!connection) throw new Error(`Unknown data connection: ${request.connectionId}`);
    if (connection.kind !== provider)
      throw new Error(`Connection ${connection.id} is not ${provider}.`);
    if (connection.connectorHostId !== localHostId) {
      throw new Error(
        `${provider} capture must run on connector host ${connection.connectorHostId}.`,
      );
    }
    if (connection.status !== "active")
      throw new Error(`Data connection is not active: ${connection.id}`);
    const credential = await resolveCredential(connection.id);
    if (!credential) throw new Error(`${provider} credential is not bound: ${connection.id}`);
    const query = assertReadOnlyTelemetryQuery(request.query, provider);
    const providerPolicy = snapshotPolicy(provider, request);
    const options = {
      rowLimit: boundedInteger(request.rowLimit, 500, 1, 10_000, "row limit"),
      byteLimit: boundedInteger(
        request.byteLimit,
        10 * 1024 * 1024,
        1_024,
        64 * 1024 * 1024,
        "byte limit",
      ),
      timeoutMs: boundedInteger(request.timeoutMs, 15_000, 100, 120_000, "timeout"),
    };
    const capturedAt = new Date().toISOString();
    const queryFingerprint = createHash("sha256").update(query).digest("hex");
    if (providerPolicy.copyMode === "source_only") {
      return captureStore.persist({
        connectionId: connection.id,
        externalId: `query:${queryFingerprint}`,
        kind: `${provider}-query-snapshot`,
        title: boundedTitle(request.title, `${provider} query snapshot`),
        externalRevision: createHash("sha256")
          .update(JSON.stringify({ queryFingerprint, capturedAt, ...providerPolicy }))
          .digest("hex"),
        sourceUpdatedAt: capturedAt,
        metadata: {
          summary: `Provider-resident ${provider} query handle`,
          provider,
          queryFingerprint,
          queryPreview: safeQueryPreview(query),
          executionTimestamp: capturedAt,
          availability: "provider_resident",
          ...providerPolicy,
          ...options,
        },
        representations: [],
        sourceState: "source_available",
        trustLevel: "trusted_source",
        sensitivity: request.sensitivity ?? "confidential",
        canvasId: request.canvasId,
        position: request.position,
      });
    }
    const startedAt = performance.now();
    const result = await (provider === "posthog" ? runPostHog : runBetterStack)(
      connection,
      credential,
      query,
      { ...options, rowLimit: options.rowLimit + 1, signal },
    );
    const executionDurationMs = Math.max(0, Math.round(performance.now() - startedAt));
    const normalized = normalizeRows(result, options.rowLimit, options.byteLimit);
    let json: string | undefined;
    let csv: string | undefined;
    let withinLimit = false;
    while (!withinLimit) {
      json = JSON.stringify({
        version: 1,
        provider,
        capturedAt,
        columns: normalized.columns,
        rowCount: normalized.rows.length,
        truncated: normalized.truncated,
        rows: normalized.rows,
      });
      csv = rowsToCsv(normalized.rows, normalized.columns);
      if (
        Buffer.byteLength(json) <= options.byteLimit &&
        Buffer.byteLength(csv) <= options.byteLimit
      ) {
        withinLimit = true;
        continue;
      }
      if (!normalized.rows.length)
        throw new Error(`${provider} result metadata exceeds the configured byte limit.`);
      normalized.rows.pop();
      normalized.truncated = true;
    }
    if (json === undefined || csv === undefined) {
      throw new Error(`${provider} result normalization failed.`);
    }
    return captureStore.persist({
      connectionId: connection.id,
      externalId: `query:${queryFingerprint}`,
      kind: `${provider}-query-snapshot`,
      title: boundedTitle(request.title, `${provider} query snapshot`),
      externalRevision: createHash("sha256").update(json).digest("hex"),
      sourceUpdatedAt: capturedAt,
      metadata: {
        summary: `${normalized.rows.length} ${provider} row${normalized.rows.length === 1 ? "" : "s"}${normalized.truncated ? " (truncated)" : ""}`,
        provider,
        queryFingerprint,
        queryPreview: safeQueryPreview(query),
        columns: normalized.columns,
        rowCount: normalized.rows.length,
        truncated: normalized.truncated,
        executionTimestamp: capturedAt,
        executionDurationMs,
        ...providerPolicy,
        providerMetadata: safeProviderMetadata(result.providerMetadata),
        ...options,
      },
      representations: [
        {
          bytes: new TextEncoder().encode(json),
          mediaType: "application/json",
          fileName: "result.json",
          role: "data",
        },
        {
          bytes: new TextEncoder().encode(csv),
          mediaType: "text/csv",
          fileName: "result.csv",
          role: "data",
        },
      ],
      trustLevel: "trusted_source",
      sensitivity: request.sensitivity ?? "confidential",
      canvasId: request.canvasId,
      position: request.position,
    });
  };

  return {
    capturePostHog: (request: CapturePostHogQueryRequest, signal?: AbortSignal) =>
      capture("posthog", request, signal),
    captureBetterStack: (request: CaptureBetterStackQueryRequest, signal?: AbortSignal) =>
      capture("better-stack", request, signal),
    validateConnection: async (id: string) => {
      const connection = getConnection(id);
      if (!connection) throw new Error(`Unknown data connection: ${id}`);
      if (connection.kind !== "posthog" && connection.kind !== "better-stack") {
        throw new Error(`Connection ${id} is not a telemetry source.`);
      }
      if (connection.connectorHostId !== localHostId) {
        throw new Error(
          `${connection.kind} access must run on connector host ${connection.connectorHostId}.`,
        );
      }
      if (connection.status === "disabled") throw new Error(`Data connection is disabled: ${id}`);
      const credential = await resolveCredential(id);
      if (!credential) throw new Error(`${connection.kind} credential is not bound: ${id}`);
      const runner = connection.kind === "posthog" ? runPostHog : runBetterStack;
      await runner(connection, credential, "SELECT 1 AS agent_canvas_health", {
        rowLimit: 1,
        byteLimit: 1024 * 1024,
        timeoutMs: 5_000,
      });
      return { ok: true as const, detail: `${connection.kind} read query succeeded.` };
    },
  };
}

export async function runPostHogQuery(
  connection: DataConnectionRecord,
  credential: string,
  query: string,
  options: QueryOptions,
): Promise<QueryRows> {
  const baseUrl = publicApiUrl(
    connection.config.baseUrl ?? "https://us.posthog.com",
    "PostHog base URL",
  );
  const projectId = requiredIdentifier(connection.config.projectId, "PostHog project id");
  const wrapped = `SELECT * FROM (${query}) AS agent_canvas_capture LIMIT ${options.rowLimit}`;
  const response = await fetchWithRateLimitRetry(
    new URL(`/api/projects/${encodeURIComponent(projectId)}/query/`, baseUrl),
    {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ query: { kind: "HogQLQuery", query: wrapped } }),
      signal: options.signal,
    },
    options.timeoutMs,
  );
  const bytes = await readBoundedResponse(response, options.byteLimit);
  if (!response.ok) throw providerHttpError("PostHog", response.status, bytes);
  const body = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  if (!Array.isArray(body.results))
    throw new Error("PostHog API returned an unsupported query response.");
  const rows = body.results;
  const columns = Array.isArray(body.columns) ? body.columns.map(String) : inferColumns(rows);
  return { rows: rows.map((row) => rowToArray(row, columns)), columns };
}

export async function runBetterStackQuery(
  connection: DataConnectionRecord,
  credential: string,
  query: string,
  options: QueryOptions,
): Promise<QueryRows> {
  const endpoint = publicApiUrl(connection.config.endpoint, "Better Stack SQL endpoint");
  const username = requiredIdentifier(connection.config.username, "Better Stack SQL username");
  endpoint.searchParams.set(
    "max_execution_time",
    String(Math.max(1, Math.ceil(options.timeoutMs / 1_000))),
  );
  endpoint.searchParams.set("output_format_pretty_row_numbers", "0");
  const wrapped = `SELECT * FROM (${stripClickHouseFormat(query)}) AS agent_canvas_capture LIMIT ${options.rowLimit} FORMAT JSONEachRow`;
  const response = await fetchWithRateLimitRetry(
    endpoint,
    {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${username}:${credential}`).toString("base64")}`,
        "content-type": "text/plain; charset=utf-8",
      },
      body: wrapped,
      signal: options.signal,
    },
    options.timeoutMs,
  );
  const bytes = await readBoundedResponse(response, options.byteLimit);
  if (!response.ok) throw providerHttpError("Better Stack", response.status, bytes);
  const rows = new TextDecoder()
    .decode(bytes)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown);
  const columns = inferColumns(rows);
  return { rows: rows.map((row) => rowToArray(row, columns)), columns };
}

export function assertReadOnlyTelemetryQuery(input: string, provider: string) {
  const query = input.trim();
  if (!query) throw new Error(`${provider} query is required.`);
  const code = sqlCodeOnly(query);
  const semicolons = [...code.matchAll(/;/g)].map((match) => match.index ?? 0);
  if (semicolons.length > 1 || (semicolons.length === 1 && code.slice(semicolons[0] + 1).trim())) {
    throw new Error(`${provider} captures accept exactly one statement.`);
  }
  const withoutTerminator = semicolons.length ? query.slice(0, semicolons[0]).trim() : query;
  if (!/^(select|with)\b/i.test(sqlCodeOnly(withoutTerminator).trim())) {
    throw new Error(`${provider} captures accept SELECT or WITH queries only.`);
  }
  if (
    /\b(insert|update|delete|alter|create|drop|truncate|attach|detach|optimize|kill|system|grant|revoke|into\s+outfile)\b/i.test(
      code,
    )
  ) {
    throw new Error(`${provider} capture queries cannot mutate or administer data.`);
  }
  return withoutTerminator;
}

export async function readBoundedResponse(response: Response, maxBytes: number) {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new Error(`Provider response exceeds ${maxBytes} bytes.`);
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error(`Provider response exceeds ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function fetchWithRateLimitRetry(url: URL, init: RequestInit, timeoutMs: number) {
  const callerSignal = init.signal ?? undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const response = await fetch(url, { ...init, signal });
    if (response.status !== 429 || attempt === 2) return response;
    const retryAfter = Math.min(
      10,
      Math.max(0, Number(response.headers.get("retry-after") ?? "1") || 1),
    );
    await response.body?.cancel();
    await delay(retryAfter * 1_000, undefined, callerSignal ? { signal: callerSignal } : undefined);
  }
  throw new Error("Provider retry limit reached.");
}

function snapshotPolicy(
  provider: "posthog" | "better-stack",
  request: CapturePostHogQueryRequest | CaptureBetterStackQueryRequest,
) {
  const timeRange = validateTimeRange(request.timeRange, provider === "better-stack");
  const timezone = boundedOptionalString(request.timezone, "timezone", 100);
  if (provider === "better-stack") {
    const betterStack = request as CaptureBetterStackQueryRequest;
    const copyMode = betterStack.copyMode ?? "managed_copy";
    if (copyMode !== "managed_copy" && copyMode !== "source_only") {
      throw new Error("Better Stack copy mode must be managed_copy or source_only.");
    }
    return {
      timeRange,
      timezone: timezone ?? "provider_default",
      sourceId: boundedOptionalString(betterStack.sourceId, "source id", 200),
      copyMode,
    };
  }
  const postHog = request as CapturePostHogQueryRequest;
  const sampling = postHog.sampling;
  if (sampling !== undefined && (!Number.isFinite(sampling) || sampling <= 0 || sampling > 1)) {
    throw new Error("PostHog sampling must be greater than 0 and at most 1.");
  }
  const breakdowns = postHog.breakdowns?.map(
    (value) => boundedOptionalString(value, "breakdown", 200)!,
  );
  if (breakdowns && breakdowns.length > 20)
    throw new Error("PostHog supports at most 20 breakdowns.");
  let filters: Record<string, unknown> | undefined;
  if (postHog.filters !== undefined) {
    const encoded = JSON.stringify(postHog.filters);
    if (encoded.length > 64 * 1024) throw new Error("PostHog filters exceed 64 KiB.");
    filters = JSON.parse(encoded) as Record<string, unknown>;
  }
  return {
    insightId: boundedOptionalString(postHog.insightId, "insight id", 200),
    timeRange: timeRange ?? { kind: "query_defined" },
    filters,
    breakdowns,
    timezone: timezone ?? "provider_default",
    sampling: sampling ?? "provider_default",
    copyMode: "managed_copy" as const,
  };
}

function validateTimeRange(value: { from: string; to: string } | undefined, required: boolean) {
  if (!value) {
    if (required) throw new Error("Better Stack captures require an explicit time range.");
    return undefined;
  }
  const from = new Date(value.from);
  const to = new Date(value.to);
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to) {
    throw new Error("Capture time range must have valid ordered from/to timestamps.");
  }
  if (to.getTime() - from.getTime() > 31 * 24 * 60 * 60 * 1_000) {
    throw new Error("Capture time range may span at most 31 days.");
  }
  return { from: from.toISOString(), to: to.toISOString() };
}

function boundedOptionalString(value: unknown, label: string, maximum: number) {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > maximum ||
    /[\r\n]/.test(value)
  ) {
    throw new Error(`Invalid ${label}.`);
  }
  return value.trim();
}

function normalizeRows(result: QueryRows, rowLimit: number, byteLimit: number) {
  const columns = result.columns.slice(0, 500).map((column) => String(column).slice(0, 300));
  const rows: unknown[][] = [];
  let size = 256 + Buffer.byteLength(JSON.stringify(columns));
  let truncated = result.rows.length > rowLimit;
  for (const raw of result.rows.slice(0, rowLimit)) {
    const row = raw.slice(0, columns.length).map(jsonSafe);
    const rowSize = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (size + rowSize > byteLimit) {
      truncated = true;
      break;
    }
    rows.push(row);
    size += rowSize;
  }
  return { rows, columns, truncated };
}

function publicApiUrl(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required.`);
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error(`${label} must be credential-free HTTPS.`);
  return url;
}

function requiredIdentifier(value: unknown, label: string) {
  if (typeof value !== "string" && typeof value !== "number")
    throw new Error(`${label} is required.`);
  const result = String(value).trim();
  if (!/^[a-z0-9_.@-]{1,200}$/i.test(result)) throw new Error(`${label} is invalid.`);
  return result;
}

function providerHttpError(provider: string, status: number, bytes: Uint8Array) {
  let code: unknown;
  try {
    const body = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    code = body.code ?? body.type;
  } catch {
    // Non-JSON error responses intentionally contribute no provider detail.
  }
  return new Error(
    `${provider} API request failed (${status})${typeof code === "string" && /^[a-z0-9_-]{1,80}$/i.test(code) ? `: ${code}` : ""}.`,
  );
}

function inferColumns(rows: unknown[]) {
  const first = rows.find((row) => row && typeof row === "object");
  if (Array.isArray(first)) return first.map((_, index) => `column_${index + 1}`);
  return first && typeof first === "object" ? Object.keys(first as Record<string, unknown>) : [];
}

function rowToArray(row: unknown, columns: string[]) {
  if (Array.isArray(row)) return row;
  if (row && typeof row === "object")
    return columns.map((column) => (row as Record<string, unknown>)[column]);
  return [row];
}

function jsonSafe(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, jsonSafe(child)]));
  return String(value);
}

function rowsToCsv(rows: unknown[][], columns: string[]) {
  const cell = (value: unknown) => {
    const text =
      value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
    const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return `"${safe.replaceAll('"', '""')}"`;
  };
  return `${columns.map(cell).join(",")}\n${rows.map((row) => row.map(cell).join(",")).join("\n")}${rows.length ? "\n" : ""}`;
}

function safeProviderMetadata(value?: Record<string, unknown>) {
  if (!value) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key, child]) =>
        /^[a-z][a-z0-9_]{0,60}$/i.test(key) &&
        ["string", "number", "boolean"].includes(typeof child),
    ),
  );
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  label: string,
) {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < minimum || resolved > maximum)
    throw new Error(`${label} must be between ${minimum} and ${maximum}.`);
  return resolved;
}

function boundedTitle(value: string, fallback: string) {
  const title = value.trim() || fallback;
  if (title.length > 200) throw new Error("Snapshot title exceeds 200 characters.");
  return title;
}

function safeQueryPreview(query: string) {
  return sqlCodeOnly(query)
    .replace(/\b\d+(?:\.\d+)?\b/g, "?")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

function stripClickHouseFormat(query: string) {
  return query.replace(/\s+format\s+[a-z0-9_]+\s*$/i, "").trim();
}

function sqlCodeOnly(input: string) {
  let output = "";
  let index = 0;
  let state: "code" | "single" | "double" | "line" | "block" = "code";
  while (index < input.length) {
    const char = input[index];
    const next = input[index + 1];
    if (state === "code" && char === "'") state = "single";
    else if (state === "code" && char === '"') state = "double";
    else if (state === "code" && char === "-" && next === "-") {
      state = "line";
      output += "  ";
      index += 2;
      continue;
    } else if (state === "code" && char === "/" && next === "*") {
      state = "block";
      output += "  ";
      index += 2;
      continue;
    } else if (state === "single" && char === "'" && next === "'") {
      output += "  ";
      index += 2;
      continue;
    } else if (state === "single" && char === "'") state = "code";
    else if (state === "double" && char === '"' && next === '"') {
      output += "  ";
      index += 2;
      continue;
    } else if (state === "double" && char === '"') state = "code";
    else if (state === "line" && (char === "\n" || char === "\r")) state = "code";
    else if (state === "block" && char === "*" && next === "/") {
      state = "code";
      output += "  ";
      index += 2;
      continue;
    }
    output += state === "code" ? char : " ";
    index += 1;
  }
  return output;
}
