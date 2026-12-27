import { canonicalWorkflowJson } from "./workflow-domain";
import { validateWorkflowJsonValue, type WorkflowJsonSchemaIssue } from "./workflow-json-schema";
import {
  workflowCanonicalDigest,
  workflowExecutableDigest,
  workflowTransitiveDependencies,
  validateWorkflowDraft,
  emptyWorkflowLayout,
  type WorkflowRuntimeStep,
  type WorkflowCapabilityReference,
  type WorkflowAuthoredExecutableDocument,
  type WorkflowExternalEventPredicate,
  type WorkflowPortDefinition,
  type WorkflowValidationIssue,
  type WorkflowVersion,
} from "./workflow-authoring";
import type {
  WorkflowExternalEventContract,
  WorkflowExternalEventIngressAuthority,
} from "./workflow-triggers";

export type WorkflowScalar = string | number | boolean | null;

/** Exact immutable workflow bytes selected by an invoke or repeat node. */
export type WorkflowVersionReference = {
  workflowId: string;
  version: number;
  digest: string;
};

export type WorkflowChildInputBinding = {
  stepInputId: string;
  workflowInputId: string;
};

export type WorkflowChildOutputBinding = {
  workflowOutputId: string;
  stepOutputId: string;
};

export type WorkflowInvokeStepDefinition = {
  kind: "invoke";
  target: WorkflowVersionReference;
  execution: { kind: "inherit_root" };
  inputBindings: readonly WorkflowChildInputBinding[];
  outputBindings: readonly WorkflowChildOutputBinding[];
};

export type WorkflowRepeatInputBinding = {
  workflowInputId: string;
  initial: { kind: "step_input"; inputId: string };
  subsequent:
    | { kind: "step_input"; inputId: string }
    | { kind: "previous_child_output"; outputId: string };
};

export type WorkflowRepeatStepDefinition = {
  kind: "repeat";
  target: WorkflowVersionReference;
  execution: { kind: "inherit_root" };
  inputBindings: readonly WorkflowRepeatInputBinding[];
  outputBindings: readonly WorkflowChildOutputBinding[];
  until: { kind: "child_output_equals"; outputId: string; value: WorkflowScalar };
  maxIterations: number;
  timeoutMs: number;
  onExhausted: "fail" | "needs_attention";
  onTimeout: "fail" | "needs_attention";
};

export type WorkflowExternalWaitCorrelation =
  | { kind: "fact"; factIdInputId: string }
  | { kind: "subject"; subjectInputId: string };

export type WorkflowExternalWaitCausality =
  | { kind: "run_started" }
  | { kind: "dependency_completed"; stepId: string };

/** Mutable contexts must use context_revision; run applicability is for immutable contexts. */
export type WorkflowExternalWaitApplicability =
  | { kind: "immutable_context" }
  | {
      kind: "context_revision";
      /** Local Agent Canvas context receiving the evidence applicability. */
      contextIdInputId: string;
      /** Provider-side context identity, such as a repository id. */
      eventContextInputId: string;
      eventContextFieldId: string;
      expectedRevisionInputId: string;
      eventRevisionFieldId: string;
      revisionNamespace: string;
    };

export type WorkflowExternalWaitStepDefinition = {
  kind: "external_wait";
  eventContract: WorkflowCapabilityReference;
  integrationId: string;
  predicates: readonly WorkflowExternalEventPredicate[];
  correlation: WorkflowExternalWaitCorrelation;
  causality: WorkflowExternalWaitCausality;
  applicability: WorkflowExternalWaitApplicability;
  outputBindings: readonly { fieldId: string; stepOutputId: string }[];
  timeoutMs: number;
  onTimeout: "fail" | "needs_attention";
};

/**
 * Daemons may lower or raise these admission ceilings through trusted local
 * configuration. The defaults allow useful composition while bounding state,
 * provider cost, and unattended retention on an unconfigured host.
 */
export type WorkflowControlLimits = {
  maxInvocationDepth: number;
  maxTotalChildRuns: number;
  maxRepeatIterations: number;
  maxControlTimeoutMs: number;
};

export const DEFAULT_WORKFLOW_CONTROL_LIMITS: Readonly<WorkflowControlLimits> = Object.freeze({
  maxInvocationDepth: 8,
  maxTotalChildRuns: 100,
  maxRepeatIterations: 25,
  maxControlTimeoutMs: 7 * 24 * 60 * 60 * 1_000,
});

export type WorkflowControlValidationCatalog = {
  versions: readonly WorkflowVersion[];
  eventContracts: readonly WorkflowExternalEventContract[];
  integrations: readonly WorkflowExternalEventIntegrationSnapshot[];
};

export type WorkflowExternalEventContextBindingSnapshot = {
  eventContract: WorkflowCapabilityReference;
  eventContextFieldId: string;
  eventRevisionFieldId: string;
  /** Exact provider-side identity emitted in the normalized event field. */
  eventContextId: string;
  /** Exact local context to which matching evidence may apply. */
  localContextId: string;
  revisionNamespace: string;
};

/** Trusted, credential-free event ingress identity captured at root admission. */
export type WorkflowExternalEventIntegrationSnapshot = {
  integrationId: string;
  definitionId: string;
  definitionVersion: number;
  bindingDigest: string;
  eventContracts: readonly WorkflowCapabilityReference[];
  contextBindings: readonly WorkflowExternalEventContextBindingSnapshot[];
};

export type WorkflowControlVersionSnapshot = {
  reference: WorkflowVersionReference;
  sourceDraftRevision: number;
  executableSnapshot: string;
  executable: WorkflowAuthoredExecutableDocument;
};

/** Exact transitive dependency closure persisted once at root-run admission. */
export type WorkflowControlClosureSnapshot = {
  version: 1;
  root: WorkflowVersionReference;
  versions: readonly WorkflowControlVersionSnapshot[];
  eventContracts: readonly WorkflowExternalEventContract[];
  integrations: readonly WorkflowExternalEventIntegrationSnapshot[];
  limits: WorkflowControlLimits;
  digest: string;
};

export type WorkflowExecutionInvocationStatus =
  | "reserved"
  | "starting"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "needs_attention";

export type WorkflowExecutionInvocation = {
  id: string;
  rootRunId: string;
  parentRunId: string;
  parentStepId: string;
  iteration: number;
  target: WorkflowVersionReference;
  childRunId: string;
  status: WorkflowExecutionInvocationStatus;
  inputDigest: string;
  outputDigest?: string;
  reservedAt: string;
  startedAt?: string;
  completedAt?: string;
};

export type WorkflowControlJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly WorkflowControlJsonValue[]
  | { readonly [key: string]: WorkflowControlJsonValue };

function isWorkflowControlJsonValue(
  value: unknown,
  ancestors: ReadonlySet<object> = new Set(),
): value is WorkflowControlJsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (ancestors.has(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false;
  const nestedAncestors = new Set(ancestors).add(value);
  const keys = Reflect.ownKeys(value);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Array.isArray(value)) {
    const actualKeys = keys.filter(
      (key): key is string => key !== "length" && typeof key === "string",
    );
    if (
      keys.some((key) => typeof key === "symbol") ||
      actualKeys.length !== value.length ||
      actualKeys.some((key, index) => key !== String(index))
    ) {
      return false;
    }
    return actualKeys.every((key) => {
      const descriptor = descriptors[key];
      return (
        descriptor?.enumerable === true &&
        "value" in descriptor &&
        isWorkflowControlJsonValue(descriptor.value, nestedAncestors)
      );
    });
  }
  if (keys.some((key) => typeof key === "symbol")) return false;
  return (keys as string[]).every((key) => {
    const descriptor = descriptors[key];
    return (
      descriptor?.enumerable === true &&
      "value" in descriptor &&
      isWorkflowControlJsonValue(descriptor.value, nestedAncestors)
    );
  });
}

export type WorkflowExecutionRepeatIterationReceipt = {
  iteration: number;
  invocationId: string;
  childRunId: string;
  childResultDigest: string;
  stop:
    | {
        kind: "evaluated";
        valueJson: string;
        valueDigest: string;
        matched: boolean;
      }
    | { kind: "not_evaluated"; reason: "child_failed" | "child_cancelled" };
  completedAt: string;
};

export type WorkflowExecutionRepeat = {
  runId: string;
  stepId: string;
  status:
    | "pending"
    | "running"
    | "succeeded"
    | "failed"
    | "exhausted"
    | "timed_out"
    | "cancelled"
    | "needs_attention";
  /** Increments atomically with the durable reservation for the next child. */
  startedIterations: number;
  /** Increments only after the corresponding child has a durable terminal result. */
  completedIterations: number;
  maxIterations: number;
  /** Ordered, immutable proof for each completed one-based iteration. */
  iterations: readonly WorkflowExecutionRepeatIterationReceipt[];
  deadlineAt: string;
};

export function workflowExecutionRepeatProjectionIssue(
  repeat: WorkflowExecutionRepeat,
): string | undefined {
  if (
    !Number.isSafeInteger(repeat.startedIterations) ||
    !Number.isSafeInteger(repeat.completedIterations) ||
    !Number.isSafeInteger(repeat.maxIterations) ||
    repeat.completedIterations < 0 ||
    repeat.startedIterations < repeat.completedIterations ||
    repeat.maxIterations < 1 ||
    repeat.startedIterations > repeat.maxIterations ||
    repeat.iterations.length !== repeat.completedIterations
  ) {
    return "Repeat counters and retained iteration receipts are inconsistent.";
  }
  const invocationIds = new Set<string>();
  const childRunIds = new Set<string>();
  for (const [index, receipt] of repeat.iterations.entries()) {
    if (
      receipt.iteration !== index + 1 ||
      !receipt.invocationId.trim() ||
      !receipt.childRunId.trim() ||
      !receipt.childResultDigest.trim() ||
      !Number.isFinite(Date.parse(receipt.completedAt)) ||
      invocationIds.has(receipt.invocationId) ||
      childRunIds.has(receipt.childRunId)
    ) {
      return "Repeat iteration receipts must be complete and ordered one-based records.";
    }
    invocationIds.add(receipt.invocationId);
    childRunIds.add(receipt.childRunId);
    if (receipt.stop.kind === "evaluated") {
      let value: unknown;
      try {
        value = JSON.parse(receipt.stop.valueJson);
      } catch {
        return "Repeat predicate values must be canonical JSON.";
      }
      if (
        !isWorkflowControlJsonValue(value) ||
        canonicalWorkflowJson(value) !== receipt.stop.valueJson ||
        workflowCanonicalDigest(value) !== receipt.stop.valueDigest
      ) {
        return "Repeat predicate value bytes and digest do not match.";
      }
    }
    if (
      index < repeat.iterations.length - 1 &&
      (receipt.stop.kind !== "evaluated" || receipt.stop.matched)
    ) {
      return "No repeat receipt may follow a terminal child result or matching predicate.";
    }
  }
  const last = repeat.iterations.at(-1);
  if (repeat.status === "pending" && repeat.startedIterations !== 0) {
    return "A pending repeat cannot have started iterations.";
  }
  if (
    repeat.status === "succeeded" &&
    (repeat.startedIterations !== repeat.completedIterations ||
      last?.stop.kind !== "evaluated" ||
      !last.stop.matched)
  ) {
    return "A succeeded repeat requires a final matching predicate receipt.";
  }
  if (
    repeat.status === "exhausted" &&
    (repeat.startedIterations !== repeat.maxIterations ||
      repeat.completedIterations !== repeat.maxIterations ||
      last?.stop.kind !== "evaluated" ||
      last.stop.matched)
  ) {
    return "An exhausted repeat requires a final non-matching predicate receipt at its limit.";
  }
  if (
    repeat.status === "failed" &&
    (repeat.startedIterations !== repeat.completedIterations || last?.stop.kind !== "not_evaluated")
  ) {
    return "A failed repeat requires a retained failed or cancelled child receipt.";
  }
  if (repeat.status === "running" && repeat.completedIterations === repeat.maxIterations) {
    return "A running repeat cannot remain active after completing its iteration limit.";
  }
  if (repeat.status !== "succeeded" && last?.stop.kind === "evaluated" && last.stop.matched) {
    return "A matching repeat predicate must terminalize the controller as succeeded.";
  }
  if (repeat.status !== "failed" && last?.stop.kind === "not_evaluated") {
    return "A known failed or cancelled child must terminalize the repeat as failed.";
  }
  return undefined;
}

type WorkflowExecutionExternalWaitBase = {
  id: string;
  runId: string;
  stepId: string;
  eventContract: WorkflowCapabilityReference;
  integrationId: string;
  ingressAuthority: WorkflowExternalEventIngressAuthority;
  correlation: {
    kind: "fact" | "subject";
    /** Canonical JSON preserves the correlation value's exact JSON type. */
    keyJson: string;
    keyDigest: string;
  };
  applicability:
    | { kind: "run" }
    | {
        kind: "context_revision";
        contextId: string;
        eventContextId: string;
        eventContextFieldId: string;
        revisionId: string;
        eventRevisionFieldId: string;
        revisionNamespace: string;
      };
  notBeforeAt: string;
  deadlineAt: string;
  openedAt: string;
};

type WorkflowExecutionExternalWaitUnmatchedFields = {
  matchedReceiptId?: never;
  matchedFactId?: never;
  matchedFactDigest?: never;
  matchedObservedAt?: never;
  matchedAcceptedAt?: never;
};

export type WorkflowExecutionExternalWait = WorkflowExecutionExternalWaitBase &
  (
    | (WorkflowExecutionExternalWaitUnmatchedFields & {
        status: "open";
        resolvedAt?: never;
      })
    | {
        status: "matched";
        matchedReceiptId: string;
        matchedFactId: string;
        matchedFactDigest: string;
        matchedObservedAt: string;
        matchedAcceptedAt: string;
        resolvedAt: string;
      }
    | (WorkflowExecutionExternalWaitUnmatchedFields & {
        status: "timed_out" | "cancelled" | "needs_attention";
        resolvedAt: string;
      })
  );

export function buildWorkflowExternalWaitCorrelation(
  kind: "fact" | "subject",
  value: WorkflowControlJsonValue,
): WorkflowExecutionExternalWait["correlation"] {
  if (!isWorkflowControlJsonValue(value)) {
    throw new TypeError("Workflow wait correlation must be a finite, acyclic JSON value.");
  }
  return {
    kind,
    keyJson: canonicalWorkflowJson(value),
    keyDigest: workflowCanonicalDigest(value),
  };
}

export function workflowExternalWaitCorrelationMatches(
  correlation: WorkflowExecutionExternalWait["correlation"],
  value: unknown,
): boolean {
  if (!isWorkflowControlJsonValue(value)) return false;
  return (
    correlation.keyJson === canonicalWorkflowJson(value) &&
    correlation.keyDigest === workflowCanonicalDigest(value)
  );
}

export type WorkflowExecutionRecoveryAttemptTarget = {
  kind: "attempt";
  attemptId: string;
  effectId: string;
  attemptFence: string;
};

export type WorkflowExecutionRecoveryLegacyTarget = {
  kind: "legacy_attempt";
  attemptId: string;
  effectId: string;
  resumeState: "inert";
};

export type WorkflowExecutionRecoveryControllerTarget = {
  kind: "controller";
  controllerKind: "invocation" | "repeat" | "external_wait";
  controllerId: string;
};

type WorkflowExecutionRecoveryBase = {
  id: string;
  rootRunId: string;
  runId: string;
  stepId: string;
  status: "open" | "resolved" | "cancelled";
  reason: string;
  openedAt: string;
  resolvedAt?: string;
};

export type WorkflowExecutionRecovery = WorkflowExecutionRecoveryBase &
  (
    | {
        kind: "child_unknown_completion";
        target:
          | WorkflowExecutionRecoveryAttemptTarget
          | (WorkflowExecutionRecoveryControllerTarget & {
              controllerKind: "invocation" | "repeat";
            });
        allowedActions: readonly ("cancel" | "fail" | "retry_after_reconciliation")[];
      }
    | {
        kind: "repeat_exhausted";
        target: WorkflowExecutionRecoveryControllerTarget & { controllerKind: "repeat" };
        allowedActions: readonly ("cancel" | "fail")[];
      }
    | {
        kind: "control_timeout";
        target: WorkflowExecutionRecoveryControllerTarget & {
          controllerKind: "repeat" | "external_wait";
        };
        allowedActions: readonly ("cancel" | "fail")[];
      }
    | {
        kind: "legacy_inert";
        target: WorkflowExecutionRecoveryLegacyTarget;
        status: "resolved";
        resolvedAt: string;
        allowedActions: readonly [];
      }
  );

export type WorkflowExecutionControlProjection = {
  closure: WorkflowControlClosureSnapshot;
  invocations: readonly WorkflowExecutionInvocation[];
  repeats: readonly WorkflowExecutionRepeat[];
  waits: readonly WorkflowExecutionExternalWait[];
  recoveries: readonly WorkflowExecutionRecovery[];
};

export function isWorkflowControlStep(
  step: WorkflowRuntimeStep,
): step is Extract<WorkflowRuntimeStep, { kind: "invoke" | "repeat" | "external_wait" }> {
  return step.kind === "invoke" || step.kind === "repeat" || step.kind === "external_wait";
}

type ValidationInput = {
  workflowId: string;
  executable: WorkflowAuthoredExecutableDocument;
  catalog: WorkflowControlValidationCatalog;
  limits?: WorkflowControlLimits;
};

type AddIssue = (code: string, message: string, path: string) => void;

function versionKey(reference: WorkflowVersionReference): string {
  return `${reference.workflowId}@${reference.version}:${reference.digest}`;
}

function capabilityKey(reference: WorkflowCapabilityReference): string {
  return `${reference.capabilityId}@${reference.version}`;
}

function integrationSnapshot(
  integration: WorkflowExternalEventIntegrationSnapshot,
): WorkflowExternalEventIntegrationSnapshot {
  return {
    integrationId: integration.integrationId,
    definitionId: integration.definitionId,
    definitionVersion: integration.definitionVersion,
    bindingDigest: integration.bindingDigest,
    eventContracts: integration.eventContracts.map((reference) => ({
      capabilityId: reference.capabilityId,
      version: reference.version,
    })),
    contextBindings: integration.contextBindings.map((binding) => ({
      eventContract: {
        capabilityId: binding.eventContract.capabilityId,
        version: binding.eventContract.version,
      },
      eventContextFieldId: binding.eventContextFieldId,
      eventRevisionFieldId: binding.eventRevisionFieldId,
      eventContextId: binding.eventContextId,
      localContextId: binding.localContextId,
      revisionNamespace: binding.revisionNamespace,
    })),
  };
}

/**
 * Matches only the mutable-context portion of an authenticated normalized event.
 * Predicate, correlation, and causality checks remain separate runtime gates.
 */
export function workflowExternalWaitContextMatches(input: {
  step: Extract<WorkflowRuntimeStep, { kind: "external_wait" }>;
  stepInputs: Readonly<Record<string, unknown>>;
  eventFields: Readonly<Record<string, unknown>>;
  integration: WorkflowExternalEventIntegrationSnapshot;
}): boolean {
  const applicability = input.step.applicability;
  if (applicability.kind === "immutable_context") return true;

  const localContextId = input.stepInputs[applicability.contextIdInputId];
  const eventContextId = input.stepInputs[applicability.eventContextInputId];
  const expectedRevision = input.stepInputs[applicability.expectedRevisionInputId];
  if (
    typeof localContextId !== "string" ||
    typeof eventContextId !== "string" ||
    typeof expectedRevision !== "string"
  ) {
    return false;
  }
  if (input.integration.integrationId !== input.step.integrationId) return false;
  if (
    !input.integration.eventContracts.some(
      (reference) => capabilityKey(reference) === capabilityKey(input.step.eventContract),
    )
  ) {
    return false;
  }
  if (input.eventFields[applicability.eventContextFieldId] !== eventContextId) return false;
  if (input.eventFields[applicability.eventRevisionFieldId] !== expectedRevision) return false;

  const contractKey = capabilityKey(input.step.eventContract);
  return input.integration.contextBindings.some(
    (binding) =>
      capabilityKey(binding.eventContract) === contractKey &&
      binding.eventContextFieldId === applicability.eventContextFieldId &&
      binding.eventRevisionFieldId === applicability.eventRevisionFieldId &&
      binding.eventContextId === eventContextId &&
      binding.localContextId === localContextId &&
      binding.revisionNamespace === applicability.revisionNamespace,
  );
}

function exactSchema(left: WorkflowPortDefinition, right: WorkflowPortDefinition): boolean {
  return canonicalWorkflowJson(left.schema) === canonicalWorkflowJson(right.schema);
}

function portById(ports: readonly WorkflowPortDefinition[], id: string) {
  return ports.find((port) => port.id === id);
}

function addValueIssues(
  issues: readonly WorkflowJsonSchemaIssue[],
  code: string,
  path: string,
  add: AddIssue,
) {
  for (const issue of issues) add(code, issue.message, `${path}.${issue.path}`);
}

function validateChildOutputBindings(
  step: Extract<WorkflowRuntimeStep, { kind: "invoke" | "repeat" }>,
  child: WorkflowAuthoredExecutableDocument,
  path: string,
  add: AddIssue,
) {
  const targets = new Set<string>();
  for (const [index, binding] of step.outputBindings.entries()) {
    const bindingPath = `${path}.outputBindings.${index}`;
    const childOutput = portById(child.outputs, binding.workflowOutputId);
    const stepOutput = portById(step.outputPorts, binding.stepOutputId);
    if (!childOutput)
      add("unknown_child_output", "Mapped child workflow output does not exist.", bindingPath);
    if (!stepOutput)
      add("unknown_step_output", "Mapped control-step output does not exist.", bindingPath);
    if (childOutput && stepOutput && !exactSchema(childOutput, stepOutput)) {
      add(
        "incompatible_child_output_schema",
        "Child workflow and control-step output schemas differ.",
        bindingPath,
      );
    }
    if (childOutput && stepOutput?.required && !childOutput.required) {
      add(
        "required_child_output_optional",
        "A required control-step output cannot map from an optional child workflow output.",
        bindingPath,
      );
    }
    if (targets.has(binding.stepOutputId)) {
      add(
        "duplicate_child_output_target",
        "A control-step output may be mapped only once.",
        bindingPath,
      );
    }
    targets.add(binding.stepOutputId);
  }
  for (const output of step.outputPorts.filter((port) => port.required)) {
    if (!targets.has(output.id)) {
      add(
        "required_child_output_unbound",
        `Required control-step output ${output.id} is not mapped.`,
        `${path}.outputBindings`,
      );
    }
  }
}

function validateInvoke(
  step: Extract<WorkflowRuntimeStep, { kind: "invoke" }>,
  child: WorkflowAuthoredExecutableDocument,
  path: string,
  add: AddIssue,
) {
  const targets = new Set<string>();
  for (const [index, binding] of step.inputBindings.entries()) {
    const bindingPath = `${path}.inputBindings.${index}`;
    const stepInput = portById(step.inputPorts, binding.stepInputId);
    const childInput = portById(child.inputs, binding.workflowInputId);
    if (!stepInput)
      add("unknown_step_input", "Mapped control-step input does not exist.", bindingPath);
    if (!childInput)
      add("unknown_child_input", "Mapped child workflow input does not exist.", bindingPath);
    if (stepInput && childInput && !exactSchema(stepInput, childInput)) {
      add(
        "incompatible_child_input_schema",
        "Control-step and child workflow input schemas differ.",
        bindingPath,
      );
    }
    if (targets.has(binding.workflowInputId)) {
      add(
        "duplicate_child_input_target",
        "A child workflow input may be mapped only once.",
        bindingPath,
      );
    }
    targets.add(binding.workflowInputId);
  }
  for (const input of child.inputs.filter((port) => port.required)) {
    const binding = step.inputBindings.find((candidate) => candidate.workflowInputId === input.id);
    const source = binding && portById(step.inputPorts, binding.stepInputId);
    if (!binding || !source?.required) {
      add(
        "required_child_input_unbound",
        `Required child workflow input ${input.id} requires a required control-step input.`,
        `${path}.inputBindings`,
      );
    }
  }
  validateChildOutputBindings(step, child, path, add);
}

function validateRepeat(
  step: Extract<WorkflowRuntimeStep, { kind: "repeat" }>,
  child: WorkflowAuthoredExecutableDocument,
  limits: WorkflowControlLimits,
  path: string,
  add: AddIssue,
) {
  if (
    !Number.isSafeInteger(step.maxIterations) ||
    step.maxIterations < 1 ||
    step.maxIterations > limits.maxRepeatIterations
  ) {
    add(
      "repeat_bound_invalid",
      `Repeat maxIterations must be between 1 and ${limits.maxRepeatIterations}.`,
      `${path}.maxIterations`,
    );
  }
  if (
    !Number.isSafeInteger(step.timeoutMs) ||
    step.timeoutMs < 1 ||
    step.timeoutMs > limits.maxControlTimeoutMs
  ) {
    add(
      "control_timeout_invalid",
      `Repeat timeoutMs must be between 1 and ${limits.maxControlTimeoutMs}.`,
      `${path}.timeoutMs`,
    );
  }
  const targets = new Set<string>();
  for (const [index, binding] of step.inputBindings.entries()) {
    const bindingPath = `${path}.inputBindings.${index}`;
    const childInput = portById(child.inputs, binding.workflowInputId);
    const initialInput = portById(step.inputPorts, binding.initial.inputId);
    const subsequentPort =
      binding.subsequent.kind === "step_input"
        ? portById(step.inputPorts, binding.subsequent.inputId)
        : portById(child.outputs, binding.subsequent.outputId);
    if (!childInput)
      add("unknown_child_input", "Mapped child workflow input does not exist.", bindingPath);
    if (!initialInput)
      add(
        "unknown_step_input",
        "Initial control-step input does not exist.",
        `${bindingPath}.initial`,
      );
    if (!subsequentPort)
      add(
        "unknown_repeat_source",
        "Subsequent repeat source does not exist.",
        `${bindingPath}.subsequent`,
      );
    if (childInput && initialInput && !exactSchema(initialInput, childInput)) {
      add(
        "incompatible_child_input_schema",
        "Initial control-step and child input schemas differ.",
        bindingPath,
      );
    }
    if (childInput && subsequentPort && !exactSchema(subsequentPort, childInput)) {
      add(
        "incompatible_repeat_input_schema",
        "Subsequent repeat source and child input schemas differ.",
        bindingPath,
      );
    }
    if (targets.has(binding.workflowInputId)) {
      add(
        "duplicate_child_input_target",
        "A child workflow input may be mapped only once.",
        bindingPath,
      );
    }
    targets.add(binding.workflowInputId);
  }
  for (const input of child.inputs.filter((port) => port.required)) {
    const binding = step.inputBindings.find((candidate) => candidate.workflowInputId === input.id);
    const initial = binding && portById(step.inputPorts, binding.initial.inputId);
    const subsequent =
      binding?.subsequent.kind === "step_input"
        ? portById(step.inputPorts, binding.subsequent.inputId)
        : binding?.subsequent.kind === "previous_child_output"
          ? portById(child.outputs, binding.subsequent.outputId)
          : undefined;
    if (!binding || !initial?.required || !subsequent?.required) {
      add(
        "required_child_input_unbound",
        `Required child workflow input ${input.id} needs required initial and subsequent sources.`,
        `${path}.inputBindings`,
      );
    }
  }
  const untilOutput = portById(child.outputs, step.until.outputId);
  if (!untilOutput) {
    add(
      "unknown_repeat_output",
      "Repeat predicate references an unknown child output.",
      `${path}.until.outputId`,
    );
  } else if (!untilOutput.required) {
    add(
      "repeat_predicate_output_optional",
      "Repeat predicates require a required child output.",
      `${path}.until.outputId`,
    );
  } else if (
    !["string", "number", "integer", "boolean", "null"].includes(String(untilOutput.schema.type))
  ) {
    add(
      "repeat_predicate_not_scalar",
      "Repeat predicates require an explicitly typed scalar child output.",
      `${path}.until.outputId`,
    );
  } else {
    addValueIssues(
      validateWorkflowJsonValue(untilOutput.schema, step.until.value, "value"),
      "repeat_predicate_value_invalid",
      `${path}.until`,
      add,
    );
  }
  validateChildOutputBindings(step, child, path, add);
}

function validateExternalWait(
  step: Extract<WorkflowRuntimeStep, { kind: "external_wait" }>,
  executable: WorkflowAuthoredExecutableDocument,
  eventContract: WorkflowExternalEventContract | undefined,
  integration: WorkflowExternalEventIntegrationSnapshot | undefined,
  limits: WorkflowControlLimits,
  path: string,
  add: AddIssue,
) {
  if (
    !Number.isSafeInteger(step.timeoutMs) ||
    step.timeoutMs < 1 ||
    step.timeoutMs > limits.maxControlTimeoutMs
  ) {
    add(
      "control_timeout_invalid",
      `External wait timeoutMs must be between 1 and ${limits.maxControlTimeoutMs}.`,
      `${path}.timeoutMs`,
    );
  }
  if (step.causality.kind === "dependency_completed") {
    const ancestors = workflowTransitiveDependencies(executable, step.id);
    if (!ancestors.has(step.causality.stepId)) {
      add(
        "wait_anchor_not_ancestor",
        "A dependency-completed wait anchor must be an effective ancestor of the wait step.",
        `${path}.causality.stepId`,
      );
    }
  }
  if (!eventContract) {
    add(
      "event_contract_unresolved",
      `External event contract ${capabilityKey(step.eventContract)} is unavailable.`,
      `${path}.eventContract`,
    );
    return;
  }
  if (!integration) {
    add(
      "wait_integration_unresolved",
      `Trusted integration ${step.integrationId} is unavailable.`,
      `${path}.integrationId`,
    );
  } else if (
    !integration.eventContracts.some(
      (reference) => capabilityKey(reference) === capabilityKey(step.eventContract),
    )
  ) {
    add(
      "wait_integration_contract_unauthorized",
      `Trusted integration ${step.integrationId} does not authorize ${capabilityKey(step.eventContract)}.`,
      `${path}.eventContract`,
    );
  }
  const fields = new Map(eventContract.fields.map((field) => [field.id, field]));
  for (const [index, predicate] of step.predicates.entries()) {
    const field = fields.get(predicate.fieldId);
    const predicatePath = `${path}.predicates.${index}`;
    if (!field) {
      add(
        "unknown_event_field",
        "External wait predicate references an unknown event field.",
        predicatePath,
      );
      continue;
    }
    const values = predicate.operator === "equals" ? [predicate.value] : predicate.values;
    values.forEach((value, valueIndex) =>
      addValueIssues(
        validateWorkflowJsonValue(field.schema, value, "value"),
        "event_predicate_value_invalid",
        `${predicatePath}.values.${valueIndex}`,
        add,
      ),
    );
  }
  if (step.correlation.kind === "fact") {
    const input = portById(step.inputPorts, step.correlation.factIdInputId);
    if (!input?.required || input.schema.type !== "string") {
      add(
        "wait_fact_correlation_invalid",
        "Fact correlation requires a required string control-step input.",
        `${path}.correlation.factIdInputId`,
      );
    }
  } else {
    const subjectField = eventContract.subjectKeyField && fields.get(eventContract.subjectKeyField);
    const input = portById(step.inputPorts, step.correlation.subjectInputId);
    if (!subjectField) {
      add(
        "wait_subject_contract_invalid",
        "Subject correlation requires the event contract to declare a subject key field.",
        `${path}.correlation`,
      );
    } else if (!input?.required || !exactSchema(input, subjectField)) {
      add(
        "wait_subject_correlation_invalid",
        "Subject correlation requires a required input that exactly matches the contract subject schema.",
        `${path}.correlation.subjectInputId`,
      );
    }
  }
  if (step.applicability.kind === "context_revision") {
    const applicability = step.applicability;
    const contextInput = portById(step.inputPorts, applicability.contextIdInputId);
    const eventContextInput = portById(step.inputPorts, applicability.eventContextInputId);
    const eventContextField = fields.get(applicability.eventContextFieldId);
    const revisionInput = portById(step.inputPorts, applicability.expectedRevisionInputId);
    const revisionField = fields.get(applicability.eventRevisionFieldId);
    if (!contextInput?.required || contextInput.schema.type !== "string") {
      add(
        "wait_context_input_invalid",
        "Revision applicability requires a required string context id input.",
        `${path}.applicability.contextIdInputId`,
      );
    }
    if (applicability.contextIdInputId === applicability.eventContextInputId) {
      add(
        "wait_context_identity_inputs_aliased",
        "Local context and provider context identities require distinct control-step inputs.",
        `${path}.applicability.eventContextInputId`,
      );
    }
    if (
      !eventContract.repositorySubject ||
      eventContract.repositorySubject.repositoryIdField !== applicability.eventContextFieldId ||
      !eventContextField
    ) {
      add(
        "wait_event_context_contract_invalid",
        "Revision applicability requires the contract's trusted repository subject field.",
        `${path}.applicability.eventContextFieldId`,
      );
    } else if (eventContextField.schema.type !== "string") {
      add(
        "wait_event_context_field_invalid",
        "Trusted event context identity fields must have string schema.",
        `${path}.applicability.eventContextFieldId`,
      );
    } else if (!eventContextInput?.required || !exactSchema(eventContextInput, eventContextField)) {
      add(
        "wait_event_context_schema_invalid",
        "Provider context identity requires a required input that exactly matches the trusted event context field schema.",
        `${path}.applicability.eventContextInputId`,
      );
    }
    if (
      integration &&
      !integration.contextBindings.some(
        (binding) =>
          capabilityKey(binding.eventContract) === capabilityKey(step.eventContract) &&
          binding.eventContextFieldId === applicability.eventContextFieldId &&
          binding.eventRevisionFieldId === applicability.eventRevisionFieldId &&
          binding.revisionNamespace === applicability.revisionNamespace,
      )
    ) {
      add(
        "wait_context_binding_unresolved",
        "Trusted integration has no exact provider/local context binding for this event field and revision namespace.",
        `${path}.applicability`,
      );
    }
    if (!revisionField) {
      add(
        "wait_revision_field_unknown",
        "Revision applicability references an unknown event field.",
        `${path}.applicability.eventRevisionFieldId`,
      );
    } else if (revisionField.schema.type !== "string") {
      add(
        "wait_revision_field_invalid",
        "Context revision applicability requires a string event revision field.",
        `${path}.applicability.eventRevisionFieldId`,
      );
    } else if (!revisionInput?.required || !exactSchema(revisionInput, revisionField)) {
      add(
        "wait_revision_schema_invalid",
        "Expected revision requires a required input that exactly matches the event revision field schema.",
        `${path}.applicability.expectedRevisionInputId`,
      );
    }
  }
  const targets = new Set<string>();
  for (const [index, binding] of step.outputBindings.entries()) {
    const bindingPath = `${path}.outputBindings.${index}`;
    const field = fields.get(binding.fieldId);
    const output = portById(step.outputPorts, binding.stepOutputId);
    if (!field)
      add(
        "unknown_event_field",
        "External wait output references an unknown event field.",
        bindingPath,
      );
    if (!output)
      add("unknown_step_output", "External wait output target does not exist.", bindingPath);
    if (field && output && !exactSchema(field, output)) {
      add(
        "incompatible_wait_output_schema",
        "Event field and wait output schemas differ.",
        bindingPath,
      );
    }
    if (targets.has(binding.stepOutputId)) {
      add("duplicate_wait_output_target", "A wait output may be mapped only once.", bindingPath);
    }
    targets.add(binding.stepOutputId);
  }
  for (const output of step.outputPorts.filter((port) => port.required)) {
    if (!targets.has(output.id)) {
      add(
        "required_wait_output_unbound",
        `Required wait output ${output.id} is not mapped.`,
        `${path}.outputBindings`,
      );
    }
  }
}

export function validateWorkflowControlReferences({
  workflowId,
  executable,
  catalog,
  limits = DEFAULT_WORKFLOW_CONTROL_LIMITS,
}: ValidationInput): WorkflowValidationIssue[] {
  const issues: WorkflowValidationIssue[] = [];
  const add: AddIssue = (code, message, path) =>
    issues.push({ code, message, path, severity: "error" });
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      add(
        "workflow_control_limit_invalid",
        `Workflow control limit ${name} must be a positive safe integer.`,
        `limits.${name}`,
      );
    }
  }
  const versions = new Map<string, WorkflowVersion>();
  for (const version of catalog.versions) {
    const key = `${version.workflowId}@${version.version}`;
    if (versions.has(key)) {
      add(
        "workflow_version_catalog_ambiguous",
        `Workflow version catalog contains duplicate ${key}.`,
        "catalog.versions",
      );
    }
    versions.set(key, version);
  }
  const contracts = new Map<string, WorkflowExternalEventContract>();
  for (const contract of catalog.eventContracts) {
    const key = capabilityKey(contract);
    if (contracts.has(key)) {
      add(
        "event_contract_catalog_ambiguous",
        `Event contract catalog contains duplicate ${key}.`,
        "catalog.eventContracts",
      );
    }
    contracts.set(key, contract);
  }
  const integrations = new Map<string, WorkflowExternalEventIntegrationSnapshot>();
  for (const integration of catalog.integrations) {
    if (integrations.has(integration.integrationId)) {
      add(
        "wait_integration_catalog_ambiguous",
        `Integration catalog contains duplicate ${integration.integrationId}.`,
        "catalog.integrations",
      );
    }
    if (
      !integration.integrationId.trim() ||
      !integration.definitionId.trim() ||
      !Number.isSafeInteger(integration.definitionVersion) ||
      integration.definitionVersion < 1 ||
      !integration.bindingDigest.trim()
    ) {
      add(
        "wait_integration_snapshot_invalid",
        "Integration snapshots require exact non-empty identity, version, and binding digest fields.",
        "catalog.integrations",
      );
    }
    const authorizedContracts = new Set<string>();
    for (const reference of integration.eventContracts) {
      const key = capabilityKey(reference);
      if (authorizedContracts.has(key)) {
        add(
          "wait_integration_snapshot_invalid",
          `Integration ${integration.integrationId} repeats event contract ${key}.`,
          "catalog.integrations",
        );
      }
      authorizedContracts.add(key);
    }
    for (const binding of integration.contextBindings) {
      if (
        !authorizedContracts.has(capabilityKey(binding.eventContract)) ||
        !binding.eventContextFieldId.trim() ||
        !binding.eventRevisionFieldId.trim() ||
        !binding.eventContextId.trim() ||
        !binding.localContextId.trim() ||
        !binding.revisionNamespace.trim()
      ) {
        add(
          "wait_integration_snapshot_invalid",
          `Integration ${integration.integrationId} has an invalid trusted context binding.`,
          "catalog.integrations",
        );
      }
    }
    integrations.set(integration.integrationId, integration);
  }
  const stack = new Set<string>();

  const visit = (
    document: WorkflowAuthoredExecutableDocument,
    documentKey: string,
    depth: number,
  ): number => {
    if (stack.has(documentKey)) {
      add(
        "workflow_invocation_cycle",
        `Workflow invocation cycle reaches ${documentKey}.`,
        "controlClosure",
      );
      return 0;
    }
    stack.add(documentKey);
    if (document.documentSchemaVersion === 4 || document.documentSchemaVersion === 5) {
      issues.push(
        ...validateWorkflowDraft(
          { executable: document, layout: emptyWorkflowLayout() },
          {
            controlRuntimeSupported: true,
            branchJoinRuntimeSupported: true,
          },
        )
          .filter(
            (issue) =>
              !issue.path.startsWith("layout") &&
              issue.code !== "workflow_schema_v5_runtime_unavailable",
          )
          .map((issue) => ({ ...issue, path: `${documentKey}.${issue.path}` })),
      );
    }
    let documentCost = 0;
    for (const [index, step] of document.steps.entries()) {
      const path = `${documentKey}.steps.${index}`;
      if (
        isWorkflowControlStep(step) &&
        document.documentSchemaVersion !== 3 &&
        document.documentSchemaVersion !== 4 &&
        document.documentSchemaVersion !== 5
      ) {
        add(
          "control_step_requires_schema_v3",
          `Control step ${step.kind} appears in a schema-v${document.documentSchemaVersion} workflow.`,
          `${path}.kind`,
        );
      }
      if (step.kind === "external_wait") {
        validateExternalWait(
          step,
          document,
          contracts.get(capabilityKey(step.eventContract)),
          integrations.get(step.integrationId),
          limits,
          path,
          add,
        );
        continue;
      }
      if (step.kind === "event_loop") {
        if (depth !== 0) {
          add(
            "nested_event_loop_unsupported",
            "Persistent event loops must belong to the keyed root workflow, not an invoked handler or child workflow.",
            path,
          );
        }
        for (const [handlerIndex, handler] of step.handlers.entries()) {
          const handlerPath = `${path}.handlers.${handlerIndex}`;
          if (!("workflowId" in handler.target)) {
            add(
              "handler_source_uncompiled",
              "Local and library handlers must be compiled before activation.",
              handlerPath,
            );
            continue;
          }
          const target = versions.get(`${handler.target.workflowId}@${handler.target.version}`);
          if (!target || target.digest !== handler.target.digest) {
            add(
              "workflow_version_unresolved",
              `Exact event handler ${versionKey(handler.target)} is unavailable.`,
              handlerPath,
            );
            continue;
          }
          if (
            workflowExecutableDigest(target.executable) !== target.digest ||
            canonicalWorkflowJson(target.executable) !== target.executableSnapshot
          )
            add(
              "workflow_version_snapshot_invalid",
              "Event handler does not match its immutable bytes.",
              handlerPath,
            );
          if (
            !target.executable.inputs.some(
              (port) => port.id === handler.eventsInputId && port.schema.type === "array",
            )
          )
            add(
              "event_handler_input_missing",
              "Handler must declare its event batch input as an array.",
              handlerPath,
            );
          if (
            target.executable.inputs.some(
              (port) =>
                port.required && port.id !== handler.eventsInputId && port.id !== "workflowContext",
            )
          )
            add(
              "event_handler_input_unbound",
              "Required handler inputs must be provided by the event batch or workflowContext.",
              handlerPath,
            );
          if (
            !target.executable.inputs.some(
              (port) => port.id === "workflowContext" && port.schema.type === "object",
            )
          )
            add(
              "event_handler_context_missing",
              "Handler must declare its workflowContext object input.",
              handlerPath,
            );
          if (
            !target.executable.outputs.some(
              (port) => port.id === "workflowResult" && port.schema.type === "object",
            )
          )
            add(
              "event_handler_result_missing",
              "Handler must declare its workflowResult object output.",
              handlerPath,
            );
          if (depth + 1 > limits.maxInvocationDepth) {
            add(
              "workflow_invocation_depth_exceeded",
              "Event handler exceeds invocation depth.",
              handlerPath,
            );
            continue;
          }
          const cost = 1 + visit(target.executable, versionKey(handler.target), depth + 1);
          if (cost > step.handlerBudget.maxChildRuns)
            add(
              "workflow_handler_budget_exceeded",
              "Handler closure exceeds its per-handler child-run budget.",
              handlerPath,
            );
        }
        continue;
      }
      if (step.kind !== "invoke" && step.kind !== "repeat") continue;
      const target = versions.get(`${step.target.workflowId}@${step.target.version}`);
      if (!target || target.digest !== step.target.digest) {
        add(
          "workflow_version_unresolved",
          `Exact child workflow ${versionKey(step.target)} is unavailable.`,
          `${path}.target`,
        );
        continue;
      }
      if (
        workflowExecutableDigest(target.executable) !== target.digest ||
        canonicalWorkflowJson(target.executable) !== target.executableSnapshot
      ) {
        add(
          "workflow_version_snapshot_invalid",
          `Child workflow ${versionKey(step.target)} does not match its immutable bytes.`,
          `${path}.target`,
        );
      }
      if (depth + 1 > limits.maxInvocationDepth) {
        add(
          "workflow_invocation_depth_exceeded",
          `Invocation depth exceeds the configured maximum of ${limits.maxInvocationDepth}.`,
          `${path}.target`,
        );
        continue;
      }
      if (step.kind === "invoke") validateInvoke(step, target.executable, path, add);
      else validateRepeat(step, target.executable, limits, path, add);
      const childCost = visit(target.executable, versionKey(step.target), depth + 1);
      const multiplier = step.kind === "repeat" ? Math.max(0, step.maxIterations) : 1;
      documentCost += multiplier * (1 + childCost);
      if (documentCost > limits.maxTotalChildRuns) {
        add(
          "workflow_child_run_budget_exceeded",
          `Expanded child-run budget exceeds the configured maximum of ${limits.maxTotalChildRuns}.`,
          path,
        );
      }
    }
    stack.delete(documentKey);
    return documentCost;
  };

  const expandedChildRuns = visit(executable, `draft:${workflowId}`, 0);
  if (
    expandedChildRuns > limits.maxTotalChildRuns &&
    !issues.some((issue) => issue.code === "workflow_child_run_budget_exceeded")
  ) {
    add(
      "workflow_child_run_budget_exceeded",
      `Expanded child-run budget ${expandedChildRuns} exceeds ${limits.maxTotalChildRuns}.`,
      "controlClosure",
    );
  }
  return issues;
}

export function buildWorkflowControlClosureSnapshot(input: {
  root: WorkflowVersion;
  catalog: WorkflowControlValidationCatalog;
  limits?: WorkflowControlLimits;
}): { issues: WorkflowValidationIssue[]; snapshot?: WorkflowControlClosureSnapshot } {
  const limits = input.limits ?? DEFAULT_WORKFLOW_CONTROL_LIMITS;
  const issues = validateWorkflowControlReferences({
    workflowId: input.root.workflowId,
    executable: input.root.executable,
    catalog: input.catalog,
    limits,
  });
  const rootReference: WorkflowVersionReference = {
    workflowId: input.root.workflowId,
    version: input.root.version,
    digest: input.root.digest,
  };
  if (
    workflowExecutableDigest(input.root.executable) !== input.root.digest ||
    canonicalWorkflowJson(input.root.executable) !== input.root.executableSnapshot
  ) {
    issues.push({
      code: "workflow_version_snapshot_invalid",
      message: `Root workflow ${versionKey(rootReference)} does not match its immutable bytes.`,
      path: "root",
      severity: "error",
    });
  }
  if (issues.some((issue) => issue.severity === "error")) return { issues };

  const byVersion = new Map(
    input.catalog.versions.map((version) => [`${version.workflowId}@${version.version}`, version]),
  );
  const seenVersions = new Set<string>();
  const seenContracts = new Set<string>();
  const seenIntegrations = new Set<string>();
  const resolvedVersions: WorkflowControlVersionSnapshot[] = [];
  const resolvedContracts: WorkflowExternalEventContract[] = [];
  const resolvedIntegrations: WorkflowExternalEventIntegrationSnapshot[] = [];
  const visit = (document: WorkflowAuthoredExecutableDocument) => {
    for (const step of document.steps) {
      if (step.kind === "external_wait") {
        const key = capabilityKey(step.eventContract);
        if (!seenContracts.has(key)) {
          const contract = input.catalog.eventContracts.find(
            (candidate) => capabilityKey(candidate) === key,
          );
          if (contract) {
            seenContracts.add(key);
            resolvedContracts.push(structuredClone(contract));
          }
        }
        if (!seenIntegrations.has(step.integrationId)) {
          const integration = input.catalog.integrations.find(
            (candidate) => candidate.integrationId === step.integrationId,
          );
          if (integration) {
            seenIntegrations.add(step.integrationId);
            resolvedIntegrations.push(integrationSnapshot(integration));
          }
        }
        continue;
      }
      const targets =
        step.kind === "event_loop"
          ? step.handlers.map((handler) => handler.target)
          : step.kind === "invoke" || step.kind === "repeat"
            ? [step.target]
            : [];
      for (const target of targets) {
        if (!("workflowId" in target))
          throw new Error("Uncompiled handler reference in an execution snapshot.");
        const key = versionKey(target);
        if (seenVersions.has(key)) continue;
        const version = byVersion.get(`${target.workflowId}@${target.version}`);
        if (!version) continue;
        seenVersions.add(key);
        resolvedVersions.push({
          reference: structuredClone(target),
          sourceDraftRevision: version.sourceDraftRevision,
          executableSnapshot: version.executableSnapshot,
          executable: structuredClone(version.executable),
        });
        visit(version.executable);
      }
    }
  };
  visit(input.root.executable);
  const unsigned = {
    version: 1 as const,
    root: rootReference,
    versions: resolvedVersions,
    eventContracts: resolvedContracts,
    integrations: resolvedIntegrations,
    limits: structuredClone(limits),
  };
  return {
    issues,
    snapshot: {
      ...unsigned,
      digest: workflowCanonicalDigest(unsigned),
    },
  };
}
