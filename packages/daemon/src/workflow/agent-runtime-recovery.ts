import { createHash } from "node:crypto";
import { canonicalWorkflowJson, validateWorkflowJsonValue } from "@agent-canvas/shared";
import type { WorkflowExecutionRecoveryCoordinator } from "./execution-actions";
import type { WorkflowAgentExecutionRecord, WorkflowAgentResult } from "./agent-runtime-contract";
import { WORKFLOW_AGENT_RUNTIME_RECONCILER } from "./agent-runtime-recovery-contract";

export { WORKFLOW_AGENT_RUNTIME_RECONCILER } from "./agent-runtime-recovery-contract";

export type WorkflowAgentRuntimeRecoveryReadPort = {
  findByEffect(effectId: string): WorkflowAgentExecutionRecord | undefined;
};

function digest(value: unknown) {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

function exactIdentity(
  execution: WorkflowAgentExecutionRecord,
  input: Parameters<NonNullable<WorkflowExecutionRecoveryCoordinator["reconcile"]>>[0],
) {
  return (
    execution.effectId === input.effectId &&
    execution.runId === input.runId &&
    execution.stepId === input.stepId &&
    execution.attempt === input.attempt &&
    execution.attemptFence === input.attemptFence &&
    execution.request.effect.id === input.effectId &&
    execution.request.effect.runId === input.runId &&
    execution.request.effect.stepId === input.stepId &&
    execution.request.stepId === input.stepId &&
    execution.request.attempt === input.attempt
  );
}

function validStructuredResult(
  execution: WorkflowAgentExecutionRecord,
): WorkflowAgentResult | undefined {
  const result = execution.result;
  if (
    !result ||
    result.version !== 1 ||
    (result.status !== "succeeded" && result.status !== "failed") ||
    execution.request.resultContract.acceptance !== "accept_valid_report" ||
    !execution.sessionId ||
    !execution.boundaryEvent ||
    !execution.resultDigest ||
    digest(result) !== execution.resultDigest ||
    !["reported", "succeeded", "failed", "unknown_completion"].includes(execution.state)
  ) {
    return undefined;
  }
  const outputSchema = execution.request.resultContract.outputSchema;
  if (outputSchema && validateWorkflowJsonValue(outputSchema, result.outputs).length) {
    return undefined;
  }
  return result;
}

export function createWorkflowAgentRuntimeRecoveryCoordinator({
  executions,
  now = () => new Date().toISOString(),
}: {
  executions: WorkflowAgentRuntimeRecoveryReadPort;
  now?: () => string;
}): Pick<WorkflowExecutionRecoveryCoordinator, "reconcile"> {
  return {
    reconcile: async (input) => {
      const execution = executions.findByEffect(input.effectId);
      const exact = execution ? exactIdentity(execution, input) : false;
      const result = execution && exact ? validStructuredResult(execution) : undefined;
      const observation = {
        version: 1,
        requested: {
          runId: input.runId,
          stepId: input.stepId,
          attempt: input.attempt,
          attemptFence: input.attemptFence,
          effectId: input.effectId,
        },
        execution: execution
          ? {
              id: execution.id,
              effectId: execution.effectId,
              runId: execution.runId,
              stepId: execution.stepId,
              attempt: execution.attempt,
              attemptFence: execution.attemptFence,
              state: execution.state,
              launchId: execution.launchId,
              sessionId: execution.sessionId,
              boundaryEvent: execution.boundaryEvent,
              result: execution.result,
              resultDigest: execution.resultDigest,
              completedAt: execution.completedAt,
              updatedAt: execution.updatedAt,
            }
          : null,
        exact,
      };
      const receipt = {
        kind: "reconciliation" as const,
        source: "workflow-agent-runtime",
        reference: execution?.id ?? input.effectId,
        digest: digest(observation),
        observedAt: execution?.updatedAt ?? now(),
      };
      if (!result) {
        return {
          reconciler: WORKFLOW_AGENT_RUNTIME_RECONCILER,
          receipt,
          resolution: { outcome: "still_unknown" as const },
        };
      }
      if (result.status === "succeeded") {
        return {
          reconciler: WORKFLOW_AGENT_RUNTIME_RECONCILER,
          receipt,
          resolution: {
            outcome: "confirmed_succeeded" as const,
            result,
            resultDigest: execution!.resultDigest!,
          },
        };
      }
      return {
        reconciler: WORKFLOW_AGENT_RUNTIME_RECONCILER,
        receipt,
        resolution: {
          outcome: "confirmed_failed" as const,
          failure: {
            class:
              execution?.failureClass === "invalid_result" ? "invalid_result" : "known_terminal",
            code: "agent_runtime_reported_failure",
            message: result.error ?? result.summary,
            evidence: [{ kind: "workflow_agent_execution", id: execution!.id }],
          },
        },
      };
    },
  };
}
