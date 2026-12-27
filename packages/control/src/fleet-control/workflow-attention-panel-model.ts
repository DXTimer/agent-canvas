import type {
  WorkflowAttentionAction,
  WorkflowAttentionItem,
  WorkflowAttentionReason,
  WorkflowAttentionSeverity,
} from "@agent-canvas/shared";

const REASON_LABELS: Record<WorkflowAttentionReason, string> = {
  human_decision: "Human decision",
  executor_human_boundary: "Executor needs input",
  invalid_result: "Invalid result",
  missing_dependency: "Missing dependency",
  missing_credential: "Missing credential",
  known_failure: "Known failure",
  unknown_effect: "Unknown completion",
};

export function workflowAttentionReasonLabel(reason: WorkflowAttentionReason) {
  return REASON_LABELS[reason];
}

export function workflowAttentionSeverityPresentation(severity: WorkflowAttentionSeverity) {
  if (severity === "critical") return { label: "Critical", variant: "error" as const };
  if (severity === "high") return { label: "High", variant: "warning" as const };
  return { label: "Attention", variant: "accent" as const };
}

export function workflowAttentionAction<K extends WorkflowAttentionAction["kind"]>(
  item: WorkflowAttentionItem,
  kind: K,
) {
  return item.allowedActions.find(
    (action): action is Extract<WorkflowAttentionAction, { kind: K }> => action.kind === kind,
  );
}

export type WorkflowDecisionResponseParseResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

export function parseWorkflowDecisionResponse(value: string): WorkflowDecisionResponseParseResult {
  if (!value.trim()) return { ok: false, error: "Enter a JSON object." };
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "The decision response must be a JSON object." };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, error: "Enter valid JSON for this decision." };
  }
}
