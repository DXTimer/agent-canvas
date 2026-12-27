import {
  validateWorkflowDraft,
  workflowDraftMutationSchema,
  type WorkflowAuthoringStep,
  type WorkflowDocumentSchemaVersion,
  type WorkflowDraft,
} from "@agent-canvas/shared";

export type WorkflowControlStep = Extract<
  WorkflowAuthoringStep,
  { kind: "invoke" | "repeat" | "external_wait" }
>;

export function isWorkflowControlStep(step: WorkflowAuthoringStep): step is WorkflowControlStep {
  return step.kind === "invoke" || step.kind === "repeat" || step.kind === "external_wait";
}

export function workflowControlStepKindLabel(step: WorkflowControlStep) {
  switch (step.kind) {
    case "invoke":
      return "Invoke workflow";
    case "repeat":
      return "Repeat workflow";
    case "external_wait":
      return "External wait";
  }
}

/** A compact graph label that preserves the durable control contract identity. */
export function workflowControlStepSummary(step: WorkflowControlStep) {
  switch (step.kind) {
    case "invoke":
      return `${step.target.workflowId} · v${step.target.version}`;
    case "repeat":
      return `${step.target.workflowId} · up to ${step.maxIterations} iterations`;
    case "external_wait":
      return `${step.eventContract.capabilityId} · ${step.integrationId}`;
  }
}

/**
 * Control documents can be edited under schema v3, but the current standalone
 * runtime does not advertise an execution path for these contract nodes.
 */
export function workflowControlStepRuntimeStatus(
  documentSchemaVersion: WorkflowDocumentSchemaVersion,
) {
  if (documentSchemaVersion !== 3) {
    return "Enable workflow controls for this draft before adding or changing invoke, repeat, or wait steps.";
  }
  return "This step can be reviewed and changed, but this server cannot run workflow controls yet. It cannot be activated until that support is available.";
}

export type WorkflowControlFieldErrors = Readonly<Record<string, string | undefined>>;

/**
 * Validates the exact whole-draft candidate that a replacement would produce.
 * `controlRuntimeSupported` is true only for structural validation here: the
 * availability banner remains the public source of the server execution denial.
 */
export function workflowControlStepCandidateIssues(
  draft: Pick<WorkflowDraft, "executable" | "layout">,
  step: WorkflowControlStep,
) {
  const replacement = workflowDraftMutationSchema.safeParse({
    type: "replace_step",
    stepId: step.id,
    step,
  });
  if (!replacement.success) {
    return replacement.error.issues.map((issue) => issue.message);
  }
  if (!draft.executable.steps.some((candidate) => candidate.id === step.id)) {
    return [
      "The selected step is no longer part of this draft. Reload the draft before applying changes.",
    ];
  }
  const executable = {
    ...draft.executable,
    steps: draft.executable.steps.map((candidate) => (candidate.id === step.id ? step : candidate)),
  };
  return validateWorkflowDraft(
    { executable, layout: draft.layout },
    { controlRuntimeSupported: true },
  )
    .filter((issue) => issue.severity === "error")
    .map((issue) => issue.message);
}

export function workflowControlStepCanApply(input: {
  isCurrent?: boolean;
  isDirty: boolean;
  fieldErrors: WorkflowControlFieldErrors;
  candidateIssues: readonly string[];
}) {
  return (
    input.isCurrent !== false &&
    input.isDirty &&
    Object.values(input.fieldErrors).every((issue) => !issue) &&
    input.candidateIssues.length === 0
  );
}
