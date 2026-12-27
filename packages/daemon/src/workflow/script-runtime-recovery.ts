import type { WorkflowExecutionRecoveryCoordinator } from "./execution-actions";
import type { WorkflowScriptRuntime, WorkflowScriptResult } from "./script-runtime";
import { primitiveDigest } from "./primitives-store";
import { WORKFLOW_SCRIPT_RUNTIME_RECONCILER } from "./script-runtime-recovery-contract";

export function createWorkflowScriptRuntimeRecovery(
  scripts: WorkflowScriptRuntime,
): NonNullable<WorkflowExecutionRecoveryCoordinator["reconcile"]> {
  return async (input) => {
    const row = scripts.inspect(input.effectId) as Record<string, unknown> | undefined;
    const exact =
      row?.run_id === input.runId &&
      row?.step_id === input.stepId &&
      row?.attempt_fence === input.attemptFence;
    const receipt = {
      kind: "reconciliation" as const,
      source: "workflow-script-runtime",
      reference: input.effectId,
      digest: primitiveDigest({ input, row: row ?? null }).slice(7),
      observedAt: String(row?.completed_at ?? new Date().toISOString()),
    };
    const recorded =
      exact && row?.state === "succeeded" && row.result_json
        ? (JSON.parse(String(row.result_json)) as WorkflowScriptResult)
        : undefined;
    if (recorded?.status === "succeeded" && recorded.exitCode === 0 && recorded.outputs) {
      const result = {
        status: "succeeded" as const,
        summary: "Script completed.",
        outputs: recorded.outputs,
      };
      return {
        reconciler: WORKFLOW_SCRIPT_RUNTIME_RECONCILER,
        receipt,
        resolution: {
          outcome: "confirmed_succeeded" as const,
          result,
          resultDigest: primitiveDigest(result).slice(7),
        },
      };
    }
    // An exit code, timeout, or cancellation cannot prove what an external system committed.
    return {
      reconciler: WORKFLOW_SCRIPT_RUNTIME_RECONCILER,
      receipt,
      resolution: { outcome: "still_unknown" as const },
    };
  };
}
