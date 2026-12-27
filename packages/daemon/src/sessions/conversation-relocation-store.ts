import { assertToolOutputReference } from "./conversation-tool-output";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { Database } from "bun:sqlite";
import type { SchemaDatabase } from "../db/migrations";

export const CONVERSATION_RELOCATION_LIMITS = {
  rows: 100_000,
  bytes: 128 * 1024 * 1024,
  rowBytes: 2 * 1024 * 1024,
  attachments: 10_000,
  attachmentBytes: 50 * 1024 * 1024,
};
export const CONVERSATION_RELOCATION_TABLES = {
  conversation_items: ["session_id", "item_key", "first_sequence", "last_sequence", "event_json"],
  conversation_tool_output_chunks: ["session_id", "item_key", "version", "chunk_index", "content"],
  conversation_state: ["session_id", "last_sequence", "active_turn_id", "catalog_json"],
  conversation_submissions: ["session_id", "submission_id", "created_at", "record_json"],
  conversation_attachments: ["attachment_id", "session_id", "record_json", "created_at"],
  runtime_event_receipts: [
    "session_id",
    "provider_instance_id",
    "runtime_generation_id",
    "event_id",
    "sequence",
  ],
  runtime_active_work: ["session_id", "kind", "work_key", "timestamp"],
  conversation_event_receipts: ["session_id", "event_id", "sequence"],
  conversation_hidden_turns: ["session_id", "thread_id", "turn_id", "hidden_at"],
  conversation_operations: ["session_id", "operation_id", "record_json"],
  conversation_answers: ["session_id", "request_id", "intent_hash", "response_json"],
  session_source_control_links: ["session_id", "identity", "record_json", "linked_at"],
  runtime_events: ["session_id", "seq", "event_json", "timestamp"],
  session_approvals: ["approval_id", "session_id", "record_json"],
  session_approval_actions: ["approval_id", "action_id", "request_json"],
} as const;
export type ConversationRelocationTable = keyof typeof CONVERSATION_RELOCATION_TABLES;
export type ConversationRelocationRow = {
  table: ConversationRelocationTable;
  row: Record<string, string | number | null>;
};

export function hasConversationRelocationState(db: SchemaDatabase, sessionId: string): boolean {
  // A legacy terminal stop can create only a status projection while moving.
  // It does not introduce new structured history after preflight.
  if (
    db
      .prepare(
        "SELECT 1 FROM conversation_items WHERE session_id = ? AND json_extract(event_json, '$.type') <> 'session_status' LIMIT 1",
      )
      .get(sessionId)
  )
    return true;
  return Object.keys(CONVERSATION_RELOCATION_TABLES)
    .filter(
      (table) =>
        table.startsWith("conversation_") &&
        !["conversation_items", "conversation_state", "conversation_event_receipts"].includes(
          table,
        ),
    )
    .some((table) =>
      Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE session_id = ? LIMIT 1`).get(sessionId)),
    );
}

export function conversationRelocationPage(
  db: SchemaDatabase,
  input: { sessionId: string; table: ConversationRelocationTable; afterRowid: number },
) {
  if (!(input.table in CONVERSATION_RELOCATION_TABLES) || !Number.isSafeInteger(input.afterRowid))
    throw new Error("Invalid conversation export cursor.");
  const where =
    input.table === "session_approval_actions"
      ? "approval_id IN (SELECT approval_id FROM session_approvals WHERE session_id = ?)"
      : "session_id = ?";
  return db
    .prepare(
      `SELECT rowid AS cursor, ${CONVERSATION_RELOCATION_TABLES[input.table].join(",")} FROM ${input.table} WHERE ${where} AND rowid > ? ORDER BY rowid LIMIT 16`,
    )
    .all(input.sessionId, input.afterRowid) as Array<
    Record<string, string | number | null> & { cursor: number }
  >;
}
export function validateConversationRelocationRow(
  value: unknown,
  sessionId: string,
): ConversationRelocationRow {
  if (!value || typeof value !== "object") throw new Error("Invalid conversation row.");
  const { table, row } = value as ConversationRelocationRow;
  const columns = CONVERSATION_RELOCATION_TABLES[table];
  if (
    !columns ||
    !row ||
    typeof row !== "object" ||
    Object.keys(row).length !== columns.length ||
    columns.some((column) => !(column in row)) ||
    Object.values(row).some(
      (value) =>
        value !== null &&
        typeof value !== "string" &&
        !(typeof value === "number" && Number.isSafeInteger(value)),
    )
  )
    throw new Error("Invalid conversation row fields.");
  if (table !== "session_approval_actions" && row.session_id !== sessionId)
    throw new Error("Conversation row belongs to another session.");
  for (const field of [
    "event_json",
    "record_json",
    "response_json",
    "request_json",
    "catalog_json",
  ])
    if (typeof row[field] === "string") {
      const record = JSON.parse(row[field]);
      if (!record || typeof record !== "object" || Array.isArray(record))
        throw new Error("Conversation JSON payload must be an object.");
      if (record.sessionId !== undefined && record.sessionId !== sessionId)
        throw new Error("Embedded conversation record belongs to another session.");
      if (
        field === "event_json" &&
        (record.sessionId !== sessionId ||
          typeof record.type !== "string" ||
          typeof record.timestamp !== "string" ||
          typeof record.providerInstanceId !== "string" ||
          typeof record.providerKind !== "string")
      )
        throw new Error("Invalid runtime event envelope.");
      if (
        table === "conversation_attachments" &&
        (record.id !== row.attachment_id ||
          !["image", "local_image", "resource"].includes(record.type))
      )
        throw new Error("Attachment identity or type does not match row.");
      if (
        table === "conversation_submissions" &&
        (record.id !== row.submission_id ||
          record.sessionId !== sessionId ||
          !record.input ||
          typeof record.input.text !== "string")
      )
        throw new Error("Submission identity or input does not match row.");
      if (table === "conversation_operations" && record.id !== row.operation_id)
        throw new Error("Operation identity does not match row.");
      if (table === "session_approvals" && record.approvalId !== row.approval_id)
        throw new Error("Approval identity does not match row.");
    }
  for (const key of ["seq", "sequence", "first_sequence", "last_sequence"])
    if (row[key] !== undefined && (typeof row[key] !== "number" || row[key] < 0))
      throw new Error("Invalid conversation sequence.");
  return { table, row };
}
function* records(path: string): Generator<unknown> {
  if (statSync(path).size > CONVERSATION_RELOCATION_LIMITS.bytes)
    throw new Error("Conversation history exceeds transfer limit.");
  const fd = openSync(path, "r"),
    buffer = Buffer.alloc(64 * 1024);
  let pending = Buffer.alloc(0),
    count = 0;
  try {
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (!n) break;
      pending = Buffer.concat([pending, buffer.subarray(0, n)]);
      let newline: number;
      while ((newline = pending.indexOf(10)) >= 0) {
        if (
          newline > CONVERSATION_RELOCATION_LIMITS.rowBytes ||
          ++count > CONVERSATION_RELOCATION_LIMITS.rows
        )
          throw new Error("Conversation row limit exceeded.");
        yield JSON.parse(pending.subarray(0, newline).toString("utf8"));
        pending = pending.subarray(newline + 1);
      }
      if (pending.length > CONVERSATION_RELOCATION_LIMITS.rowBytes)
        throw new Error("Conversation row exceeds transfer limit.");
    }
    if (pending.length) throw new Error("Conversation transfer is truncated.");
  } finally {
    closeSync(fd);
  }
}
export function importConversationRelocation(
  db: Database,
  input: {
    operationId: string;
    sessionId: string;
    targetHostId: string;
    epoch: number;
    digest: string;
    path: string;
  },
) {
  return db
    .transaction(() => {
      const receipt = db
        .prepare(
          "SELECT session_id,digest,epoch FROM conversation_relocation_imports WHERE operation_id = ?",
        )
        .get(input.operationId) as
        | { session_id: string; digest: string; epoch: number }
        | undefined;
      if (receipt) {
        if (
          receipt.session_id !== input.sessionId ||
          receipt.digest !== input.digest ||
          receipt.epoch !== input.epoch
        )
          throw new Error("Conversation import identity changed.");
        return { imported: false };
      }
      const placement = db
        .prepare("SELECT placement_owner_host_id,placement_epoch FROM sessions WHERE id = ?")
        .get(input.sessionId) as
        | { placement_owner_host_id: string; placement_epoch: number }
        | undefined;
      if (
        placement?.placement_owner_host_id !== input.targetHostId ||
        placement.placement_epoch !== input.epoch
      )
        throw new Error("Conversation import lost its target ownership fence.");
      db.prepare(
        "DELETE FROM session_approval_actions WHERE approval_id IN (SELECT approval_id FROM session_approvals WHERE session_id = ?)",
      ).run(input.sessionId);
      for (const table of Object.keys(CONVERSATION_RELOCATION_TABLES).filter(
        (table) => table !== "session_approval_actions",
      ))
        db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(input.sessionId);
      const statements = new Map<ConversationRelocationTable, ReturnType<Database["prepare"]>>();
      const approvals = new Set<string>();
      let rows = 0;
      for (const value of records(input.path)) {
        const { table, row } = validateConversationRelocationRow(value, input.sessionId);
        if (table === "session_approvals") approvals.add(String(row.approval_id));
        if (table === "session_approval_actions" && !approvals.has(String(row.approval_id)))
          throw new Error("Approval action belongs to another session.");
        let statement = statements.get(table);
        if (!statement) {
          const columns = CONVERSATION_RELOCATION_TABLES[table];
          statement = db.prepare(
            `INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
          );
          statements.set(table, statement);
        }
        statement.run(...CONVERSATION_RELOCATION_TABLES[table].map((column) => row[column]!));
        rows++;
      }
      const sequence = db
        .prepare("SELECT last_sequence FROM conversation_state WHERE session_id = ?")
        .get(input.sessionId) as { last_sequence: number } | undefined;
      const highest = db
        .prepare(
          `SELECT MAX(seq) AS seq FROM (
        SELECT MAX(last_sequence) AS seq FROM conversation_items WHERE session_id = ?
        UNION ALL SELECT MAX(sequence) FROM runtime_event_receipts WHERE session_id = ?
        UNION ALL SELECT MAX(seq) FROM runtime_events WHERE session_id = ?
      )`,
        )
        .get(input.sessionId, input.sessionId, input.sessionId) as { seq: number | null };
      if ((highest.seq ?? 0) > (sequence?.last_sequence ?? 0))
        throw new Error("Conversation transfer is missing its durable sequence head.");
      const brokenReference = db
        .prepare(
          `SELECT 1 FROM conversation_items item
        LEFT JOIN conversation_items reply ON reply.session_id = item.session_id
          AND reply.item_key = json_extract(item.event_json, '$.assistantTextItemKey')
        WHERE item.session_id = ? AND json_extract(item.event_json, '$.assistantTextItemKey') IS NOT NULL
          AND (json_extract(reply.event_json, '$.type') IS NOT 'message_chunk'
            OR json_type(reply.event_json, '$.text') IS NOT 'text') LIMIT 1`,
        )
        .get(input.sessionId);
      if (brokenReference)
        throw new Error("Conversation transfer is missing a retained final reply.");
      for (const row of db
        .prepare(
          `SELECT item_key, event_json FROM conversation_items
        WHERE session_id = ? AND json_extract(event_json, '$.outputRef') IS NOT NULL`,
        )
        .all(input.sessionId) as { item_key: string; event_json: string }[])
        assertToolOutputReference(
          db,
          input.sessionId,
          row.item_key,
          JSON.parse(row.event_json) as Extract<RuntimeEvent, { type: "tool_call" }>,
        );
      db.prepare(
        "INSERT INTO conversation_relocation_imports(operation_id,session_id,digest,epoch) VALUES(?,?,?,?)",
      ).run(input.operationId, input.sessionId, input.digest, input.epoch);
      return { imported: true, rows };
    })
    .immediate();
}
