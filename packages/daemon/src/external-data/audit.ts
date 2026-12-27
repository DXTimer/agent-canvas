import { randomUUID } from "node:crypto";
import type { ExternalDataAuditOutcome, ExternalDataAuditRecord } from "@agent-canvas/shared";
import type { ExternalDataDatabase } from "./database";

export type ExternalDataAuditInput = {
  action: string;
  actorKind?: ExternalDataAuditRecord["actorKind"];
  actorId?: string;
  connectionId?: string;
  sourceItemId?: string;
  sourceRevisionId?: string;
  contextPackageId?: string;
  materializationId?: string;
  sourceHostId?: string;
  targetHostId?: string;
  bytes?: number;
  outcome: ExternalDataAuditOutcome;
  policyDecision?: string;
  detail?: Record<string, unknown>;
};

export type ExternalDataAuditRecorder = (input: ExternalDataAuditInput) => ExternalDataAuditRecord;

/**
 * One audit row, already validated and sanitised.
 *
 * Building it is pure and stays wherever the caller is; writing it is a
 * statement, and a statement belongs to whichever connection is handed to it.
 * That split is what lets an audit travel INSIDE a worker operation — the op
 * body calls `insertExternalDataAuditRow` with the worker's connection, so a
 * state change and the audit recording it land in one transaction — while the
 * dozens of standalone audit call sites keep writing on the main connection
 * until each one individually earns migration.
 *
 * Without the split, moving any state change that audits would have meant
 * either duplicating this INSERT inside operation bodies, or migrating every
 * audit caller at once. It is neither.
 */
export type ExternalDataAuditRow = {
  id: string;
  action: string;
  actorKind: string;
  // Null rather than optional: these are already normalised by `optionalText`,
  // so the row is exactly what the statement binds, with no further defaulting.
  actorId: string | null;
  connectionId: string | null;
  sourceItemId: string | null;
  sourceRevisionId: string | null;
  contextPackageId: string | null;
  materializationId: string | null;
  sourceHostId: string | null;
  targetHostId: string | null;
  bytes: number | null;
  outcome: string;
  policyDecision: string | null;
  detailJson: string;
  createdAt: string;
};

export function insertExternalDataAuditRow(
  db: { prepare(sql: string): { run(...params: unknown[]): unknown } },
  row: ExternalDataAuditRow,
) {
  db.prepare(
    `
      INSERT INTO external_data_audit (
        id, action, actor_kind, actor_id, connection_id, source_item_id,
        source_revision_id, context_package_id, materialization_id,
        source_host_id, target_host_id, bytes, outcome, policy_decision,
        detail_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
  ).run(
    row.id,
    row.action,
    row.actorKind,
    row.actorId,
    row.connectionId,
    row.sourceItemId,
    row.sourceRevisionId,
    row.contextPackageId,
    row.materializationId,
    row.sourceHostId,
    row.targetHostId,
    row.bytes,
    row.outcome,
    row.policyDecision,
    row.detailJson,
    row.createdAt,
  );
}

export function createExternalDataAudit({
  db,
  hostId,
  now,
}: {
  db: ExternalDataDatabase;
  hostId: string;
  now: () => string;
}) {
  /**
   * Validate and normalise an audit input into the row that will be written.
   *
   * Exposed because an audit that accompanies a state change has to travel
   * INSIDE that change's worker operation, and only the row can travel — the
   * statement runs on whichever connection the operation holds. Callers that
   * merely log keep using `record`, which is this plus an immediate write.
   */
  const buildRow = (input: ExternalDataAuditInput): ExternalDataAuditRow => {
    const id = randomUUID();
    const timestamp = now();
    const action = boundedText(input.action, "audit action", 120);
    const actorKind = input.actorKind ?? "daemon";
    if (!(["user", "daemon", "session", "system"] as const).includes(actorKind)) {
      throw new Error("Invalid external-data audit actor kind.");
    }
    if (!(["succeeded", "failed", "denied", "cancelled"] as const).includes(input.outcome)) {
      throw new Error("Invalid external-data audit outcome.");
    }
    const bytes = input.bytes;
    if (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes < 0)) {
      throw new Error("Invalid external-data audit byte count.");
    }
    const detail = sanitizeDetail(input.detail ?? {});
    const row: ExternalDataAuditRow = {
      id,
      action,
      actorKind,
      actorId: optionalText(input.actorId, "actor id"),
      connectionId: optionalText(input.connectionId, "connection id"),
      sourceItemId: optionalText(input.sourceItemId, "source item id"),
      sourceRevisionId: optionalText(input.sourceRevisionId, "source revision id"),
      contextPackageId: optionalText(input.contextPackageId, "context package id"),
      materializationId: optionalText(input.materializationId, "materialization id"),
      sourceHostId: optionalText(input.sourceHostId ?? hostId, "source host id"),
      targetHostId: optionalText(input.targetHostId, "target host id"),
      bytes: bytes ?? null,
      outcome: input.outcome,
      policyDecision: optionalText(input.policyDecision, "policy decision", 500),
      detailJson: JSON.stringify(detail),
      createdAt: timestamp,
    };
    return row;
  };

  const record: ExternalDataAuditRecorder = (input) => {
    const row = buildRow(input);
    insertExternalDataAuditRow(db, row);
    return get(row.id)!;
  };

  const get = (id: string): ExternalDataAuditRecord | undefined => {
    const row = db.prepare("SELECT * FROM external_data_audit WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? fromRow(row) : undefined;
  };

  const list = ({
    connectionId,
    action,
    outcome,
    correlationId,
    limit = 200,
  }: {
    connectionId?: string;
    action?: string;
    outcome?: ExternalDataAuditOutcome;
    correlationId?: string;
    limit?: number;
  } = {}) => {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
      throw new Error("Audit limit must be between 1 and 1000.");
    }
    const clauses: string[] = [];
    const parameters: unknown[] = [];
    if (connectionId) {
      clauses.push("connection_id = ?");
      parameters.push(connectionId);
    }
    if (action) {
      clauses.push("action = ?");
      parameters.push(action);
    }
    if (outcome) {
      clauses.push("outcome = ?");
      parameters.push(outcome);
    }
    if (correlationId) {
      clauses.push("json_extract(detail_json, '$.correlationId') = ?");
      parameters.push(boundedText(correlationId, "correlation id", 300));
    }
    parameters.push(limit);
    return db
      .prepare(
        `SELECT * FROM external_data_audit${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(...parameters)
      .map((row) => fromRow(row as Record<string, unknown>));
  };

  return { buildRow, record, get, list };
}

function fromRow(row: Record<string, unknown>): ExternalDataAuditRecord {
  return {
    id: String(row.id),
    action: String(row.action),
    actorKind: String(row.actor_kind) as ExternalDataAuditRecord["actorKind"],
    actorId: optional(row.actor_id),
    connectionId: optional(row.connection_id),
    sourceItemId: optional(row.source_item_id),
    sourceRevisionId: optional(row.source_revision_id),
    contextPackageId: optional(row.context_package_id),
    materializationId: optional(row.materialization_id),
    sourceHostId: optional(row.source_host_id),
    targetHostId: optional(row.target_host_id),
    bytes: row.bytes == null ? undefined : Number(row.bytes),
    outcome: String(row.outcome) as ExternalDataAuditOutcome,
    policyDecision: optional(row.policy_decision),
    detail: JSON.parse(String(row.detail_json)) as Record<string, unknown>,
    createdAt: String(row.created_at),
  };
}

function sanitizeDetail(value: Record<string, unknown>) {
  const encoded = JSON.stringify(value, (key, child) => {
    if (/(credential|secret|token|password|authorization|cookie)/i.test(key)) return "[redacted]";
    if (typeof child === "string")
      return child.replace(/https?:\/\/[^\s]+/g, "[url]").slice(0, 2_000);
    if (typeof child === "bigint") return child.toString();
    return child;
  });
  if (encoded.length > 16 * 1024) throw new Error("External-data audit detail exceeds 16 KiB.");
  return JSON.parse(encoded) as Record<string, unknown>;
}

function boundedText(value: string, label: string, maximum: number) {
  const text = value.trim();
  if (!text || text.length > maximum || /[\r\n]/.test(text)) throw new Error(`Invalid ${label}.`);
  return text;
}

function optionalText(value: string | undefined, label: string, maximum = 300) {
  return value === undefined ? null : boundedText(value, label, maximum);
}

function optional(value: unknown) {
  return value == null ? undefined : String(value);
}
