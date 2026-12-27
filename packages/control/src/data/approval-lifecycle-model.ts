import type { ApprovalLifecycleRecord, RuntimeEvent } from "@agent-canvas/shared";

export function mergeApprovalRecords(
  current: readonly ApprovalLifecycleRecord[],
  incoming: readonly ApprovalLifecycleRecord[],
) {
  const records = new Map(current.map((record) => [record.approvalId, record]));
  for (const record of incoming) {
    const previous = records.get(record.approvalId);
    if (previous && record.state === "pending" && previous.state !== "pending") continue;
    if (!previous || record.sequence > previous.sequence) records.set(record.approvalId, record);
  }
  return [...records.values()];
}

export function approvalRecordFromEvent(
  event: RuntimeEvent,
  sequence: number,
): ApprovalLifecycleRecord | undefined {
  if (event.type === "approval_resolved" || event.type === "approval_updated") {
    if (
      event.approval.sessionId !== event.sessionId ||
      event.approval.providerInstanceId !== event.providerInstanceId
    )
      return;
    return { ...event.approval, sequence };
  }
  if (event.type !== "approval_request" || !event.approvalId || !event.bindingId) return;
  return {
    sessionId: event.sessionId,
    providerInstanceId: event.providerInstanceId,
    providerKind: event.providerKind,
    approvalId: event.approvalId,
    bindingId: event.bindingId,
    requestId: event.requestId,
    tool: event.tool,
    detail: event.detail,
    requestedAt: event.timestamp,
    state: "pending",
    sequence,
  };
}
