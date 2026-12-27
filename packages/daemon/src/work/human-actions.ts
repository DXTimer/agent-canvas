import type { WorkflowAttentionItem } from "@agent-canvas/shared";
import type {
  HostHumanAction,
  HostHumanActions,
  PendingProviderRequest,
  SessionRecord,
} from "@agent-canvas/shared";
import type { SessionStoreDatabase } from "../sessions/store";
import type { ProviderHumanRequestSession } from "../sessions/provider-runtime/provider-service";

export type HumanActionSession = ProviderHumanRequestSession & Pick<SessionRecord, "title">;

/** A read-only host projection. It never adopts work or changes attention history. */
export type WorkflowDecisionSource = { item: WorkflowAttentionItem; workflowTitle: string };

export function readHostHumanActions({
  db,
  hostId,
  contextIds,
  now,
  listProviderRequests,
  listWorkflowDecisions,
}: {
  db: SessionStoreDatabase;
  hostId: string;
  contextIds: string[];
  now: () => string;
  listProviderRequests?: (session: HumanActionSession) => PendingProviderRequest[];
  /** Open workflow run decisions; they wait for a person like any other action here. */
  listWorkflowDecisions?: () => WorkflowDecisionSource[];
}): HostHumanActions {
  const items: HostHumanAction[] = [];
  const issues: HostHumanActions["issues"] = [];
  function read<T>(source: string, operation: () => T): T | undefined {
    try {
      return operation();
    } catch {
      issues.push({
        source,
        message: "Action information is unavailable. Refresh before responding.",
      });
    }
  }
  const sessions =
    read(
      "sessions",
      () =>
        db
          .prepare(
            `SELECT s.id, s.host_id, s.runtime_adapter, s.adapter_session_id, s.status, s.title
      FROM sessions s WHERE COALESCE(s.placement_owner_host_id, s.host_id) = $host
      AND s.context_id IN (SELECT value FROM json_each($contexts)) ORDER BY s.id`,
          )
          .all({ $host: hostId, $contexts: JSON.stringify(contextIds) }) as (Record<
          string,
          unknown
        > & {
          id: string;
        })[],
    ) ?? [];
  const savedProvider =
    read(
      "provider_attention",
      () =>
        db
          .prepare(
            `SELECT a.* FROM attention_items a
    WHERE a.host_id = $host AND a.state = 'open' AND a.type IN ('approval_needed', 'question')
    AND a.session_id IN (SELECT value FROM json_each($sessions))`,
          )
          .all({
            $host: hostId,
            $sessions: JSON.stringify(sessions.map((row) => row.id)),
          }) as Record<string, unknown>[],
    ) ?? [];
  let staleProviderCount = 0;
  const seen = new Set<string>();
  for (const row of sessions) {
    const session: HumanActionSession = {
      id: row.id,
      hostId: String(row.host_id),
      runtimeAdapter: row.runtime_adapter as SessionRecord["runtimeAdapter"],
      adapterSessionId: row.adapter_session_id ? String(row.adapter_session_id) : undefined,
      status: row.status as SessionRecord["status"],
      title: String(row.title),
    };
    const current = read(`provider:${row.id}`, () => {
      if (!listProviderRequests) throw new Error("Provider source unavailable");
      return listProviderRequests(session);
    });
    if (!current) continue;
    const requests = current.filter(
      (request) =>
        request.target.hostId === hostId &&
        request.target.sessionId === session.id &&
        request.event.sessionId === session.id &&
        request.event.providerInstanceId === request.target.providerInstanceId,
    );
    for (const request of requests) {
      const id = JSON.stringify([
        hostId,
        session.id,
        request.target.providerInstanceId,
        request.event.type,
        request.event.requestId,
        request.target.token,
      ]);
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({
        id,
        hostId,
        workId: `session:${session.id}`,
        title: session.title,
        kind: request.event.type === "approval_request" ? "provider_approval" : "provider_input",
        providerRequest: request,
      });
    }
    const saved = savedProvider.filter((attention) => attention.session_id === session.id);
    staleProviderCount += saved.filter(
      (attention) =>
        !requests.some(({ event }) =>
          event.type === "approval_request"
            ? attention.id === `approval:${event.approvalId}`
            : attention.type === "question" &&
              attention.title === event.prompt &&
              attention.created_at === event.timestamp,
        ),
    ).length;
  }
  for (const { item, workflowTitle } of read("workflows", () => listWorkflowDecisions?.() ?? []) ??
    []) {
    if (item.requiredInput.kind !== "decision_response" || !item.decisionId) continue;
    items.push({
      id: item.id,
      hostId,
      workId: `workflow-run:${item.runId}`,
      title: workflowTitle,
      kind: "workflow_decision",
      workflow: {
        workflowId: item.workflowId,
        workflowTitle,
        runId: item.runId,
        decisionId: item.decisionId,
        stepId: item.stepId,
        question: item.title,
        inputSchema: item.requiredInput.inputSchema,
        outcomes: item.requiredInput.outcomes,
      },
    });
  }
  return {
    hostId,
    observedAt: now(),
    status: issues.length ? "incomplete" : "complete",
    count: issues.length ? null : items.length,
    items,
    staleProviderCount,
    issues,
  };
}
