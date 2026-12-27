import { workflowPrimitiveHandlerResultSchema } from "./workflow-primitives";
import { validateWorkflowJsonValue } from "./workflow-json-schema";
import type { WorkflowEventLoopStep } from "./workflow-primitives-document";
import type { WorkflowStateDeclaration } from "./workflow-primitives";

/** Used by live handlers and isolated checks, before any writes or artifact publication. */
export function validateWorkflowHandlerResult(
  outputs: Record<string, unknown> | undefined,
  step: Pick<WorkflowEventLoopStep, "completion" | "outputPorts">,
  state?: readonly WorkflowStateDeclaration[],
) {
  const result = workflowPrimitiveHandlerResultSchema.parse(outputs?.workflowResult);
  if (state) {
    for (const address of [
      ...result.writes.map((write) => write.address),
      ...(result.approval?.states ?? []).map((item) => item.address),
    ]) {
      if (
        !state.some((item) => item.namespace === address.namespace && item.scope === address.scope)
      )
        throw new Error(
          `Declare the handler's ${address.scope} state requirement ${address.namespace} before using it.`,
        );
    }
    for (const write of result.writes) {
      const declaration = state.find(
        (item) => item.namespace === write.address.namespace && item.scope === write.address.scope,
      )!;
      const issues = validateWorkflowJsonValue(
        declaration.schema,
        write.value,
        `state.${write.address.namespace}`,
      );
      if (issues.length)
        throw new Error(issues.map((issue) => `${issue.path}: ${issue.message}`).join(" "));
    }
  }
  const complete =
    step.completion.kind === "handler_output" &&
    outputs?.[step.completion.outputId] === step.completion.value;
  if (result.continueWith !== undefined && step.completion.kind === "approval")
    throw new Error(
      "Approval-mode handlers must omit continueWith. Put execution inputs in approval.inputs; downstream steps consume the frozen approval receipt.",
    );
  if (result.continueWith !== undefined && !complete)
    throw new Error("The pinned handler completion predicate has not matched.");
  if (result.approval && step.completion.kind !== "approval")
    throw new Error("Only approval-mode handlers may publish an approval.");
  const values = result.approval?.inputs ?? (complete ? (result.continueWith ?? {}) : undefined);
  if (values !== undefined) {
    const schema = {
      type: "object",
      properties: Object.fromEntries(step.outputPorts.map((port) => [port.id, port.schema])),
      required: step.outputPorts.filter((port) => port.required).map((port) => port.id),
      additionalProperties: false,
    };
    const issues = validateWorkflowJsonValue(
      schema,
      values,
      result.approval ? "approval.inputs" : "continueWith",
    );
    if (issues.length)
      throw new Error(issues.map((issue) => `${issue.path}: ${issue.message}`).join(" "));
  }
  return { result, complete };
}
