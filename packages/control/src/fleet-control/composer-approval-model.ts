import type { ApprovalChoice, RuntimeUserInputQuestion } from "@agent-canvas/shared";

export type PendingApproval = {
  requestId: string;
  tool: string;
  detail?: unknown;
  approvalId?: string;
  bindingId?: string;
  choices?: ApprovalChoice[];
};
export type PendingUserInput = {
  responseMode?: "rpc" | "message";
  requestId: string;
  prompt: string;
  questions?: RuntimeUserInputQuestion[];
};

export type ComposerApprovalView = {
  approvalId?: string;
  bindingId?: string;
  choices?: ApprovalChoice[];
  requestId: string;
  tool: string;
  // Human-readable one-liner derived from the approval detail (may be empty).
  summary: string;
  // Complete provider detail, formatted for a bounded scrollable code block.
  detail: string;
  // Position within the queue, 1-based, and the queue length.
  index: number;
  count: number;
};

export type ComposerUserInputView = {
  responseMode?: "rpc" | "message";
  questions?: RuntimeUserInputQuestion[];
  requestId: string;
  prompt: string;
  index: number;
  count: number;
};

export type ComposerApprovalModel = {
  // True when there is anything to answer — the panel renders only then.
  visible: boolean;
  // The active (first) pending approval, or null.
  approval: ComposerApprovalView | null;
  // The active (first) pending user input, or null.
  userInput: ComposerUserInputView | null;
};

// Render an approval's `detail` (unknown, provider-shaped) as a compact summary
// line. Prefers a `summary`/`command`/`path` field when the detail is an object;
// falls back to a trimmed JSON stringification; empty for null/undefined.
export function describeApprovalDetail(detail: unknown): string {
  if (detail === undefined || detail === null) return "";
  if (typeof detail === "string") return detail;
  if (typeof detail === "object") {
    const record = detail as Record<string, unknown>;
    for (const key of ["summary", "description", "command", "path", "title"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  try {
    return JSON.stringify(detail);
  } catch {
    return String(detail);
  }
}

export function formatApprovalDetail(detail: unknown): string {
  if (detail === undefined || detail === null) return "";
  if (typeof detail === "string") return detail.trim();
  try {
    return JSON.stringify(detail, null, 2);
  } catch {
    return String(detail);
  }
}

export function buildComposerApprovalModel(input: {
  pendingApprovals: PendingApproval[];
  pendingUserInputs: PendingUserInput[];
}): ComposerApprovalModel {
  const { pendingApprovals, pendingUserInputs } = input;
  const activeApproval = pendingApprovals[0];
  const activeUserInput = pendingUserInputs[0];

  const approval: ComposerApprovalView | null = activeApproval
    ? {
        requestId: activeApproval.requestId,
        approvalId: activeApproval.approvalId,
        bindingId: activeApproval.bindingId,
        tool: activeApproval.tool,
        ...(activeApproval.choices?.length ? { choices: activeApproval.choices } : {}),
        summary: describeApprovalDetail(activeApproval.detail),
        detail: formatApprovalDetail(activeApproval.detail),
        index: 1,
        count: pendingApprovals.length,
      }
    : null;

  const userInput: ComposerUserInputView | null = activeUserInput
    ? {
        requestId: activeUserInput.requestId,
        prompt: activeUserInput.prompt,
        responseMode: activeUserInput.responseMode,
        ...(activeUserInput.questions ? { questions: activeUserInput.questions } : {}),
        index: 1,
        count: pendingUserInputs.length,
      }
    : null;

  return {
    visible: approval !== null || userInput !== null,
    approval,
    userInput,
  };
}
