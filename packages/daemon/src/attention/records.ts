import type { AttentionItemRecord, NormalizedEventType } from "@agent-canvas/shared";
import { limitAttentionItem } from "../system/payload-limits";

const attentionSeverityRank: Record<AttentionItemRecord["severity"], number> = {
  critical: 3,
  high: 2,
  normal: 1,
};

export function attentionFromRow(row: Record<string, unknown>): AttentionItemRecord {
  return limitAttentionItem({
    id: String(row.id),
    hostId: String(row.host_id),
    sessionId: row.session_id ? String(row.session_id) : undefined,
    nodeId: row.node_id ? String(row.node_id) : undefined,
    type: String(row.type) as AttentionItemRecord["type"],
    severity: String(row.severity) as AttentionItemRecord["severity"],
    title: String(row.title),
    body: row.body ? String(row.body) : undefined,
    suggestedActions: row.suggested_actions_json
      ? (JSON.parse(String(row.suggested_actions_json)) as string[])
      : undefined,
    createdAt: String(row.created_at),
    resolvedAt: row.resolved_at ? String(row.resolved_at) : undefined,
    state: row.state === "resolved" || row.state === "superseded" ? row.state : "open",
  });
}

export function sortAttentionInbox(items: AttentionItemRecord[]) {
  return items
    .filter((item) => item.state === "open")
    .sort((left, right) => {
      const severityDelta =
        attentionSeverityRank[right.severity] - attentionSeverityRank[left.severity];
      if (severityDelta !== 0) return severityDelta;
      const createdDelta = timestampMs(right.createdAt) - timestampMs(left.createdAt);
      if (createdDelta !== 0) return createdDelta;
      return left.id.localeCompare(right.id);
    });
}

export function attentionTypeForEvent(
  type: NormalizedEventType,
): AttentionItemRecord["type"] | null {
  if (type === "question") return "question";
  if (type === "approval_needed") return "approval_needed";
  if (type === "session_failed") return "failed";
  if (type === "turn_finished" || type === "session_finished") return "review_ready";
  return null;
}

function timestampMs(value: string) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
