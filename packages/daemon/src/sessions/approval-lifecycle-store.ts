import { commitRuntimeEvent } from "./runtime-event-commit";
import type { Database } from "bun:sqlite";
import {
  canonicalWorkflowJson,
  type ApprovalLifecycleRecord,
  type RespondToApprovalRequest,
  type RuntimeEvent,
} from "@agent-canvas/shared";
import { type SessionStoreDatabase } from "./store";
import { persistAttention } from "../attention/store";

export function approvalAttentionItem(record: ApprovalLifecycleRecord, hostId: string) {
  return {
    id: `approval:${record.approvalId}`,
    hostId,
    sessionId: record.sessionId,
    type: "approval_needed" as const,
    severity: "normal" as const,
    title: `Permission requested for ${record.tool}.`,
    body:
      record.reason ??
      (record.state === "delivery_unknown"
        ? "Approval delivery is unknown; automatic retry is disabled."
        : undefined),
    createdAt: record.requestedAt,
    state: record.state === "resolved" ? ("resolved" as const) : ("open" as const),
    resolvedAt: record.resolvedAt,
  };
}

export function getApproval(
  db: SessionStoreDatabase,
  approvalId: string,
): ApprovalLifecycleRecord | undefined {
  const row = db
    .prepare("SELECT record_json FROM session_approvals WHERE approval_id = ?")
    .get(approvalId) as { record_json: string } | undefined;
  return row ? JSON.parse(row.record_json) : undefined;
}

export function listApprovals(
  db: SessionStoreDatabase,
  sessionId: string,
): ApprovalLifecycleRecord[] {
  return (
    db
      .prepare("SELECT record_json FROM session_approvals WHERE session_id = ? ORDER BY rowid")
      .all(sessionId) as { record_json: string }[]
  ).map((row) => JSON.parse(row.record_json));
}

function saveApproval(db: SessionStoreDatabase, record: ApprovalLifecycleRecord) {
  db.prepare(
    "INSERT INTO session_approvals (approval_id, session_id, record_json) VALUES (?, ?, ?) ON CONFLICT(approval_id) DO UPDATE SET record_json=excluded.record_json",
  ).run(record.approvalId, record.sessionId, JSON.stringify(record));
  const session = db.prepare("SELECT host_id FROM sessions WHERE id = ?").get(record.sessionId) as
    | { host_id: string }
    | undefined;
  // Lifecycle, receipt event, and exact attention item share the same commit.
  // There is no crash window in which a resolved approval leaves open attention.
  if (session) persistAttention(db, approvalAttentionItem(record, session.host_id));
}

/** Called inside the event append transaction. Legacy events remain non-authoritative. */
export function projectApprovalRequest(
  db: SessionStoreDatabase,
  event: RuntimeEvent,
  sequence: number,
) {
  if (event.type === "approval_updated" || event.type === "approval_resolved") {
    saveApproval(db, { ...event.approval, sequence });
    return;
  }
  if (event.type !== "approval_request" || !event.approvalId || !event.bindingId) return;
  const existing = getApproval(db, event.approvalId);
  if (existing) {
    if (
      existing.sessionId !== event.sessionId ||
      existing.bindingId !== event.bindingId ||
      existing.requestId !== event.requestId
    )
      throw new Error("Approval occurrence identity collision");
    return;
  }
  saveApproval(db, {
    runtimeGenerationId: event.runtimeGenerationId,
    approvalId: event.approvalId,
    bindingId: event.bindingId,
    sessionId: event.sessionId,
    providerInstanceId: event.providerInstanceId,
    providerKind: event.providerKind,
    requestId: event.requestId,
    tool: event.tool,
    detail: event.detail,
    choices: event.choices,
    requestedAt: event.timestamp,
    sequence,
    state: "pending",
  });
}

function publishState(db: Database, record: ApprovalLifecycleRecord, at: string) {
  const event: RuntimeEvent = {
    sessionId: record.sessionId,
    providerInstanceId: record.providerInstanceId,
    providerKind: record.providerKind,
    timestamp: at,
    eventId: `approval:${record.approvalId}:${record.actionId}:${record.state}`,
    runtimeGenerationId: record.runtimeGenerationId,
    type: record.state === "resolved" ? "approval_resolved" : "approval_updated",
    approval: record,
  };
  const committed = commitRuntimeEvent(db, event);
  if (!committed.inserted)
    throw new Error("Approval occurrence belongs to an inactive runtime generation");
  const persistedEvent = committed.event as Extract<
    RuntimeEvent,
    { type: "approval_updated" | "approval_resolved" }
  >;
  return {
    approval: persistedEvent.approval,
    event: persistedEvent,
    sequence: committed.sequence,
    committed,
  };
}

export type ApprovalActionInput = {
  sessionId: string;
  request: RespondToApprovalRequest;
  at: string;
};
export function beginApprovalAction(db: Database, input: ApprovalActionInput) {
  return db
    .transaction(() => {
      const { request, sessionId } = input;
      if (!request.approvalId || !request.bindingId || !request.actionId)
        return { status: "identity_required" as const };
      const record = getApproval(db, request.approvalId);
      if (
        !record ||
        record.sessionId !== sessionId ||
        record.bindingId !== request.bindingId ||
        record.requestId !== request.requestId
      )
        return { status: "not_found" as const };
      if (request.choiceId) {
        const choice = record.choices?.find((candidate) => candidate.id === request.choiceId);
        if (!choice || choice.decision !== request.decision) return { status: "conflict" as const };
      }
      const fingerprint = canonicalWorkflowJson({
        approvalId: request.approvalId,
        bindingId: request.bindingId,
        actionId: request.actionId,
        requestId: request.requestId,
        decision: request.decision,
        choiceId: request.choiceId,
        note: request.note,
      });
      const previous = db
        .prepare(
          "SELECT request_json FROM session_approval_actions WHERE approval_id = ? AND action_id = ?",
        )
        .get(record.approvalId, request.actionId) as { request_json: string } | undefined;
      if (previous) {
        if (previous.request_json !== fingerprint) return { status: "conflict" as const };
        return {
          status:
            record.state === "resolved"
              ? ("replayed" as const)
              : record.state === "unavailable"
                ? ("unavailable" as const)
                : ("delivery_unknown" as const),
          approval: record,
        };
      }
      if (record.state !== "pending") return { status: "conflict" as const };
      db.prepare(
        "INSERT INTO session_approval_actions (approval_id, action_id, request_json) VALUES (?, ?, ?)",
      ).run(record.approvalId, request.actionId, fingerprint);
      // Commit uncertainty BEFORE dispatch. A crash or ambiguous transport throw
      // leaves a durable non-actionable intent, never an automatic second write.
      const result = publishState(
        db,
        {
          ...record,
          state: "delivery_unknown",
          actionId: request.actionId,
          decision: request.decision,
          choiceId: request.choiceId,
          note: request.note,
        },
        input.at,
      );
      return { status: "dispatch" as const, ...result };
    })
    .immediate();
}

export function finishApprovalAction(
  db: Database,
  input: {
    approvalId: string;
    actionId: string;
    status: "accepted" | "stale" | "not_found";
    at: string;
  },
) {
  return db
    .transaction(() => {
      const record = getApproval(db, input.approvalId);
      if (!record || record.actionId !== input.actionId || record.state !== "delivery_unknown")
        throw new Error("Approval action is no longer current");
      return publishState(
        db,
        {
          ...record,
          state: input.status === "accepted" ? "resolved" : "unavailable",
          resolvedAt: input.status === "accepted" ? input.at : undefined,
          reason: input.status === "accepted" ? undefined : input.status,
        },
        input.at,
      );
    })
    .immediate();
}

export function deleteApprovals(db: SessionStoreDatabase, sessionId: string) {
  db.prepare(
    "DELETE FROM session_approval_actions WHERE approval_id IN (SELECT approval_id FROM session_approvals WHERE session_id = ?)",
  ).run(sessionId);
  db.prepare("DELETE FROM session_approvals WHERE session_id = ?").run(sessionId);
}
