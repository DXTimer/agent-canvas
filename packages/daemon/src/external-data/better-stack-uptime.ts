import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  BetterStackUptimeResource,
  CaptureBetterStackUptimeRequest,
  CaptureSourceResponse,
  DataConnectionRecord,
  ListBetterStackUptimeRequest,
  ListBetterStackUptimeResponse,
} from "@agent-canvas/shared";
import type { createCaptureStore } from "./capture-store";
import { readBoundedResponse } from "./telemetry";

const UPTIME_ORIGIN = "https://uptime.betterstack.com";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ITEMS_PER_PAGE = 50;

export type BetterStackUptimeItem = {
  id: string;
  type: "monitor" | "incident";
  attributes: Record<string, unknown>;
  relationships?: Record<string, unknown>;
};

export type BetterStackUptimePage = {
  items: BetterStackUptimeItem[];
  page: number;
  nextPage?: number;
};

export type BetterStackUptimeListInput = Omit<ListBetterStackUptimeRequest, "connectionId">;

export type BetterStackUptimeTransport = {
  list: (
    token: string,
    teamName: string,
    input: BetterStackUptimeListInput,
    signal?: AbortSignal,
  ) => Promise<BetterStackUptimePage>;
};

export function createBetterStackUptimeConnector({
  getConnection,
  resolveCredential,
  captureStore,
  localHostId,
  transport = createBetterStackUptimeTransport(),
}: {
  getConnection: (id: string) => DataConnectionRecord | undefined;
  resolveCredential: (id: string) => string | undefined | Promise<string | undefined>;
  captureStore: ReturnType<typeof createCaptureStore>;
  localHostId: string;
  transport?: BetterStackUptimeTransport;
}) {
  const connectionAndToken = async (connectionId: string, allowError = false) => {
    const connection = getConnection(connectionId);
    if (!connection) throw new Error(`Unknown data connection: ${connectionId}`);
    if (connection.kind !== "better-stack" || connection.config.accessMode !== "uptime") {
      throw new Error(`Connection ${connection.id} is not Better Stack Uptime.`);
    }
    if (connection.connectorHostId !== localHostId) {
      throw new Error(
        `Better Stack Uptime access must run on connector host ${connection.connectorHostId}.`,
      );
    }
    if (connection.status !== "active" && !(allowError && connection.status === "error")) {
      throw new Error(`Data connection is not active: ${connection.id}`);
    }
    const token = await resolveCredential(connection.id);
    if (!token) throw new Error(`Better Stack Uptime credential is not bound: ${connection.id}`);
    const teamName = requiredTeamName(connection.config.teamName);
    assertUptimeApiOrigin(connection.config.apiBaseUrl);
    return { connection, token, teamName };
  };

  const list = async (
    request: ListBetterStackUptimeRequest,
    signal?: AbortSignal,
  ): Promise<ListBetterStackUptimeResponse> => {
    const { connection, token, teamName } = await connectionAndToken(request.connectionId);
    const input = normalizeBetterStackUptimeInput(request, false);
    const result = await transport.list(token, teamName, input, signal);
    const items = result.items.map((item) => discoveredItem(input.resource, item));
    captureStore.persistDiscovery(connection.id, items);
    return {
      items,
      page: result.page,
      nextPage: result.nextPage,
      hasMore: result.nextPage !== undefined,
    };
  };

  const capture = async (
    request: CaptureBetterStackUptimeRequest,
    signal?: AbortSignal,
  ): Promise<CaptureSourceResponse> => {
    const { connection, token, teamName } = await connectionAndToken(request.connectionId);
    const input = normalizeBetterStackUptimeInput(request, true);
    const result = await transport.list(token, teamName, input, signal);
    signal?.throwIfAborted();
    const capturedAt = new Date().toISOString();
    const snapshot = {
      version: 1,
      provider: "better-stack",
      capability: "uptime",
      teamName,
      resource: input.resource,
      capturedAt,
      page: result.page,
      hasMore: result.nextPage !== undefined,
      filters: safeFilters(input),
      items: result.items,
    };
    const jsonBytes = new TextEncoder().encode(JSON.stringify(snapshot, null, 2));
    const markdownBytes = new TextEncoder().encode(uptimeMarkdown(snapshot));
    if (jsonBytes.byteLength + markdownBytes.byteLength > 8 * 1024 * 1024) {
      throw new Error("Better Stack Uptime snapshot exceeds 8 MiB.");
    }
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ teamName, ...safeFilters(input), page: input.page }))
      .digest("hex");
    return captureStore.persist({
      connectionId: connection.id,
      externalId: `uptime:${input.resource}:${fingerprint}`,
      kind: `better-stack-uptime-${input.resource}-snapshot`,
      title: boundedTitle(request.title, `${teamName} Better Stack ${input.resource} snapshot`),
      externalRevision: createHash("sha256").update(jsonBytes).digest("hex"),
      sourceUpdatedAt: capturedAt,
      metadata: {
        summary: `${result.items.length} Better Stack Uptime ${input.resource}`,
        provider: "better-stack",
        capability: "uptime",
        teamName,
        resource: input.resource,
        page: result.page,
        hasMore: result.nextPage !== undefined,
        filters: safeFilters(input),
        itemCount: result.items.length,
        excludedSensitiveFields:
          input.resource === "monitors"
            ? [
                "request_headers",
                "request_body",
                "environment_variables",
                "required_keyword",
                "url_credentials",
                "url_query",
                "url_fragment",
              ]
            : [
                "response_content",
                "response_options",
                "response_url",
                "screenshot_url",
                "origin_url",
                "metadata",
                "url_credentials",
                "url_query",
                "url_fragment",
              ],
        api: input.resource === "monitors" ? "uptime-v2" : "uptime-v3",
      },
      representations: [
        {
          bytes: markdownBytes,
          mediaType: "text/markdown",
          fileName: `${input.resource}.md`,
          role: "primary",
        },
        {
          bytes: jsonBytes,
          mediaType: "application/json",
          fileName: `${input.resource}.json`,
          role: "data",
        },
      ],
      trustLevel: "untrusted_external",
      sensitivity: request.sensitivity ?? "confidential",
      canvasId: request.canvasId,
      position: request.position,
    });
  };

  const validateConnection = async (id: string) => {
    const { token, teamName } = await connectionAndToken(id, true);
    await transport.list(token, teamName, { resource: "monitors", page: 1 });
    return {
      ok: true as const,
      detail: `Better Stack Uptime read access succeeded for team ${teamName}.`,
    };
  };

  return { list, capture, validateConnection };
}

export function createBetterStackUptimeTransport(): BetterStackUptimeTransport {
  return {
    list: async (token, teamName, rawInput, callerSignal) => {
      const input = normalizeBetterStackUptimeInput(rawInput, false);
      const path = input.resource === "monitors" ? "/api/v2/monitors" : "/api/v3/incidents";
      const url = new URL(path, UPTIME_ORIGIN);
      url.searchParams.set("team_name", requiredTeamName(teamName));
      url.searchParams.set("page", String(input.page));
      if (input.resource === "incidents") {
        if (input.from) url.searchParams.set("from", input.from);
        if (input.to) url.searchParams.set("to", input.to);
        if (input.resolved !== undefined) url.searchParams.set("resolved", String(input.resolved));
        if (input.acknowledged !== undefined) {
          url.searchParams.set("acknowledged", String(input.acknowledged));
        }
        if (input.monitorId) url.searchParams.set("monitor_id", input.monitorId);
      }
      const response = await fetchWithRetry(
        url,
        {
          headers: { authorization: `Bearer ${requiredToken(token)}`, accept: "application/json" },
          redirect: "error",
          signal: callerSignal,
        },
        10_000,
      );
      const bytes = await readBoundedResponse(response, MAX_RESPONSE_BYTES);
      if (!response.ok) {
        throw new Error(`Better Stack Uptime API request failed with status ${response.status}.`);
      }
      const body = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
      if (!Array.isArray(body.data) || body.data.length > MAX_ITEMS_PER_PAGE) {
        throw new Error("Better Stack Uptime returned an unsupported page.");
      }
      const items = body.data.map((item) => sanitizeItem(input.resource, item, teamName));
      const pagination = isRecord(body.pagination) ? body.pagination : {};
      return {
        items,
        page: input.page,
        nextPage: parseNextPage(pagination.next, path),
      };
    },
  };
}

export function normalizeBetterStackUptimeInput(
  raw: BetterStackUptimeListInput | ListBetterStackUptimeRequest,
  requireIncidentRange: boolean,
): Required<Pick<BetterStackUptimeListInput, "resource" | "page">> &
  Omit<BetterStackUptimeListInput, "resource" | "page"> {
  if (raw.resource !== "monitors" && raw.resource !== "incidents") {
    throw new Error("Better Stack Uptime resource must be monitors or incidents.");
  }
  const page = raw.page ?? 1;
  if (!Number.isInteger(page) || page < 1 || page > 10_000) {
    throw new Error("Better Stack Uptime page is invalid.");
  }
  if (raw.resource === "monitors") {
    if (
      raw.from !== undefined ||
      raw.to !== undefined ||
      raw.resolved !== undefined ||
      raw.acknowledged !== undefined ||
      raw.monitorId !== undefined
    ) {
      throw new Error("Incident filters cannot be used for Better Stack monitors.");
    }
    return { resource: raw.resource, page };
  }
  const from = optionalDate(raw.from, "from");
  const to = optionalDate(raw.to, "to");
  if ((from && !to) || (!from && to)) {
    throw new Error("Better Stack incident from/to dates must be provided together.");
  }
  if (requireIncidentRange && (!from || !to)) {
    throw new Error("Better Stack incident captures require an explicit from/to date range.");
  }
  if (from && to) {
    const fromTime = Date.parse(`${from}T00:00:00.000Z`);
    const toTime = Date.parse(`${to}T00:00:00.000Z`);
    if (fromTime > toTime || toTime - fromTime > 31 * 24 * 60 * 60 * 1_000) {
      throw new Error("Better Stack incident date range must be ordered and at most 31 days.");
    }
  }
  const monitorId = optionalIdentifier(raw.monitorId, "monitor id");
  return {
    resource: raw.resource,
    page,
    from,
    to,
    resolved: optionalBoolean(raw.resolved, "resolved"),
    acknowledged: optionalBoolean(raw.acknowledged, "acknowledged"),
    monitorId,
  };
}

function sanitizeItem(
  resource: BetterStackUptimeResource,
  value: unknown,
  expectedTeamName: string,
): BetterStackUptimeItem {
  if (!isRecord(value) || !isRecord(value.attributes)) {
    throw new Error("Better Stack Uptime returned an invalid resource.");
  }
  const id = requiredIdentifier(value.id, "resource id");
  const attributes = value.attributes;
  const teamName = requiredTeamName(attributes.team_name);
  if (teamName !== expectedTeamName) {
    throw new Error("Better Stack Uptime returned data outside the configured team.");
  }
  if (resource === "monitors") {
    return {
      id,
      type: "monitor",
      attributes: compact({
        pronounceable_name: boundedText(attributes.pronounceable_name, "monitor name", 500),
        url: safeOptionalUrl(attributes.url),
        monitor_type: boundedOptionalText(attributes.monitor_type, "monitor type", 100),
        monitor_group_id: optionalScalar(attributes.monitor_group_id),
        last_checked_at: optionalTimestamp(attributes.last_checked_at),
        status: boundedOptionalText(attributes.status, "monitor status", 100),
        team_name: teamName,
        verify_ssl: optionalBoolean(attributes.verify_ssl, "verify ssl"),
        check_frequency: optionalNumber(attributes.check_frequency),
        paused_at: optionalTimestamp(attributes.paused_at),
        created_at: optionalTimestamp(attributes.created_at),
        updated_at: optionalTimestamp(attributes.updated_at),
        regions: safeStringArray(attributes.regions, 16, 30),
      }),
    };
  }
  return {
    id,
    type: "incident",
    attributes: compact({
      name: boundedText(attributes.name, "incident name", 500),
      url: safeOptionalUrl(attributes.url),
      http_method: boundedOptionalText(attributes.http_method, "HTTP method", 20),
      cause: boundedOptionalText(attributes.cause, "incident cause", 2_000),
      started_at: optionalTimestamp(attributes.started_at),
      acknowledged_at: optionalTimestamp(attributes.acknowledged_at),
      resolved_at: optionalTimestamp(attributes.resolved_at),
      status: boundedOptionalText(attributes.status, "incident status", 100),
      team_name: teamName,
      regions: safeStringArray(attributes.regions, 16, 30),
      critical_alert: optionalBoolean(attributes.critical_alert, "critical alert"),
      monitor_id: relationshipId(value.relationships, "monitor"),
      heartbeat_id: relationshipId(value.relationships, "heartbeat"),
    }),
  };
}

function discoveredItem(resource: BetterStackUptimeResource, item: BetterStackUptimeItem) {
  const title =
    resource === "monitors"
      ? String(item.attributes.pronounceable_name ?? `Monitor ${item.id}`)
      : String(item.attributes.name ?? `Incident ${item.id}`);
  return {
    externalId: `${resource}:${item.id}`,
    kind: `better-stack-uptime-${resource === "monitors" ? "monitor" : "incident"}`,
    title: boundedTitle(title, `Better Stack ${resource}`),
    sourceUpdatedAt:
      resource === "monitors"
        ? (item.attributes.updated_at as string | undefined)
        : ((item.attributes.resolved_at as string | undefined) ??
          (item.attributes.acknowledged_at as string | undefined) ??
          (item.attributes.started_at as string | undefined)),
  };
}

function safeFilters(input: BetterStackUptimeListInput) {
  return compact({
    from: input.from,
    to: input.to,
    resolved: input.resolved,
    acknowledged: input.acknowledged,
    monitorId: input.monitorId,
  });
}

function uptimeMarkdown(snapshot: {
  teamName: string;
  resource: BetterStackUptimeResource;
  capturedAt: string;
  page: number;
  hasMore: boolean;
  items: BetterStackUptimeItem[];
}) {
  const lines = [
    `# Better Stack ${snapshot.resource}`,
    "",
    `Team: ${snapshot.teamName}`,
    `Captured: ${snapshot.capturedAt}`,
    `Page: ${snapshot.page}${snapshot.hasMore ? " (more pages available)" : ""}`,
    "",
  ];
  for (const item of snapshot.items) {
    const name = String(
      item.attributes.pronounceable_name ?? item.attributes.name ?? `${item.type} ${item.id}`,
    );
    lines.push(`## ${name}`, "", `- ID: ${item.id}`);
    for (const [key, value] of Object.entries(item.attributes)) {
      if (key === "pronounceable_name" || key === "name" || value === undefined) continue;
      lines.push(`- ${key}: ${Array.isArray(value) ? value.join(", ") : String(value)}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

async function fetchWithRetry(url: URL, init: RequestInit, timeoutMs: number) {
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
  throw new Error("Better Stack Uptime retry limit reached.");
}

function parseNextPage(value: unknown, expectedPath: string) {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 2_048) {
    throw new Error("Better Stack Uptime returned invalid pagination.");
  }
  const url = new URL(value);
  if (url.origin !== UPTIME_ORIGIN || url.pathname !== expectedPath) {
    throw new Error("Better Stack Uptime pagination escaped the official endpoint.");
  }
  const page = Number(url.searchParams.get("page"));
  if (!Number.isInteger(page) || page < 1 || page > 10_000) {
    throw new Error("Better Stack Uptime returned an invalid next page.");
  }
  return page;
}

function assertUptimeApiOrigin(value: unknown) {
  const url = new URL(String(value ?? UPTIME_ORIGIN));
  if (url.origin !== UPTIME_ORIGIN || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("Better Stack Uptime API URL must use the official endpoint.");
  }
}

function requiredTeamName(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > 200 || /[\r\n\0]/.test(value)) {
    throw new Error("Better Stack team name is required.");
  }
  return value.trim();
}

function requiredToken(value: unknown) {
  if (typeof value !== "string" || !value || value.length > 8_192 || /[\r\n\0]/.test(value)) {
    throw new Error("Better Stack Uptime token is invalid.");
  }
  return value;
}

function requiredIdentifier(value: unknown, label: string) {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error(`Better Stack ${label} is required.`);
  }
  const result = String(value);
  if (!/^[0-9]{1,64}$/.test(result)) throw new Error(`Better Stack ${label} is invalid.`);
  return result;
}

function optionalIdentifier(value: unknown, label: string) {
  return value === undefined ? undefined : requiredIdentifier(value, label);
}

function optionalDate(value: unknown, label: string) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`Better Stack incident ${label} date is invalid.`);
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new Error(`Better Stack incident ${label} date is invalid.`);
  }
  return value;
}

function optionalBoolean(value: unknown, label: string) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw new Error(`Better Stack ${label} must be boolean.`);
  return value;
}

function optionalNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optionalScalar(value: unknown) {
  return typeof value === "string" || typeof value === "number" ? value : undefined;
}

function boundedText(value: unknown, label: string, maximum: number) {
  if (typeof value !== "string" || !value || value.length > maximum || /[\0]/.test(value)) {
    throw new Error(`Better Stack ${label} is invalid.`);
  }
  return value;
}

function boundedOptionalText(value: unknown, label: string, maximum: number) {
  return value === undefined || value === null ? undefined : boundedText(value, label, maximum);
}

function optionalTimestamp(value: unknown) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new Error("Better Stack returned an invalid timestamp.");
  }
  return new Date(value).toISOString();
}

function safeOptionalUrl(value: unknown) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > 2_048) {
    throw new Error("Better Stack returned an invalid resource URL.");
  }
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Better Stack returned an unsupported resource URL.");
  }
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.toString();
}

function safeStringArray(value: unknown, maximumItems: number, maximumLength: number) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > maximumItems) {
    throw new Error("Better Stack returned an invalid string list.");
  }
  return value.map((item) => boundedText(item, "list value", maximumLength));
}

function relationshipId(value: unknown, key: string) {
  if (!isRecord(value) || !isRecord(value[key]) || !isRecord(value[key].data)) return undefined;
  return optionalIdentifier(value[key].data.id, `${key} relationship id`);
}

function compact(value: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function boundedTitle(value: unknown, fallback: string) {
  const title = typeof value === "string" && value.trim() ? value.trim() : fallback;
  return title.slice(0, 500);
}
