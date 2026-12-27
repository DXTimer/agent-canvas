import {
  canonicalWorkflowJson,
  DEFAULT_WORKFLOW_CONTROL_LIMITS,
  validateWorkflowJsonValue,
  workflowDraftMutationSchema,
} from "@agent-canvas/shared";
import type {
  WorkflowAuthoringStep,
  WorkflowBindingSource,
  WorkflowDataBinding,
  WorkflowDocumentSchemaVersion,
  WorkflowDraftMutation,
  WorkflowExecutableDocument,
  WorkflowExternalEventCatalogApplicability,
  WorkflowExternalEventCatalogContract,
  WorkflowExternalEventCatalogOption,
  WorkflowExternalEventCatalogResponse,
  WorkflowRecord,
  WorkflowScalar,
  WorkflowVersion,
} from "@agent-canvas/shared";
import type { WorkflowControlStep } from "./workflow-control-step-presentation";

export type WorkflowControlAuthoringKind = "invoke" | "repeat" | "external_wait";

export const workflowControlsUpgradeMutation = {
  type: "upgrade_document_schema",
  targetVersion: 3,
} as const;

export function workflowControlTargetRequestKey(
  workflowId: string,
  workflows: readonly WorkflowRecord[],
) {
  return JSON.stringify([
    workflowId,
    workflows.map((workflow) => [workflow.id, workflow.activeVersion ?? null, workflow.updatedAt]),
  ]);
}

/** The catalog is daemon-scoped: never derive a host or context query from the UI. */
export function workflowExternalEventCatalogRequestKey(
  workflowId: string,
  documentSchemaVersion: WorkflowDocumentSchemaVersion,
) {
  return JSON.stringify([workflowId, documentSchemaVersion]);
}

/** Prevent a late child-version response for an old parent/candidate set from becoming actionable. */
export function createWorkflowControlTargetReadFence() {
  let key = "";
  let sequence = 0;
  return {
    begin(nextKey: string) {
      key = nextKey;
      sequence += 1;
      return { key, sequence };
    },
    isCurrent(token: { key: string; sequence: number }) {
      return token.key === key && token.sequence === sequence;
    },
  };
}

/** Render-time gate: a universe loaded for another parent must stay invisible. */
export function currentWorkflowControlTargetUniverse<T extends { key: string }>(
  targetRequestKey: string,
  loadedUniverse: T | undefined,
) {
  return loadedUniverse?.key === targetRequestKey ? loadedUniverse : undefined;
}

/** Prevent an old step's globally valid picker value from crossing an identity change. */
export function currentWorkflowControlSelectionValue(
  currentKey: string,
  selectionKey: string,
  value: string,
) {
  return currentKey === selectionKey ? value : "";
}

export function currentWorkflowControlSelectionMap<T>(
  currentKey: string,
  selectionKey: string,
  values: Readonly<Record<string, T>>,
) {
  return currentKey === selectionKey ? values : {};
}

export function workflowControlAuthoringStatus(
  documentSchemaVersion: WorkflowDocumentSchemaVersion,
) {
  return documentSchemaVersion === 3
    ? "Choose an immutable workflow version to add an invoke or repeat step."
    : "Enable workflow controls before adding invoke or repeat steps.";
}

function childPortProjection(target: WorkflowVersion) {
  return {
    inputPorts: target.executable.inputs.map((port) => ({ ...port })),
    outputPorts: target.executable.outputs.map((port) => ({ ...port })),
    inputBindings: target.executable.inputs.map((port) => ({
      stepInputId: port.id,
      workflowInputId: port.id,
    })),
    outputBindings: target.executable.outputs.map((port) => ({
      workflowOutputId: port.id,
      stepOutputId: port.id,
    })),
  };
}

function versionReference(target: WorkflowVersion) {
  return {
    workflowId: target.workflowId,
    version: target.version,
    digest: target.digest,
  };
}

function isFiniteScalar(value: unknown): value is WorkflowScalar {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/** Required scalar child outputs are the only legal repeat stop predicates. */
export function repeatStopOutputs(target: WorkflowVersion) {
  return target.executable.outputs.filter(
    (port) =>
      port.required === true &&
      ["string", "number", "integer", "boolean", "null"].includes(String(port.schema.type)),
  );
}

export function createInvokeControlStep(input: {
  id: string;
  target: WorkflowVersion;
  title?: string;
}): Extract<WorkflowAuthoringStep, { kind: "invoke" }> {
  const ports = childPortProjection(input.target);
  return {
    id: input.id,
    kind: "invoke",
    title: input.title?.trim() || `Invoke ${input.target.executable.title}`,
    dependsOn: [],
    dependencyJoin: "all",
    inputPorts: ports.inputPorts,
    outputPorts: ports.outputPorts,
    target: versionReference(input.target),
    execution: { kind: "inherit_root" },
    inputBindings: ports.inputBindings,
    outputBindings: ports.outputBindings,
  };
}

function workflowBindingSourceSchema(
  executable: WorkflowExecutableDocument,
  source: WorkflowBindingSource,
) {
  if (source.kind === "workflow_input") {
    return executable.inputs.find((port) => port.id === source.inputId)?.schema;
  }
  return executable.steps
    .find((step) => step.id === source.stepId)
    ?.outputPorts.find((port) => port.id === source.outputId)?.schema;
}

export function workflowBindingCompatibleInputs(
  executable: WorkflowExecutableDocument,
  source: WorkflowBindingSource,
  targetStepId: string,
) {
  const sourceSchema = workflowBindingSourceSchema(executable, source);
  const targetStep = executable.steps.find((step) => step.id === targetStepId);
  if (!sourceSchema || !targetStep) return [];
  const canonicalSourceSchema = canonicalWorkflowJson(sourceSchema);
  return targetStep.inputPorts.filter(
    (port) => canonicalWorkflowJson(port.schema) === canonicalSourceSchema,
  );
}

export function createWorkflowTypedDataBinding(input: {
  executable: WorkflowExecutableDocument;
  id: string;
  source: WorkflowBindingSource;
  targetStepId: string;
  targetInputId: string;
}): WorkflowDataBinding {
  if (!workflowBindingSourceSchema(input.executable, input.source)) {
    throw new Error("Choose an available typed data source.");
  }
  if (
    !workflowBindingCompatibleInputs(input.executable, input.source, input.targetStepId).some(
      (port) => port.id === input.targetInputId,
    )
  ) {
    throw new Error("Choose a target input with the exact same data schema.");
  }
  return {
    id: input.id,
    source: input.source,
    target: {
      kind: "step_input",
      stepId: input.targetStepId,
      inputId: input.targetInputId,
    },
  };
}

export type WorkflowControlInputSource = {
  stepInputId: string;
  workflowInputId: string;
};

export function workflowControlStepInputChoices(
  executable: WorkflowExecutableDocument,
  step: WorkflowControlStep,
) {
  return step.inputPorts
    .filter((port) => port.required === true)
    .map((port) => {
      const schema = canonicalWorkflowJson(port.schema);
      const options = executable.inputs.filter(
        (candidate) => canonicalWorkflowJson(candidate.schema) === schema,
      );
      return {
        stepInputId: port.id,
        options,
        defaultWorkflowInputId: options.find((candidate) => candidate.id === port.id)?.id ?? "",
      };
    });
}

export function workflowControlStepInputBindingIssue(
  executable: WorkflowExecutableDocument,
  step: WorkflowControlStep,
  inputSources?: readonly WorkflowControlInputSource[],
) {
  for (const choice of workflowControlStepInputChoices(executable, step)) {
    if (!choice.options.length) {
      if (executable.inputs.some((candidate) => candidate.id === choice.stepInputId)) {
        return `Required control input ${choice.stepInputId} must exactly match its parent workflow input schema.`;
      }
      return `Required control input ${choice.stepInputId} needs a schema-compatible parent workflow input.`;
    }
    const selected =
      inputSources?.find((source) => source.stepInputId === choice.stepInputId)?.workflowInputId ??
      choice.defaultWorkflowInputId;
    if (!selected) {
      return `Choose a parent workflow input for required control input ${choice.stepInputId}.`;
    }
    if (!choice.options.some((option) => option.id === selected)) {
      return `Required control input ${choice.stepInputId} must exactly match its parent workflow input schema.`;
    }
  }
  return "";
}

/**
 * Adds a control step only when every required step input has an explicit
 * parent workflow input with the exact same schema. Same-id sources are the
 * default, while the panel may pass an operator-selected compatible source.
 * Child-local `inputBindings` remain a separate step-to-child mapping.
 */
export function workflowControlStepAuthoringMutations(input: {
  executable: WorkflowExecutableDocument;
  step: WorkflowControlStep;
  bindingIds: readonly string[];
  inputSources?: readonly WorkflowControlInputSource[];
}): WorkflowDraftMutation[] {
  const requiredInputs = input.step.inputPorts.filter((port) => port.required === true);
  if (input.bindingIds.length !== requiredInputs.length) {
    throw new Error("A fresh binding id is required for every required control input.");
  }
  const bindingIds = new Set(input.bindingIds);
  if (bindingIds.size !== input.bindingIds.length) {
    throw new Error("Control input binding ids must be unique.");
  }
  if (
    input.bindingIds.some((id) =>
      input.executable.dataBindings.some((binding) => binding.id === id),
    )
  ) {
    throw new Error("Control input binding ids must not reuse an existing data binding.");
  }
  const choices = workflowControlStepInputChoices(input.executable, input.step);
  const resolvedInputSources = choices.map((choice) => ({
    stepInputId: choice.stepInputId,
    workflowInputId:
      input.inputSources?.find((source) => source.stepInputId === choice.stepInputId)
        ?.workflowInputId ?? choice.defaultWorkflowInputId,
  }));
  const bindingIssue = workflowControlStepInputBindingIssue(
    input.executable,
    input.step,
    resolvedInputSources,
  );
  if (bindingIssue) throw new Error(bindingIssue);

  const bindings = requiredInputs.map((port, index): WorkflowDraftMutation => {
    const source = resolvedInputSources.find((candidate) => candidate.stepInputId === port.id)!;
    return {
      type: "connect_binding",
      binding: createWorkflowTypedDataBinding({
        executable: {
          ...input.executable,
          steps: [...input.executable.steps, input.step],
        },
        id: input.bindingIds[index]!,
        source: { kind: "workflow_input", inputId: source.workflowInputId },
        targetStepId: input.step.id,
        targetInputId: port.id,
      }),
    };
  });

  return [{ type: "add_step", step: input.step }, ...bindings];
}

export function createRepeatControlStep(input: {
  id: string;
  target: WorkflowVersion;
  untilOutputId: string;
  untilValue: WorkflowScalar;
  maxIterations: number;
  timeoutMs: number;
  onExhausted: "fail" | "needs_attention";
  onTimeout: "fail" | "needs_attention";
  title?: string;
}): Extract<WorkflowAuthoringStep, { kind: "repeat" }> {
  const untilOutput = repeatStopOutputs(input.target).find(
    (port) => port.id === input.untilOutputId,
  );
  if (!untilOutput) {
    throw new Error(
      "Choose a result produced by the selected workflow before adding a repeat step.",
    );
  }
  if (!isFiniteScalar(input.untilValue)) {
    throw new Error("Stop value must be a finite JSON scalar.");
  }
  const valueIssues = validateWorkflowJsonValue(untilOutput.schema, input.untilValue);
  if (valueIssues.length) {
    throw new Error(`Stop value does not match ${untilOutput.id}: ${valueIssues[0]!.message}`);
  }
  if (!Number.isSafeInteger(input.maxIterations) || input.maxIterations < 1) {
    throw new Error("Maximum iterations must be a positive integer.");
  }
  if (input.maxIterations > DEFAULT_WORKFLOW_CONTROL_LIMITS.maxRepeatIterations) {
    throw new Error(
      `Maximum iterations cannot exceed ${DEFAULT_WORKFLOW_CONTROL_LIMITS.maxRepeatIterations}.`,
    );
  }
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1) {
    throw new Error("Timeout must be a positive integer.");
  }
  if (input.timeoutMs > DEFAULT_WORKFLOW_CONTROL_LIMITS.maxControlTimeoutMs) {
    throw new Error("Timeout exceeds the supported workflow control limit.");
  }
  const ports = childPortProjection(input.target);
  return {
    id: input.id,
    kind: "repeat",
    title: input.title?.trim() || `Repeat ${input.target.executable.title}`,
    dependsOn: [],
    dependencyJoin: "all",
    inputPorts: ports.inputPorts,
    outputPorts: ports.outputPorts,
    target: versionReference(input.target),
    execution: { kind: "inherit_root" },
    inputBindings: input.target.executable.inputs.map((port) => ({
      workflowInputId: port.id,
      initial: { kind: "step_input", inputId: port.id },
      subsequent: { kind: "step_input", inputId: port.id },
    })),
    outputBindings: ports.outputBindings,
    until: {
      kind: "child_output_equals",
      outputId: input.untilOutputId,
      value: input.untilValue,
    },
    maxIterations: input.maxIterations,
    timeoutMs: input.timeoutMs,
    onExhausted: input.onExhausted,
    onTimeout: input.onTimeout,
  };
}

export function isWorkflowControlStepKind(value: string): value is WorkflowControlAuthoringKind {
  return value === "invoke" || value === "repeat" || value === "external_wait";
}

export function externalEventCatalogOptionValue(option: WorkflowExternalEventCatalogOption) {
  return JSON.stringify([
    option.eventContract.capabilityId,
    option.eventContract.version,
    option.integration.integrationId,
    option.integration.bindingDigest,
  ]);
}

/** Saved identities are read-only history until an operator explicitly selects a replacement. */
export function savedExternalEventCatalogOption(
  response: WorkflowExternalEventCatalogResponse | undefined,
  step: Pick<
    Extract<WorkflowAuthoringStep, { kind: "external_wait" }>,
    "eventContract" | "integrationId"
  >,
) {
  return [...(response?.options ?? []), ...(response?.unavailableOptions ?? [])].find(
    (option) =>
      option.eventContract.capabilityId === step.eventContract.capabilityId &&
      option.eventContract.version === step.eventContract.version &&
      option.integration.integrationId === step.integrationId,
  );
}

export function savedExternalEventCatalogStatus(
  option: WorkflowExternalEventCatalogOption | undefined,
) {
  if (!option) return "not_advertised" as const;
  return option.availability.state === "unavailable" ? "unavailable" : "available";
}

export function externalEventCatalogCorrelationValue(
  correlation: WorkflowExternalEventCatalogOption["correlationOptions"][number],
) {
  return JSON.stringify(correlation);
}

export function externalEventCatalogApplicabilityValue(
  applicability: WorkflowExternalEventCatalogApplicability,
) {
  return JSON.stringify(applicability);
}

function sameJson(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function selectedCatalogContract(
  option: WorkflowExternalEventCatalogOption,
  contracts: readonly WorkflowExternalEventCatalogContract[],
) {
  return contracts.find(
    (contract) =>
      contract.eventContract.capabilityId === option.eventContract.capabilityId &&
      contract.eventContract.version === option.eventContract.version,
  );
}

/**
 * Builds an external wait exclusively from a daemon-advertised connection.
 * Ports are deterministic structural requirements; their data bindings remain
 * explicit editor mutations, never inferred from provider or context values.
 */
export function createExternalWaitControlStep(input: {
  id: string;
  option: WorkflowExternalEventCatalogOption;
  contracts: readonly WorkflowExternalEventCatalogContract[];
  correlation: WorkflowExternalEventCatalogOption["correlationOptions"][number];
  applicability: WorkflowExternalEventCatalogApplicability;
  timeoutMs: number;
  onTimeout: "fail" | "needs_attention";
  title?: string;
}): Extract<WorkflowAuthoringStep, { kind: "external_wait" }> {
  const { option, correlation, applicability } = input;
  if (option.availability.state !== "available") {
    throw new Error("Choose an available external event connection.");
  }
  if (!option.correlationOptions.some((candidate) => sameJson(candidate, correlation))) {
    throw new Error("Choose a correlation mode advertised by the selected connection.");
  }
  if (
    applicability.availability.state !== "available" ||
    !option.applicabilityOptions.some((candidate) => sameJson(candidate, applicability))
  ) {
    throw new Error(
      "Choose an available applicability mode advertised by the selected connection.",
    );
  }
  if (
    !Number.isSafeInteger(input.timeoutMs) ||
    input.timeoutMs < 1 ||
    input.timeoutMs > DEFAULT_WORKFLOW_CONTROL_LIMITS.maxControlTimeoutMs
  ) {
    throw new Error(
      `Wait timeout must be between 1 and ${DEFAULT_WORKFLOW_CONTROL_LIMITS.maxControlTimeoutMs}.`,
    );
  }
  const catalogContract = selectedCatalogContract(option, input.contracts);
  if (!catalogContract) {
    throw new Error("The selected event contract is no longer advertised by the daemon.");
  }
  const fields = new Map(catalogContract.eventContract.fields.map((field) => [field.id, field]));
  const inputPorts: { id: string; schema: Record<string, unknown>; required: true }[] = [];
  const addInput = (id: string, schema: Record<string, unknown>) => {
    if (!inputPorts.some((port) => port.id === id)) inputPorts.push({ id, schema, required: true });
  };
  let stepCorrelation: Extract<WorkflowAuthoringStep, { kind: "external_wait" }>["correlation"];
  if (correlation.kind === "fact") {
    addInput("factId", { type: "string" });
    stepCorrelation = { kind: "fact", factIdInputId: "factId" };
  } else {
    const subject = fields.get(correlation.eventFieldId);
    if (!subject)
      throw new Error("The advertised subject field is absent from the event contract.");
    addInput("subject", subject.schema);
    stepCorrelation = { kind: "subject", subjectInputId: "subject" };
  }
  const stepApplicability =
    applicability.kind === "immutable_context"
      ? { kind: "immutable_context" as const }
      : (() => {
          const eventContext = fields.get(applicability.eventContextFieldId);
          const eventRevision = fields.get(applicability.eventRevisionFieldId);
          if (!eventContext || !eventRevision) {
            throw new Error(
              "The advertised applicability fields are absent from the event contract.",
            );
          }
          addInput("contextId", { type: "string" });
          addInput("eventContextId", eventContext.schema);
          addInput("expectedRevision", eventRevision.schema);
          return {
            kind: "context_revision" as const,
            contextIdInputId: "contextId",
            eventContextInputId: "eventContextId",
            eventContextFieldId: applicability.eventContextFieldId,
            expectedRevisionInputId: "expectedRevision",
            eventRevisionFieldId: applicability.eventRevisionFieldId,
            revisionNamespace: applicability.revisionNamespace,
          };
        })();
  const step = {
    id: input.id,
    kind: "external_wait" as const,
    title: input.title?.trim() || `Wait for ${option.integration.label}`,
    dependsOn: [],
    dependencyJoin: "all" as const,
    inputPorts,
    outputPorts: catalogContract.eventContract.fields.map((field) => ({
      id: field.id,
      schema: field.schema,
      required: true,
    })),
    eventContract: {
      capabilityId: option.eventContract.capabilityId,
      version: option.eventContract.version,
    },
    integrationId: option.integration.integrationId,
    predicates: [],
    correlation: stepCorrelation,
    causality: { kind: "run_started" as const },
    applicability: stepApplicability,
    outputBindings: catalogContract.eventContract.fields.map((field) => ({
      fieldId: field.id,
      stepOutputId: field.id,
    })),
    timeoutMs: input.timeoutMs,
    onTimeout: input.onTimeout,
  } satisfies Extract<WorkflowAuthoringStep, { kind: "external_wait" }>;
  const mutation = workflowDraftMutationSchema.safeParse({ type: "add_step", step });
  if (!mutation.success) throw new Error(mutation.error.issues[0]?.message ?? "Invalid wait step.");
  return step;
}

export function isWorkflowControlStep(value: WorkflowAuthoringStep): value is WorkflowControlStep {
  return value.kind === "invoke" || value.kind === "repeat" || value.kind === "external_wait";
}
