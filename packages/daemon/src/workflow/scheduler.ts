import { createHash } from "node:crypto";
import {
  canonicalWorkflowJson,
  validateWorkflowJsonValue,
  workflowExecutableDigest,
  workflowScriptReferenceSchema,
  type StartWorkflowExecutionRequest,
  type WorkflowActionResult,
  type WorkflowActionCapabilityDefinition,
  type WorkflowActionEvaluationMode,
  type WorkflowActionRunPurpose,
  type WorkflowActor,
  type WorkflowAgentOutcome,
  type WorkflowAssetReference,
  type WorkflowCapabilityReference,
  type WorkflowExecutionRun,
  type WorkflowExecutionVersionSnapshot,
  type WorkflowResolvedExecutionSnapshot,
  type WorkflowResolvedActionSnapshot,
} from "@agent-canvas/shared";
import type {
  ResolvedWorkflowAgentEffect,
  WorkflowAgentExecutionRecord,
} from "./agent-runtime-contract";
import {
  WORKFLOW_ACTION_CAPABILITIES,
  WORKFLOW_AGENT_CAPABILITIES,
  workflowCapabilityDigest,
} from "./execution-dependencies";
import type { WorkflowStore } from "./store";
import {
  type ApplyWorkflowInvocationOutcomeInput,
  type WorkflowExecutionDispatch,
  type WorkflowExecutionRunTransactionPostcondition,
  type WorkflowExecutionRunTransactionPrecondition,
  type WorkflowExecutionStore,
} from "./execution-store";
import {
  workflowExecutionAdmissionIssue,
  type WorkflowInvocationRuntimeAdmission,
} from "./runtime-admission";

export type WorkflowActionExecutionInput = {
  runId: string;
  stepId: string;
  attempt: number;
  attemptFence: string;
  inputs: Record<string, unknown>;
  version: WorkflowExecutionRun["versionSnapshot"];
  resolvedAction: WorkflowResolvedActionSnapshot;
  sourceExecutions: WorkflowExecutionRun["resolvedExecutions"];
  /** Trusted provenance for each exact source-action binding selected by the scheduler. */
  sourceActionBindings?: Readonly<Record<string, WorkflowSourceActionBindingProvenance>>;
};

export type WorkflowSourceActionBindingProvenance = {
  runId: string;
  bindingId: string;
  sourceStepId: string;
  sourceOutputId: string;
  targetStepId: string;
  targetInputId: string;
  selectedOutputDigest: string;
  attemptId: string;
  attempt: number;
  status: "succeeded";
  attemptFenceDigest: string;
  resultDigest: string;
  outputDigest: string;
  completedAt: string;
  resolvedAction: WorkflowResolvedActionSnapshot;
};

export type WorkflowActionRegistration = {
  definition: WorkflowActionCapabilityDefinition;
  preflight?: () => Promise<void> | void;
  resolve: (input: {
    request: StartWorkflowExecutionRequest;
    step: Extract<
      WorkflowExecutionRun["versionSnapshot"]["executable"]["steps"][number],
      { kind: "action" }
    >;
    version: WorkflowExecutionVersionSnapshot;
    runPurpose: WorkflowActionRunPurpose;
    evaluationMode?: WorkflowActionEvaluationMode;
  }) => Promise<WorkflowResolvedActionSnapshot>;
  execute: (input: WorkflowActionExecutionInput) => Promise<WorkflowActionResult>;
  recover?: () => Promise<void> | void;
  cancel?: (input: {
    runId: string;
    stepId: string;
    attemptFence: string;
    profile: NonNullable<WorkflowResolvedActionSnapshot["profile"]>["profile"];
  }) => Promise<void> | void;
};

export type WorkflowSnapshotStartOptions = {
  runPurpose?: WorkflowActionRunPurpose;
  evaluationMode?: WorkflowActionEvaluationMode;
  transactionPrecondition?: WorkflowExecutionRunTransactionPrecondition;
  transactionPostcondition?: WorkflowExecutionRunTransactionPostcondition;
  triggerProvenance?: Record<string, unknown>;
  runtimeAdmission?: WorkflowInvocationRuntimeAdmission;
};

/** Daemon-internal, immutable resolution pack. Never accepted from an HTTP payload. */
export type WorkflowPreparedSnapshot = {
  requestDigest: string;
  versionDigest: string;
  runPurpose: WorkflowActionRunPurpose;
  evaluationMode?: WorkflowActionEvaluationMode;
  resolvedExecutions: Readonly<Record<string, WorkflowResolvedExecutionSnapshot>>;
  resolvedActions: Readonly<Record<string, WorkflowResolvedActionSnapshot>>;
  digest: string;
};

export type ResolveWorkflowAgentExecution = (input: {
  request: StartWorkflowExecutionRequest;
  step: Extract<
    WorkflowExecutionRun["versionSnapshot"]["executable"]["steps"][number],
    { kind: "agent" }
  >;
  version: WorkflowExecutionVersionSnapshot;
}) => Promise<WorkflowResolvedExecutionSnapshot>;

type WorkflowDefinitionStore = Pick<WorkflowStore, "getWorkflow" | "getWorkflowVersion">;
type WorkflowEffectOutbox = Pick<WorkflowStore, "claimEffect">;

export class WorkflowSchedulerError extends Error {
  readonly code: "workflow_unknown" | "version_unknown" | "version_invalid" | "preflight_failed";

  constructor(code: WorkflowSchedulerError["code"], message: string) {
    super(message);
    this.name = "WorkflowSchedulerError";
    this.code = code;
  }
}

function capabilityKey(reference: WorkflowCapabilityReference) {
  return `${reference.capabilityId}@${reference.version}`;
}

export function portsSchema(
  ports: WorkflowExecutionRun["versionSnapshot"]["executable"]["inputs"],
) {
  return {
    type: "object",
    properties: Object.fromEntries(ports.map((port) => [port.id, port.schema])),
    required: ports.filter((port) => port.required).map((port) => port.id),
    additionalProperties: false,
  };
}

export function hasRequiredActionSources(
  executable: WorkflowExecutionVersionSnapshot["executable"],
  step: Extract<
    WorkflowExecutionVersionSnapshot["executable"]["steps"][number],
    { kind: "action" }
  >,
  definition: WorkflowActionCapabilityDefinition,
) {
  return definition.inputSources.every((constraint) => {
    const bindings = executable.dataBindings.filter(
      (candidate) =>
        candidate.target.kind === "step_input" &&
        candidate.target.stepId === step.id &&
        candidate.target.inputId === constraint.inputId,
    );
    if (!bindings.length) {
      return !step.inputPorts.some((port) => port.id === constraint.inputId && port.required);
    }
    return bindings.every((binding) => {
      if (constraint.source.kind === "workflow_input") {
        return binding.source.kind === "workflow_input";
      }
      if (binding.source.kind !== "step_output") return false;
      const sourceStepId = binding.source.stepId;
      const sourceStep = executable.steps.find((candidate) => candidate.id === sourceStepId);
      if (constraint.source.kind === "agent") return sourceStep?.kind === "agent";
      return (
        sourceStep?.kind === "action" &&
        sourceStep.capability.capabilityId === constraint.source.capabilityId &&
        sourceStep.capability.version === constraint.source.version
      );
    });
  });
}

function validateActionSnapshot(input: {
  snapshot: WorkflowResolvedActionSnapshot;
  definition: WorkflowActionCapabilityDefinition;
  request: StartWorkflowExecutionRequest;
  step: Extract<
    WorkflowExecutionVersionSnapshot["executable"]["steps"][number],
    { kind: "action" }
  >;
  runPurpose: WorkflowActionRunPurpose;
  evaluationMode?: WorkflowActionEvaluationMode;
}) {
  const expectedCapability = {
    ...input.definition,
    digest: workflowCapabilityDigest(input.definition),
  };
  if (
    canonicalWorkflowJson(input.snapshot.capability) !== canonicalWorkflowJson(expectedCapability)
  ) {
    throw new Error("resolved a different installed capability definition");
  }
  if (
    input.snapshot.runPurpose !== input.runPurpose ||
    input.snapshot.evaluationMode !== input.evaluationMode ||
    input.snapshot.context.contextId !== input.request.execution.contextId ||
    (input.request.execution.contextRevisionId !== undefined &&
      input.snapshot.context.contextRevisionId !== input.request.execution.contextRevisionId)
  ) {
    throw new Error("resolved a different trusted run context");
  }
  if (input.definition.access.requiresTrustedContext && !input.snapshot.context.hostId.trim()) {
    throw new Error("did not resolve a trusted host context");
  }
  if (input.definition.profile.requirement === "forbidden") {
    if (input.step.profile || input.snapshot.profile) throw new Error("does not permit a profile");
    return;
  }
  if (!input.step.profile || !input.snapshot.profile)
    throw new Error("requires an installed profile");
  if (
    canonicalWorkflowJson(input.snapshot.profile.reference) !==
      canonicalWorkflowJson(input.step.profile) ||
    input.snapshot.profile.profile.kind !== input.definition.profile.kind ||
    input.snapshot.profile.digest !== digest(input.snapshot.profile.profile) ||
    input.snapshot.profile.argvDigest !== digest(input.snapshot.profile.profile.argv) ||
    input.snapshot.profile.sandboxDigest !== digest(input.snapshot.profile.profile.sandbox) ||
    !/^[a-f0-9]{64}$/u.test(input.snapshot.profile.executableDigest)
  ) {
    throw new Error("did not resolve the exact installed profile and executable");
  }
  if (input.snapshot.profile.profile.sandbox.kind === "docker_container") {
    const container = input.snapshot.profile.container;
    if (
      !container ||
      container.sourceCommitSha !== input.snapshot.context.contextRevisionId ||
      !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(container.sourceTreeSha) ||
      !container.imageDigest.startsWith("sha256:") ||
      [
        container.sourceArchiveSha256,
        container.lockfileSha256,
        container.manifestsSha256,
        container.dependencySnapshotSha256,
      ].some((value) => !/^[a-f0-9]{64}$/u.test(value))
    ) {
      throw new Error("did not pin exact container source and dependency provenance");
    }
  } else if (input.snapshot.profile.container) {
    throw new Error("native verification cannot carry container provenance");
  }
}

function digest(value: unknown) {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

function assertTrustedSnapshotLaunch(launch: WorkflowSnapshotStartOptions | undefined): void {
  if (Boolean(launch?.transactionPrecondition) !== Boolean(launch?.triggerProvenance)) {
    throw new WorkflowSchedulerError(
      "preflight_failed",
      "Trusted workflow starts require both a transaction guard and exact trigger provenance.",
    );
  }
  if (launch?.transactionPostcondition && !launch.transactionPrecondition) {
    throw new WorkflowSchedulerError(
      "preflight_failed",
      "Workflow run transaction attachment requires a matching transaction guard.",
    );
  }
  if (
    launch?.runtimeAdmission &&
    (!launch.transactionPrecondition ||
      !launch.transactionPostcondition ||
      !launch.triggerProvenance)
  ) {
    throw new WorkflowSchedulerError(
      "preflight_failed",
      "Invocation runtime admission requires guarded, attached, exact run provenance.",
    );
  }
}

export function trustedSourceActionBindings(
  run: WorkflowExecutionRun,
  targetStepId: string,
  installedActionCapabilities: readonly WorkflowActionCapabilityDefinition[] = WORKFLOW_ACTION_CAPABILITIES,
  selectedStepOutputBindingIds?: readonly string[],
): Readonly<Record<string, WorkflowSourceActionBindingProvenance>> {
  const executable = run.versionSnapshot.executable;
  if (executable.documentSchemaVersion === 4 && !selectedStepOutputBindingIds) {
    throw new Error("V4 action provenance requires the durable selected binding authority.");
  }
  const selectedBindings = selectedStepOutputBindingIds && new Set(selectedStepOutputBindingIds);
  const targetStep = executable.steps.find((candidate) => candidate.id === targetStepId);
  if (!targetStep || targetStep.kind !== "action") {
    throw new Error(`Trusted target action ${targetStepId} is not in the pinned executable.`);
  }
  const targetCapability = installedActionCapabilities.find(
    (candidate) => capabilityKey(candidate) === capabilityKey(targetStep.capability),
  );
  if (!targetCapability) {
    throw new Error(`Trusted target action ${targetStepId} has no installed capability.`);
  }
  const bindings = executable.dataBindings.filter((binding) => {
    if (selectedBindings && !selectedBindings.has(binding.id)) return false;
    const source = binding.source;
    if (
      binding.target.kind !== "step_input" ||
      binding.target.stepId !== targetStepId ||
      source.kind !== "step_output"
    ) {
      return false;
    }
    return executable.steps.some(
      (candidate) => candidate.id === source.stepId && candidate.kind === "action",
    );
  });
  if (new Set(bindings.map((binding) => binding.id)).size !== bindings.length) {
    throw new Error(`Trusted target action ${targetStepId} has duplicate binding identities.`);
  }
  const targetExecutionStep = run.steps.find((candidate) => candidate.stepId === targetStepId);
  if (!targetExecutionStep || targetExecutionStep.runId !== run.id) {
    throw new Error(`Trusted target action ${targetStepId} has no persisted execution step.`);
  }
  const entries = [...bindings]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((binding): readonly [string, WorkflowSourceActionBindingProvenance] => {
      if (binding.source.kind !== "step_output" || binding.target.kind !== "step_input") {
        throw new Error(`Trusted source binding ${binding.id} changed kind during projection.`);
      }
      const sourceStepId = binding.source.stepId;
      const sourceOutputId = binding.source.outputId;
      const targetInputId = binding.target.inputId;
      const sourceStep = executable.steps.find((candidate) => candidate.id === sourceStepId);
      const resolvedAction = run.resolvedActions[sourceStepId];
      const sourceCapability =
        sourceStep?.kind === "action"
          ? installedActionCapabilities.find(
              (candidate) => capabilityKey(candidate) === capabilityKey(sourceStep.capability),
            )
          : undefined;
      const sourceConstraint = targetCapability.inputSources.find(
        (constraint) => constraint.inputId === targetInputId,
      );
      if (
        !sourceStep ||
        sourceStep.kind !== "action" ||
        !sourceCapability ||
        !resolvedAction ||
        !sourceConstraint ||
        sourceConstraint.source.kind !== "action" ||
        sourceConstraint.source.capabilityId !== sourceStep.capability.capabilityId ||
        sourceConstraint.source.version !== sourceStep.capability.version ||
        canonicalWorkflowJson(resolvedAction.capability) !==
          canonicalWorkflowJson({
            ...sourceCapability,
            digest: workflowCapabilityDigest(sourceCapability),
          })
      ) {
        throw new Error(
          `Trusted source binding ${binding.id} does not match its pinned action capability.`,
        );
      }
      const step = run.steps.find((candidate) => candidate.stepId === sourceStepId);
      const attempts = run.attempts
        .filter(
          (candidate) =>
            candidate.stepId === sourceStepId &&
            candidate.status === "succeeded" &&
            candidate.attemptFence &&
            candidate.resultDigest &&
            candidate.result?.status === "succeeded" &&
            candidate.completedAt,
        )
        .sort((left, right) => right.attempt - left.attempt);
      const attempt = attempts[0];
      if (!resolvedAction || !step || step.status !== "succeeded" || !attempt) {
        throw new Error(
          `Trusted source action ${sourceStepId} has no persisted succeeded attempt.`,
        );
      }
      const outputIssues = validateWorkflowJsonValue(
        sourceCapability.outputSchema,
        attempt.result?.outputs,
        `steps.${sourceStepId}.outputs`,
      );
      const selectedOutput = attempt.result?.outputs[sourceOutputId];
      const targetInput = targetExecutionStep.inputs[targetInputId];
      if (
        !attempt.attemptFence ||
        !attempt.resultDigest ||
        !attempt.result ||
        !attempt.completedAt ||
        attempt.runId !== run.id ||
        step.runId !== run.id ||
        attempt.attempt !== step.attempt ||
        attempt.completedAt !== step.completedAt ||
        digest(attempt.result) !== attempt.resultDigest ||
        digest(attempt.result.outputs) !== digest(step.outputs) ||
        outputIssues.length > 0 ||
        !Object.prototype.hasOwnProperty.call(attempt.result.outputs, sourceOutputId) ||
        digest(selectedOutput) !== digest(targetInput)
      ) {
        throw new Error(
          `Trusted source action ${sourceStepId} has inconsistent persisted provenance.`,
        );
      }
      return [
        binding.id,
        {
          runId: run.id,
          bindingId: binding.id,
          sourceStepId,
          sourceOutputId,
          targetStepId,
          targetInputId,
          selectedOutputDigest: digest(selectedOutput),
          attemptId: attempt.id,
          attempt: attempt.attempt,
          status: "succeeded",
          attemptFenceDigest: digest(attempt.attemptFence),
          resultDigest: attempt.resultDigest,
          outputDigest: digest(attempt.result.outputs),
          completedAt: attempt.completedAt,
          resolvedAction,
        },
      ];
    });
  return Object.freeze(Object.fromEntries(entries));
}

function sameCapabilities(
  left: readonly WorkflowCapabilityReference[],
  right: readonly WorkflowCapabilityReference[],
) {
  return (
    canonicalWorkflowJson(
      [...left].sort((a, b) => capabilityKey(a).localeCompare(capabilityKey(b))),
    ) ===
    canonicalWorkflowJson(
      [...right].sort((a, b) => capabilityKey(a).localeCompare(capabilityKey(b))),
    )
  );
}

function sameAssets(
  left: readonly WorkflowAssetReference[],
  right: readonly WorkflowAssetReference[],
) {
  const key = (reference: WorkflowAssetReference) => `${reference.id}@${reference.version ?? ""}`;
  return (
    canonicalWorkflowJson([...left].sort((a, b) => key(a).localeCompare(key(b)))) ===
    canonicalWorkflowJson([...right].sort((a, b) => key(a).localeCompare(key(b))))
  );
}

function hasExactResolvedCapabilities(
  references: readonly WorkflowCapabilityReference[],
  snapshots: WorkflowResolvedExecutionSnapshot["capabilities"],
) {
  if (!snapshots || snapshots.length !== references.length) return references.length === 0;
  return references.every((reference) => {
    const registered = WORKFLOW_AGENT_CAPABILITIES.find(
      (candidate) =>
        candidate.capabilityId === reference.capabilityId &&
        candidate.version === reference.version,
    );
    const snapshot = snapshots.find(
      (candidate) =>
        candidate.capabilityId === reference.capabilityId &&
        candidate.version === reference.version,
    );
    return Boolean(
      registered &&
      snapshot &&
      snapshot.digest === workflowCapabilityDigest(registered) &&
      canonicalWorkflowJson(snapshot) ===
        canonicalWorkflowJson({ ...registered, digest: workflowCapabilityDigest(registered) }),
    );
  });
}

function hasExactResolvedAssets(
  skills: readonly WorkflowAssetReference[],
  mcps: readonly WorkflowAssetReference[],
  snapshots: WorkflowResolvedExecutionSnapshot["assets"],
) {
  const references = [
    ...skills.map((reference) => ({ ...reference, kind: "skill" as const })),
    ...mcps.map((reference) => ({ ...reference, kind: "mcp" as const })),
  ];
  if (!snapshots || snapshots.length !== references.length) return references.length === 0;
  return references.every(
    (reference) =>
      Boolean(reference.version) &&
      snapshots.some(
        (snapshot) =>
          snapshot.kind === reference.kind &&
          snapshot.id === reference.id &&
          snapshot.version === reference.version &&
          /^[a-f0-9]{64}$/u.test(snapshot.digest),
      ),
  );
}

async function preflight<T>(label: string, work: () => Promise<T> | T): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof WorkflowSchedulerError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new WorkflowSchedulerError("preflight_failed", `${label}: ${message}`);
  }
}

export function createWorkflowScheduler({
  definitions,
  runs,
  outbox,
  actions,
  installedActionCapabilities = WORKFLOW_ACTION_CAPABILITIES,
  resolveAgentExecution,
  dispatchAgent,
  findAgentExecution,
  cancelAgentExecution,
  scriptRuntime,
  scriptChecks,
  onBackgroundError,
  now = () => new Date().toISOString(),
  newId,
  ownerId,
}: {
  definitions: WorkflowDefinitionStore;
  runs: WorkflowExecutionStore;
  outbox: WorkflowEffectOutbox;
  actions: readonly WorkflowActionRegistration[];
  installedActionCapabilities?: readonly WorkflowActionCapabilityDefinition[];
  resolveAgentExecution: ResolveWorkflowAgentExecution;
  dispatchAgent: (request: ResolvedWorkflowAgentEffect) => Promise<WorkflowAgentExecutionRecord>;
  findAgentExecution?: (effectId: string) => WorkflowAgentExecutionRecord | undefined;
  cancelAgentExecution?: (executionId: string, attemptFence: string) => Promise<unknown> | unknown;
  scriptRuntime?: () => import("./script-runtime").WorkflowScriptRuntime;
  scriptChecks?: () => import("./script-checks").WorkflowScriptChecks;
  onBackgroundError?: (error: unknown) => void;
  now?: () => string;
  newId: () => string;
  ownerId: string;
}) {
  const registrations = new Map<string, WorkflowActionRegistration>();
  for (const registration of actions) {
    const key = capabilityKey(registration.definition);
    if (registrations.has(key)) throw new Error(`Duplicate workflow action registration: ${key}`);
    const installed = installedActionCapabilities.find(
      (definition) => capabilityKey(definition) === key,
    );
    if (
      !installed ||
      canonicalWorkflowJson(installed) !== canonicalWorkflowJson(registration.definition)
    ) {
      throw new Error(`Workflow action registration does not match the installed registry: ${key}`);
    }
    registrations.set(key, registration);
  }
  let reconciliationLoopStarted = false;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  let actionRecoveryError: unknown;
  const actionRecovery = Promise.all(
    [...registrations.values()].map((item) => item.recover?.()),
  ).catch((error) => {
    actionRecoveryError = error;
  });
  const ensureActionRecovery = async () => {
    await actionRecovery;
    if (actionRecoveryError) throw actionRecoveryError;
  };

  const armWakeup = () => {
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = undefined;
    if (!reconciliationLoopStarted) return;
    const next = runs.nextWakeAt();
    if (!next) return;
    const delay = Math.max(0, Math.min(2_147_000_000, Date.parse(next) - Date.parse(now())));
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined;
      void reconcile().catch((error) => onBackgroundError?.(error));
    }, delay);
    wakeTimer.unref?.();
  };

  const attachOrCancelAgentExecution = async (
    dispatch: WorkflowExecutionDispatch,
    receipt: WorkflowAgentExecutionRecord,
  ) => {
    try {
      const run = runs.attachAgentExecution({
        runId: dispatch.run.id,
        stepId: dispatch.step.stepId,
        attempt: dispatch.attempt.attempt,
        effectId: dispatch.effect.id,
        executorId: receipt.id,
        attemptFence: receipt.attemptFence,
        at: now(),
      });
      return run.attempts.find(
        (item) => item.stepId === dispatch.step.stepId && item.attempt === dispatch.attempt.attempt,
      );
    } catch (error) {
      const current = runs.getRun(dispatch.run.id);
      const attempt = current?.attempts.find(
        (candidate) =>
          candidate.stepId === dispatch.step.stepId &&
          candidate.attempt === dispatch.attempt.attempt,
      );
      if (
        !current ||
        ["succeeded", "failed", "cancelled"].includes(current.status) ||
        attempt?.status !== "running"
      ) {
        await cancelAgentExecution?.(receipt.id, receipt.attemptFence);
        return undefined;
      }
      throw error;
    }
  };

  const foldTerminalAgentExecution = (
    dispatch: WorkflowExecutionDispatch,
    receipt: WorkflowAgentExecutionRecord,
  ) => {
    if (receipt.state === "unknown_completion") {
      const message = receipt.error ?? `Agent execution ${receipt.id} completion is unknown.`;
      const result = {
        version: 1 as const,
        status: "failed" as const,
        summary: "Agent completion is unknown and requires reconciliation.",
        outputs: {},
        error: message,
      };
      runs.applyAgentOutcome({
        executionId: receipt.id,
        runId: dispatch.run.id,
        stepId: dispatch.step.stepId,
        attempt: dispatch.attempt.attempt,
        attemptFence: receipt.attemptFence,
        effectId: dispatch.effect.id,
        resultDigest: digest(result),
        outcome: "failed",
        result,
        failure: {
          class: "unknown_completion",
          code: "agent_runtime_unknown_completion",
          message,
          evidence: [{ kind: "workflow_agent_execution", id: receipt.id }],
        },
        observedAt: receipt.completedAt ?? receipt.updatedAt ?? now(),
      });
      return;
    }
    let result = receipt.result;
    if (receipt.state === "failed" && !result) {
      const message = receipt.error ?? `Agent execution ${receipt.id} failed.`;
      result = {
        version: 1,
        status: "failed",
        summary: message,
        outputs: {},
        error: message,
      };
    }
    if (
      !result ||
      (receipt.state !== "reported" &&
        receipt.state !== "failed" &&
        receipt.state !== "succeeded") ||
      (receipt.state === "reported" && !receipt.resultDigest) ||
      result.status === "needs_decision"
    ) {
      return;
    }
    runs.applyAgentOutcome({
      executionId: receipt.id,
      runId: dispatch.run.id,
      stepId: dispatch.step.stepId,
      attempt: dispatch.attempt.attempt,
      attemptFence: receipt.attemptFence,
      effectId: dispatch.effect.id,
      resultDigest: receipt.resultDigest ?? digest(result),
      outcome: result.status === "succeeded" ? "succeeded" : "failed",
      result,
      observedAt: receipt.completedAt ?? receipt.updatedAt ?? now(),
    });
  };

  const recoverAgentExecution = async (
    dispatch: WorkflowExecutionDispatch,
    receipt: WorkflowAgentExecutionRecord,
  ) => {
    const attached = await attachOrCancelAgentExecution(dispatch, receipt);
    if (attached) foldTerminalAgentExecution(dispatch, receipt);
  };

  const dispatchAgentStep = async (dispatch: WorkflowExecutionDispatch) => {
    const definition = dispatch.definition;
    if (definition.kind !== "agent") return;
    if (dispatch.attempt.attemptFence && dispatch.attempt.executorId) return;
    const existing = findAgentExecution?.(dispatch.effect.id);
    if (existing) {
      await recoverAgentExecution(dispatch, existing);
      return;
    }
    const execution = dispatch.run.resolvedExecutions[definition.id];
    if (!execution) {
      throw new WorkflowSchedulerError(
        "preflight_failed",
        `Agent step ${definition.id} has no pinned resolved execution.`,
      );
    }
    const receipt = await dispatchAgent({
      effect: dispatch.effect,
      stepId: definition.id,
      attempt: dispatch.attempt.attempt,
      objective: definition.objective,
      inputs: dispatch.step.inputs,
      execution,
      resultContract: definition.execution.resultContract,
    });
    await recoverAgentExecution(dispatch, receipt);
  };

  const applyUnknownActionCompletion = (dispatch: WorkflowExecutionDispatch, message: string) => {
    const fence = dispatch.attempt.attemptFence;
    if (!fence) throw new Error("Action attempt fence is missing.");
    return runs.applyActionOutcome({
      runId: dispatch.run.id,
      stepId: dispatch.step.stepId,
      attempt: dispatch.attempt.attempt,
      attemptFence: fence,
      effectId: dispatch.effect.id,
      resultDigest: digest({ status: "unknown_completion", message }),
      result: {
        status: "unknown_completion",
        summary: "Action completion is unknown and requires reconciliation.",
        outputs: {},
        error: message,
      },
      observedAt: now(),
    });
  };

  const dispatchActionStep = async (dispatch: WorkflowExecutionDispatch) => {
    const definition = dispatch.definition;
    if (definition.kind === "script") {
      const fence = dispatch.attempt.attemptFence;
      if (!fence || !scriptRuntime)
        throw new WorkflowSchedulerError(
          "preflight_failed",
          "Script execution requires a configured runtime and fenced attempt.",
        );
      const lease = outbox.claimEffect(dispatch.effect.id, { owner: ownerId });
      if (!lease || lease.leaseOwner !== ownerId) return;
      let result: WorkflowActionResult;
      try {
        const reference = workflowScriptReferenceSchema.parse(
          definition.script.kind === "asset"
            ? definition.script.reference
            : dispatch.step.inputs[definition.script.inputId],
        );
        if (definition.generatedCheck) {
          if (!scriptChecks)
            throw new Error("Generated script checks are unavailable; live execution is blocked.");
          const receipt = await scriptChecks().run(
            `attempt:${fence}`,
            { ...definition.generatedCheck, script: reference },
            { outputPorts: definition.outputPorts },
          );
          if (receipt.status !== "passed")
            throw new Error(
              `Generated script check ${receipt.status}: ${String(receipt.result?.diagnostic ?? receipt.id)}`,
            );
        }
        const executed = await scriptRuntime().execute({
          id: dispatch.effect.id,
          runId: dispatch.run.id,
          stepId: definition.id,
          attemptFence: fence,
          script: reference,
          environment: definition.environment,
          inputs: dispatch.step.inputs,
          authority: definition.authority,
          ...(definition.credentials ? { credentials: definition.credentials } : {}),
        });
        result = {
          status: executed.status === "succeeded" ? "succeeded" : "unknown_completion",
          summary:
            executed.status === "succeeded"
              ? "Script completed."
              : "Script stopped; reconcile possible external effects before retrying.",
          outputs: executed.outputs ?? {},
          ...(executed.status === "succeeded"
            ? {}
            : {
                error: executed.error ?? executed.stderr ?? "Script did not complete successfully.",
              }),
        };
      } catch (error) {
        result = {
          status: "unknown_completion",
          summary: "Script execution requires attention.",
          outputs: {},
          error: String(error),
        };
      }
      runs.applyActionOutcome({
        runId: dispatch.run.id,
        stepId: definition.id,
        attempt: dispatch.attempt.attempt,
        attemptFence: fence,
        effectId: dispatch.effect.id,
        resultDigest: digest(result),
        result,
        observedAt: now(),
      });
      return;
    }
    if (definition.kind !== "action") return;
    const registration = registrations.get(capabilityKey(definition.capability));
    if (!registration) {
      throw new WorkflowSchedulerError(
        "preflight_failed",
        `Action capability ${capabilityKey(definition.capability)} is not registered.`,
      );
    }
    const fence = dispatch.attempt.attemptFence;
    if (!fence) throw new Error("Action attempt fence is missing.");
    if (
      registration.definition.effect === "unknown_process_effect" &&
      dispatch.effect.status === "leased" &&
      dispatch.effect.leaseExpiresAt &&
      Date.parse(dispatch.effect.leaseExpiresAt) <= Date.parse(now())
    ) {
      applyUnknownActionCompletion(
        dispatch,
        "An action with unknown process effects lost its lease after dispatch; it was not retried.",
      );
      return;
    }
    const lease = outbox.claimEffect(dispatch.effect.id, { owner: ownerId });
    if (!lease || lease.leaseOwner !== ownerId) return;
    let result: WorkflowActionResult;
    try {
      const resolvedAction = dispatch.run.resolvedActions[definition.id];
      if (!resolvedAction) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Action step ${definition.id} has no pinned resolved implementation.`,
        );
      }
      const inputIssues = validateWorkflowJsonValue(
        registration.definition.inputSchema,
        dispatch.step.inputs,
        `steps.${definition.id}.inputs`,
      );
      if (inputIssues.length) throw new Error(inputIssues.map((issue) => issue.message).join(" "));
      result = await registration.execute({
        runId: dispatch.run.id,
        stepId: definition.id,
        attempt: dispatch.attempt.attempt,
        attemptFence: fence,
        inputs: dispatch.step.inputs,
        version: dispatch.run.versionSnapshot,
        resolvedAction,
        sourceExecutions: dispatch.run.resolvedExecutions,
        sourceActionBindings: trustedSourceActionBindings(
          dispatch.run,
          definition.id,
          installedActionCapabilities,
          runs.selectedStepOutputBindingIds(dispatch.run.id, definition.id),
        ),
      });
      if (result.status === "succeeded") {
        const outputIssues = validateWorkflowJsonValue(
          registration.definition.outputSchema,
          result.outputs,
          `steps.${definition.id}.outputs`,
        );
        if (outputIssues.length) {
          throw new Error(outputIssues.map((issue) => issue.message).join(" "));
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result =
        registration.definition.effect === "unknown_process_effect"
          ? {
              status: "unknown_completion",
              summary: "Action completion is unknown and requires reconciliation.",
              outputs: {},
              error: message,
            }
          : { status: "failed", summary: "Registered action failed.", outputs: {}, error: message };
    }
    runs.applyActionOutcome({
      runId: dispatch.run.id,
      stepId: definition.id,
      attempt: dispatch.attempt.attempt,
      attemptFence: fence,
      effectId: dispatch.effect.id,
      resultDigest: digest(result),
      result,
      observedAt: now(),
    });
  };

  const reconcile = async (runId?: string) => {
    try {
      await ensureActionRecovery();
      for (const dispatch of runs.listDispatches(runId)) {
        if (dispatch.definition.kind !== "agent" || !findAgentExecution) {
          continue;
        }
        const existing = findAgentExecution(dispatch.effect.id);
        if (existing) await recoverAgentExecution(dispatch, existing);
      }
      for (const target of runs.expireDue(now())) {
        await cancelAgentExecution?.(target.executionId, target.attemptFence);
      }
      if (runId) runs.advanceRun(runId, now());
      else {
        for (const id of runs.listRunIdsByStatus([
          "running",
          "waiting_human",
          "waiting_external",
          "waiting_child",
          "needs_attention",
        ])) {
          runs.advanceRun(id, now());
        }
      }
      const processed = new Set<string>();
      while (true) {
        const pending = runs
          .listDispatches(runId)
          .filter((dispatch) => !processed.has(dispatch.effect.id));
        if (!pending.length) break;
        for (const dispatch of pending) {
          processed.add(dispatch.effect.id);
          if (dispatch.definition.kind === "agent") await dispatchAgentStep(dispatch);
          else await dispatchActionStep(dispatch);
        }
      }
      return runId ? runs.getRun(runId) : undefined;
    } finally {
      armWakeup();
    }
  };

  const startReconciliationLoop = () => {
    reconciliationLoopStarted = true;
    armWakeup();
  };

  const stopReconciliationLoop = () => {
    reconciliationLoopStarted = false;
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = undefined;
  };

  const prepareSnapshot = async (
    request: StartWorkflowExecutionRequest,
    version: WorkflowExecutionVersionSnapshot,
    launch?: WorkflowSnapshotStartOptions,
  ): Promise<WorkflowPreparedSnapshot> => {
    const admissionIssue = workflowExecutionAdmissionIssue(
      version.executable,
      launch?.runtimeAdmission,
    );
    if (admissionIssue) {
      throw new WorkflowSchedulerError("preflight_failed", admissionIssue);
    }
    await preflight("Action runtime recovery failed", ensureActionRecovery);
    if (version.workflowId !== request.workflowId) {
      throw new WorkflowSchedulerError(
        "version_invalid",
        "Workflow evaluation snapshot belongs to a different workflow.",
      );
    }
    if (
      version.executableSnapshot !== canonicalWorkflowJson(version.executable) ||
      version.digest !== workflowExecutableDigest(version.executable)
    ) {
      throw new WorkflowSchedulerError(
        "version_invalid",
        `Workflow snapshot ${request.workflowId}@${version.version} failed its immutable snapshot check.`,
      );
    }
    assertTrustedSnapshotLaunch(launch);
    const runPurpose = launch?.runPurpose ?? "manual";
    const evaluationMode = launch?.evaluationMode;
    const resolvedActions: Record<string, WorkflowResolvedActionSnapshot> = {};
    for (const step of version.executable.steps) {
      if (step.kind !== "script") continue;
      if (!scriptRuntime)
        throw new WorkflowSchedulerError(
          "preflight_failed",
          "The script runtime is not configured on this daemon.",
        );
      await preflight(`Script environment ${step.environment.id} is unavailable`, () =>
        scriptRuntime().prepare(step.environment),
      );
      if (step.script.kind === "asset") await scriptRuntime().readScript(step.script.reference);
    }
    for (const step of version.executable.steps) {
      if (step.kind !== "action") continue;
      const registration = registrations.get(capabilityKey(step.capability));
      if (!registration) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Action capability ${capabilityKey(step.capability)} is not registered.`,
        );
      }
      const definition = registration.definition;
      if (
        canonicalWorkflowJson(step.capability) !==
        canonicalWorkflowJson({
          capabilityId: definition.capabilityId,
          version: definition.version,
        })
      ) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Action ${step.id} resolved a mismatched installed capability.`,
        );
      }
      if (
        canonicalWorkflowJson(portsSchema(step.inputPorts)) !==
          canonicalWorkflowJson(definition.inputSchema) ||
        canonicalWorkflowJson(portsSchema(step.outputPorts)) !==
          canonicalWorkflowJson(definition.outputSchema)
      ) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Action ${step.id} ports do not exactly match the installed capability schema.`,
        );
      }
      if (!hasRequiredActionSources(version.executable, step, definition)) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Action ${step.id} inputs do not come from the installed trusted source kinds.`,
        );
      }
      const requestedAttempts = version.executable.policies.defaultRetry?.maxAttempts ?? 1;
      if (requestedAttempts > definition.retry.maxAttempts) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Action ${step.id} permits at most ${definition.retry.maxAttempts} attempt(s).`,
        );
      }
      if (!definition.access.runPurposes.includes(runPurpose)) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Action ${step.id} is unavailable for ${runPurpose} runs.`,
        );
      }
      if (
        runPurpose === "evaluation" &&
        (!evaluationMode || !definition.access.evaluationModes.includes(evaluationMode))
      ) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Action ${step.id} is unavailable for ${evaluationMode ?? "unspecified"} evaluation.`,
        );
      }
      await preflight(`Action ${step.id} is unavailable`, () => registration.preflight?.());
      const resolved = await preflight(`Action ${step.id} could not be resolved`, () =>
        registration.resolve({ request, step, version, runPurpose, evaluationMode }),
      );
      await preflight(`Action ${step.id} resolution is invalid`, () =>
        validateActionSnapshot({
          snapshot: resolved,
          definition,
          request,
          step,
          runPurpose,
          evaluationMode,
        }),
      );
      resolvedActions[step.id] = resolved;
    }
    const resolvedExecutions: Record<string, WorkflowResolvedExecutionSnapshot> = {};
    for (const step of version.executable.steps) {
      if (step.kind !== "agent") continue;
      if (!step.execution.profile && step.execution.profileId !== "default") {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Agent step ${step.id} requests unsupported execution profile ${step.execution.profileId}.`,
        );
      }
      for (const reference of step.execution.capabilityReferences) {
        if (
          !WORKFLOW_AGENT_CAPABILITIES.some(
            (definition) =>
              definition.capabilityId === reference.capabilityId &&
              definition.version === reference.version,
          )
        ) {
          throw new WorkflowSchedulerError(
            "preflight_failed",
            `Agent step ${step.id} requests unregistered capability ${capabilityKey(reference)}.`,
          );
        }
      }
      for (const reference of [
        ...step.execution.skillReferences,
        ...step.execution.mcpReferences,
      ]) {
        if (!reference.version?.trim()) {
          throw new WorkflowSchedulerError(
            "preflight_failed",
            `Agent step ${step.id} must pin an exact skill or MCP version.`,
          );
        }
      }
      if (step.execution.authority.mode === "external_write") {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Agent step ${step.id} requests unsupported external-write authority.`,
        );
      }
      if (
        step.execution.authority.allowedPaths?.length ||
        step.execution.authority.allowedIntegrationIds?.length
      ) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Agent step ${step.id} requests path or integration restrictions the runtime cannot enforce.`,
        );
      }
      if (
        step.execution.limits.maxInputTokens !== undefined ||
        step.execution.limits.maxOutputTokens !== undefined ||
        step.execution.limits.maxCostUsd !== undefined
      ) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Agent step ${step.id} requests token or cost limits the runtime cannot enforce.`,
        );
      }
      const mode = request.execution.runtimeMode;
      if (step.execution.authority.mode === "workspace_write" && mode === "full-access") {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Runtime mode ${mode} exceeds agent step ${step.id} authority ${step.execution.authority.mode}.`,
        );
      }
      const resolved = await preflight(`Agent step ${step.id} could not be resolved`, () =>
        resolveAgentExecution({ request, step, version }),
      );
      if (resolved.profileId !== step.execution.profileId) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Agent step ${step.id} resolved profile ${resolved.profileId}, expected ${step.execution.profileId}.`,
        );
      }
      if (
        step.execution.profile &&
        (canonicalWorkflowJson(resolved.profile) !==
          canonicalWorkflowJson(step.execution.profile) ||
          !resolved.profileDigest ||
          !/^[a-f0-9]{64}$/u.test(resolved.profileDigest) ||
          !resolved.model?.trim())
      ) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Agent step ${step.id} did not resolve its exact execution profile version.`,
        );
      }
      if (
        step.execution.authority.mode === "read_only" &&
        (resolved.providerTransport !== "codex-app-server" || mode !== "approval-required")
      ) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Agent step ${step.id} requires the codex-app-server approval-required read-only sandbox.`,
        );
      }
      if (!sameCapabilities(resolved.capabilityReferences, step.execution.capabilityReferences)) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Agent step ${step.id} did not resolve its exact capability versions.`,
        );
      }
      if (
        !hasExactResolvedCapabilities(step.execution.capabilityReferences, resolved.capabilities)
      ) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Agent step ${step.id} did not resolve registered capability definitions.`,
        );
      }
      if (
        !sameAssets(resolved.skillReferences, step.execution.skillReferences) ||
        !sameAssets(resolved.mcpReferences, step.execution.mcpReferences) ||
        !hasExactResolvedAssets(
          step.execution.skillReferences,
          step.execution.mcpReferences,
          resolved.assets,
        ) ||
        canonicalWorkflowJson(resolved.authority) !==
          canonicalWorkflowJson(step.execution.authority) ||
        canonicalWorkflowJson(resolved.limits) !== canonicalWorkflowJson(step.execution.limits)
      ) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Agent step ${step.id} did not preserve its authored execution semantics.`,
        );
      }
      if (
        step.execution.context.kind === "filesystem_context" &&
        (resolved.contextId !== step.execution.context.contextId ||
          (step.execution.context.revisionId !== undefined &&
            resolved.contextRevisionId !== step.execution.context.revisionId))
      ) {
        throw new WorkflowSchedulerError(
          "preflight_failed",
          `Agent step ${step.id} resolved a different context identity.`,
        );
      }
      resolvedExecutions[step.id] = resolved;
    }
    const prepared = {
      requestDigest: digest(request),
      versionDigest: digest(version),
      runPurpose,
      ...(evaluationMode ? { evaluationMode } : {}),
      resolvedExecutions,
      resolvedActions,
    };
    return { ...prepared, digest: digest(prepared) };
  };

  const startPreparedSnapshot = async (
    request: StartWorkflowExecutionRequest,
    actor: WorkflowActor,
    version: WorkflowExecutionVersionSnapshot,
    prepared: WorkflowPreparedSnapshot,
    reservedRunId?: string,
    launch?: WorkflowSnapshotStartOptions,
  ): Promise<WorkflowExecutionRun> => {
    const admissionIssue = workflowExecutionAdmissionIssue(
      version.executable,
      launch?.runtimeAdmission,
    );
    if (admissionIssue) {
      throw new WorkflowSchedulerError("preflight_failed", admissionIssue);
    }
    if (version.workflowId !== request.workflowId) {
      throw new WorkflowSchedulerError(
        "version_invalid",
        "Workflow evaluation snapshot belongs to a different workflow.",
      );
    }
    if (
      version.executableSnapshot !== canonicalWorkflowJson(version.executable) ||
      version.digest !== workflowExecutableDigest(version.executable)
    ) {
      throw new WorkflowSchedulerError(
        "version_invalid",
        `Workflow snapshot ${request.workflowId}@${version.version} failed its immutable snapshot check.`,
      );
    }
    assertTrustedSnapshotLaunch(launch);
    const runPurpose = launch?.runPurpose ?? "manual";
    const evaluationMode = launch?.evaluationMode;
    const unsignedPrepared = {
      requestDigest: prepared.requestDigest,
      versionDigest: prepared.versionDigest,
      runPurpose: prepared.runPurpose,
      ...(prepared.evaluationMode ? { evaluationMode: prepared.evaluationMode } : {}),
      resolvedExecutions: prepared.resolvedExecutions,
      resolvedActions: prepared.resolvedActions,
    };
    if (
      prepared.requestDigest !== digest(request) ||
      prepared.versionDigest !== digest(version) ||
      prepared.runPurpose !== runPurpose ||
      prepared.evaluationMode !== evaluationMode ||
      prepared.digest !== digest(unsignedPrepared)
    ) {
      throw new WorkflowSchedulerError(
        "preflight_failed",
        "Prepared workflow resolution does not match the exact request, version, purpose, or mode.",
      );
    }
    const createdAt = now();
    const runId = reservedRunId ?? newId();
    runs.createRun({
      runId,
      versionSnapshot: {
        workflowId: version.workflowId,
        version: version.version,
        digest: version.digest,
        sourceDraftRevision: version.sourceDraftRevision,
        executableSnapshot: version.executableSnapshot,
        executable: version.executable,
      },
      resolvedExecutions: prepared.resolvedExecutions,
      resolvedActions: prepared.resolvedActions,
      inputs: request.inputs,
      startedBy: actor,
      createdAt,
      ...(launch?.runtimeAdmission ? { runtimeAdmission: launch.runtimeAdmission } : {}),
      ...(launch?.transactionPrecondition && launch.triggerProvenance
        ? {
            transactionPrecondition: launch.transactionPrecondition,
            ...(launch.transactionPostcondition
              ? { transactionPostcondition: launch.transactionPostcondition }
              : {}),
            triggerProvenance: launch.triggerProvenance,
          }
        : {}),
    });
    await reconcile(runId);
    return runs.getRun(runId)!;
  };

  const startSnapshot = async (
    request: StartWorkflowExecutionRequest,
    actor: WorkflowActor,
    version: WorkflowExecutionVersionSnapshot,
    reservedRunId?: string,
    launch?: WorkflowSnapshotStartOptions,
  ): Promise<WorkflowExecutionRun> => {
    const prepared = await prepareSnapshot(request, version, launch);
    return startPreparedSnapshot(request, actor, version, prepared, reservedRunId, launch);
  };

  const start = async (
    request: StartWorkflowExecutionRequest,
    actor: WorkflowActor,
  ): Promise<WorkflowExecutionRun> => {
    const workflow = definitions.getWorkflow(request.workflowId);
    if (!workflow) {
      throw new WorkflowSchedulerError(
        "workflow_unknown",
        `Unknown workflow: ${request.workflowId}`,
      );
    }
    const versionNumber = request.version ?? workflow.activeVersion;
    if (!versionNumber) {
      throw new WorkflowSchedulerError(
        "version_unknown",
        `Workflow ${request.workflowId} has no active version.`,
      );
    }
    const version = definitions.getWorkflowVersion(request.workflowId, versionNumber);
    if (!version) {
      throw new WorkflowSchedulerError(
        "version_unknown",
        `Unknown workflow version: ${request.workflowId}@${versionNumber}`,
      );
    }
    if (!version.executable.triggers.some((trigger) => trigger.kind === "manual")) {
      throw new WorkflowSchedulerError(
        "preflight_failed",
        `Workflow version ${request.workflowId}@${versionNumber} has no manual trigger.`,
      );
    }
    return startSnapshot(request, actor, version, undefined, { runPurpose: "manual" });
  };

  const cancelExecutors = async (run: WorkflowExecutionRun) => {
    for (const attempt of run.attempts) {
      if (
        attempt.status === "cancelled" &&
        attempt.attemptFence &&
        run.versionSnapshot.executable.steps.some(
          (step) => step.id === attempt.stepId && step.kind === "script",
        )
      ) {
        const scope = `attempt:${attempt.attemptFence}`;
        for (const check of scriptChecks?.().list(scope) ?? [])
          if (check.status === "running") scriptChecks?.().cancel(scope, check.id);
        if (scriptRuntime?.().inspect(attempt.effectId))
          scriptRuntime().cancel(attempt.effectId, attempt.attemptFence);
      }
    }
    for (const attempt of run.attempts) {
      if (attempt.status !== "cancelled" || !attempt.executorId || !attempt.attemptFence) continue;
      if (cancelAgentExecution)
        await cancelAgentExecution(attempt.executorId, attempt.attemptFence);
    }
    for (const attempt of run.attempts) {
      if (attempt.status !== "cancelled" || !attempt.attemptFence) continue;
      const step = run.versionSnapshot.executable.steps.find(
        (candidate) => candidate.id === attempt.stepId && candidate.kind === "action",
      );
      if (!step || step.kind !== "action") continue;
      const registration = registrations.get(capabilityKey(step.capability));
      const profile = run.resolvedActions[step.id]?.profile?.profile;
      if (registration?.cancel && profile) {
        await registration.cancel({
          runId: run.id,
          stepId: step.id,
          attemptFence: attempt.attemptFence,
          profile,
        });
      }
    }
  };

  const reportAgentOutcome = async (outcome: WorkflowAgentOutcome) => {
    const applied = runs.applyAgentOutcome(outcome);
    await cancelExecutors(applied.run);
    if (applied.applied) await reconcile(outcome.runId);
    return applied;
  };

  const reportInvocationOutcome = async (input: ApplyWorkflowInvocationOutcomeInput) => {
    const applied = runs.applyInvocationOutcome(input);
    await cancelExecutors(applied.run);
    if (applied.applied && applied.reason !== "unknown_completion") {
      await reconcile(input.runId);
    }
    return applied;
  };

  const respondDecision = async (input: {
    runId: string;
    decisionId: string;
    outcomeId: string;
    response: Record<string, unknown>;
    actor: WorkflowActor;
    reason?: string;
  }) => {
    const run = runs.respondDecision({ ...input, resolvedAt: now() });
    await cancelExecutors(run);
    await reconcile(input.runId);
    return runs.getRun(input.runId)!;
  };

  const cancel = async (runId: string, reason: string, actor: WorkflowActor) => {
    const run = runs.cancelRun(runId, reason, actor, now());
    await cancelExecutors(run);
    armWakeup();
    return run;
  };

  return {
    start,
    prepareSnapshot,
    startPreparedSnapshot,
    startSnapshot,
    reconcile,
    reportAgentOutcome,
    reportInvocationOutcome,
    respondDecision,
    cancel,
    startReconciliationLoop,
    stopReconciliationLoop,
  };
}

export type WorkflowScheduler = ReturnType<typeof createWorkflowScheduler>;
