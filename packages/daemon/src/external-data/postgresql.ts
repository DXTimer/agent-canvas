import { createHash } from "node:crypto";
import { SQL } from "bun";
import type {
  CapturePostgresQueryRequest,
  CaptureSourceResponse,
  DataConnectionRecord,
  IntegrationRouteInventory,
} from "@agent-canvas/shared";
import {
  ManagedCliInventoryDriftError,
  runManagedPsqlQuery,
  type ManagedPsqlQueryRunner,
} from "../integrations/managed-cli";
import type { createCaptureStore } from "./capture-store";
import { assertReadOnlyQuery, sqlCodeOnly } from "./postgresql-query-policy";

export { assertReadOnlyQuery } from "./postgresql-query-policy";

export type PostgresQueryResult = {
  rows: Record<string, unknown>[];
};

export type PostgresQueryRunner = (
  connection: DataConnectionRecord,
  credential: string | undefined,
  query: string,
  options: { rowLimit: number; timeoutMs: number; signal?: AbortSignal },
) => Promise<PostgresQueryResult>;

export function createPostgresConnector({
  getConnection,
  resolveCredential,
  captureStore,
  localHostId,
  runQuery = runPostgresQuery,
  runManagedQuery = runManagedPsqlQuery,
  onManagedCliVersionDrift,
}: {
  getConnection: (id: string) => DataConnectionRecord | undefined;
  resolveCredential: (id: string) => string | undefined | Promise<string | undefined>;
  captureStore: ReturnType<typeof createCaptureStore>;
  localHostId: string;
  runQuery?: PostgresQueryRunner;
  runManagedQuery?: ManagedPsqlQueryRunner;
  onManagedCliVersionDrift?: (setupPlanId: string) => void;
}) {
  const executeQuery = async (
    connection: DataConnectionRecord,
    credential: string | undefined,
    query: string,
    options: { rowLimit: number; timeoutMs: number; signal?: AbortSignal },
  ) => {
    const inventory = managedRouteInventory(connection);
    try {
      return await (inventory
        ? runManagedQuery(connection, credential, query, options, inventory)
        : runQuery(connection, credential, query, options));
    } catch (error) {
      const setupPlanId = connection.config.integrationSetupPlanId;
      if (error instanceof ManagedCliInventoryDriftError && typeof setupPlanId === "string") {
        onManagedCliVersionDrift?.(setupPlanId);
      }
      throw error;
    }
  };

  const validateConnection = async (id: string) => {
    const connection = getConnection(id);
    if (!connection) throw new Error(`Unknown data connection: ${id}`);
    if (connection.kind !== "postgresql") throw new Error(`Connection ${id} is not PostgreSQL.`);
    if (connection.connectorHostId !== localHostId) {
      throw new Error(
        `PostgreSQL access must run on connector host ${connection.connectorHostId}.`,
      );
    }
    if (connection.status === "disabled") throw new Error(`Data connection is disabled: ${id}`);
    await executeQuery(
      connection,
      await resolveCredential(connection.id),
      "SELECT 1 AS agent_canvas_health",
      {
        rowLimit: 1,
        timeoutMs: 5_000,
      },
    );
    return { ok: true as const, detail: "Read-only PostgreSQL query succeeded." };
  };

  const captureQuery = async (
    request: CapturePostgresQueryRequest,
    signal?: AbortSignal,
  ): Promise<CaptureSourceResponse> => {
    const connection = getConnection(request.connectionId);
    if (!connection) throw new Error(`Unknown data connection: ${request.connectionId}`);
    if (connection.kind !== "postgresql") {
      throw new Error(`Connection ${connection.id} is not PostgreSQL.`);
    }
    if (connection.connectorHostId !== localHostId) {
      throw new Error(
        `PostgreSQL capture must run on connector host ${connection.connectorHostId}.`,
      );
    }
    if (connection.status !== "active")
      throw new Error(`Data connection is not active: ${connection.id}`);
    const query = assertReadOnlyQuery(request.query);
    const rowLimit = boundedInteger(request.rowLimit, 500, 1, 10_000, "row limit");
    const byteLimit = boundedInteger(
      request.byteLimit,
      10 * 1024 * 1024,
      1_024,
      64 * 1024 * 1024,
      "byte limit",
    );
    const timeoutMs = boundedInteger(request.timeoutMs, 15_000, 100, 120_000, "timeout");
    const startedAt = performance.now();
    const result = await executeQuery(connection, await resolveCredential(connection.id), query, {
      rowLimit: rowLimit + 1,
      timeoutMs,
      signal,
    });
    const executionDurationMs = Math.max(0, Math.round(performance.now() - startedAt));
    const normalizedRows = result.rows.map((row) => jsonSafe(row) as Record<string, unknown>);
    let truncated = normalizedRows.length > rowLimit;
    const selected: Record<string, unknown>[] = [];
    let encodedBytes = 2;
    for (const row of normalizedRows.slice(0, rowLimit)) {
      const rowBytes = Buffer.byteLength(JSON.stringify(row)) + (selected.length ? 1 : 0);
      if (encodedBytes + rowBytes > byteLimit) {
        truncated = true;
        break;
      }
      selected.push(row);
      encodedBytes += rowBytes;
    }
    const columns = [...new Set(selected.flatMap((row) => Object.keys(row)))];
    const capturedAt = new Date().toISOString();
    const queryFingerprint = createHash("sha256").update(query).digest("hex");
    let json: string | undefined;
    let csv: string | undefined;
    let withinLimit = false;
    while (!withinLimit) {
      json = JSON.stringify({
        version: 1,
        capturedAt,
        rowCount: selected.length,
        truncated,
        columns,
        rows: selected,
      });
      csv = rowsToCsv(selected, columns);
      if (Buffer.byteLength(json) <= byteLimit && Buffer.byteLength(csv) <= byteLimit) {
        withinLimit = true;
        continue;
      }
      if (!selected.length) {
        throw new Error("PostgreSQL result metadata exceeds the configured byte limit.");
      }
      selected.pop();
      truncated = true;
    }
    if (json === undefined || csv === undefined) {
      throw new Error("PostgreSQL result normalization failed.");
    }
    const contentRevision = createHash("sha256").update(json).digest("hex");
    return captureStore.persist({
      connectionId: connection.id,
      externalId: `query:${queryFingerprint}`,
      kind: "postgresql-query-snapshot",
      title: boundedTitle(request.title, "PostgreSQL query snapshot"),
      externalRevision: contentRevision,
      sourceUpdatedAt: capturedAt,
      metadata: {
        summary: `${selected.length} PostgreSQL row${selected.length === 1 ? "" : "s"}${truncated ? " (truncated)" : ""}`,
        queryFingerprint,
        queryPreview: safeSqlPreview(query),
        databaseIdentity: createHash("sha256")
          .update(
            JSON.stringify({
              host: connection.config.hostname ?? connection.config.host,
              port: connection.config.port ?? 5432,
              database: connection.config.database,
              username: connection.config.username ?? connection.config.user,
            }),
          )
          .digest("hex"),
        executionTimestamp: capturedAt,
        executionDurationMs,
        rowCount: selected.length,
        columns,
        truncated,
        rowLimit,
        byteLimit,
        timeoutMs,
        accessRoute: managedRouteInventory(connection) ? "managed_cli" : "native",
        routeInventorySha256: managedRouteInventory(connection)?.sha256,
        routeInventoryVersion: managedRouteInventory(connection)?.version,
        integrationSetupPlanId:
          typeof connection.config.integrationSetupPlanId === "string"
            ? connection.config.integrationSetupPlanId
            : undefined,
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

  return { captureQuery, validateConnection };
}

function managedRouteInventory(
  connection: DataConnectionRecord,
): IntegrationRouteInventory | undefined {
  if (connection.config.integrationAccessRoute !== "managed_cli") return undefined;
  const value = connection.config.integrationRouteInventory;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Managed CLI capture inventory is unavailable.");
  }
  const inventory = value as Record<string, unknown>;
  if (
    inventory.command !== "psql" ||
    typeof inventory.executablePath !== "string" ||
    !inventory.executablePath.startsWith("/") ||
    typeof inventory.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(inventory.sha256) ||
    typeof inventory.version !== "string" ||
    !inventory.version
  ) {
    throw new Error("Managed CLI capture inventory is invalid.");
  }
  return {
    command: inventory.command,
    executablePath: inventory.executablePath,
    sha256: inventory.sha256,
    version: inventory.version,
  };
}

export async function runPostgresQuery(
  connection: DataConnectionRecord,
  credential: string | undefined,
  query: string,
  options: { rowLimit: number; timeoutMs: number; signal?: AbortSignal },
): Promise<PostgresQueryResult> {
  const config = postgresConfig(connection.config);
  const sql = new SQL({
    adapter: "postgres",
    hostname: config.hostname,
    port: config.port,
    database: config.database,
    username: config.username,
    password: credential,
    tls: config.tls,
    max: 1,
    connectionTimeout: Math.max(1, Math.ceil(options.timeoutMs / 1_000)),
  });
  const abort = () => void sql.close({ timeout: 0 }).catch(() => undefined);
  try {
    options.signal?.throwIfAborted();
    options.signal?.addEventListener("abort", abort, { once: true });
    await sql.connect();
    const rows = await sql.begin("read only", async (transaction) => {
      await transaction`SELECT set_config('statement_timeout', ${String(options.timeoutMs)}, true)`;
      const wrapped = `SELECT * FROM (${query}) AS agent_canvas_capture LIMIT ${options.rowLimit}`;
      return transaction.unsafe<Record<string, unknown>[]>(wrapped);
    });
    options.signal?.throwIfAborted();
    return { rows: Array.from(rows) };
  } finally {
    options.signal?.removeEventListener("abort", abort);
    await sql.close({ timeout: 1 }).catch(() => undefined);
  }
}

function postgresConfig(config: Record<string, unknown>) {
  const hostname = requiredString(config.hostname ?? config.host, "PostgreSQL hostname");
  const database = requiredString(config.database, "PostgreSQL database");
  const username = requiredString(config.username ?? config.user, "PostgreSQL username");
  const port = Number(config.port ?? 5432);
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new Error("Invalid PostgreSQL port.");
  const tls = config.tls === undefined ? true : Boolean(config.tls);
  return { hostname, database, username, port, tls };
}

function requiredString(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required.`);
  return value.trim();
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  label: string,
) {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new Error(`PostgreSQL ${label} must be between ${minimum} and ${maximum}.`);
  }
  return resolved;
}

function jsonSafe(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array)
    return { encoding: "base64", data: Buffer.from(value).toString("base64") };
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (typeof value === "object" && value) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, child]) => [
        key,
        jsonSafe(child),
      ]),
    );
  }
  return String(value);
}

function rowsToCsv(rows: Record<string, unknown>[], columns: string[]) {
  const line = (values: unknown[]) =>
    values
      .map((value) => {
        const text =
          value === null || value === undefined
            ? ""
            : typeof value === "object"
              ? JSON.stringify(value)
              : String(value);
        const safeText = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
        return `"${safeText.replaceAll('"', '""')}"`;
      })
      .join(",");
  return `${line(columns)}\n${rows.map((row) => line(columns.map((column) => row[column]))).join("\n")}${rows.length ? "\n" : ""}`;
}

function safeSqlPreview(query: string) {
  return sqlCodeOnly(query)
    .replace(/\b\d+(?:\.\d+)?\b/g, "?")
    .replace(/\s+/g, " ")
    .trim();
}

function boundedTitle(value: string, fallback: string) {
  const title = value.trim() || fallback;
  if (title.length > 200) throw new Error("PostgreSQL snapshot title exceeds 200 characters.");
  return title;
}
