import { createHash } from "node:crypto";
import {
  canonicalWorkflowJson,
  validateWorkflowJsonValue,
  workflowExecutableDigest,
  type StartWorkflowExecutionRequest,
  type WorkflowActionEvaluationMode,
  type WorkflowActionRunPurpose,
  type WorkflowAssetReference,
  type WorkflowCapabilityReference,
  type WorkflowExecutionSelection,
  type WorkflowExecutionVersionSnapshot,
  type WorkflowResolvedActionSnapshot,
  type WorkflowResolvedExecutionSnapshot,
} from "@agent-canvas/shared";
import type { WorkflowPreparedSnapshot } from "./scheduler";

export type WorkflowInvocationFrozenResolutionPack = {
  versionDigest: string;
  execution: WorkflowExecutionSelection;
  runPurpose: WorkflowActionRunPurpose;
  evaluationMode?: WorkflowActionEvaluationMode;
  resolvedExecutions: Readonly<Record<string, WorkflowResolvedExecutionSnapshot>>;
  resolvedActions: Readonly<Record<string, WorkflowResolvedActionSnapshot>>;
  digest: string;
};

export class WorkflowInvocationPreparedBuilderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowInvocationPreparedBuilderError";
  }
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

function capabilityKey(reference: WorkflowCapabilityReference): string {
  return `${reference.capabilityId}@${reference.version}`;
}

function assetKey(reference: WorkflowAssetReference): string {
  return `${reference.id}@${reference.version ?? ""}`;
}

function sameCapabilities(
  left: readonly WorkflowCapabilityReference[],
  right: readonly WorkflowCapabilityReference[],
): boolean {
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
): boolean {
  return (
    canonicalWorkflowJson([...left].sort((a, b) => assetKey(a).localeCompare(assetKey(b)))) ===
    canonicalWorkflowJson([...right].sort((a, b) => assetKey(a).localeCompare(assetKey(b))))
  );
}

function portsSchema(ports: WorkflowExecutionVersionSnapshot["executable"]["inputs"]) {
  return {
    type: "object",
    properties: Object.fromEntries(ports.map((port) => [port.id, port.schema])),
    required: ports.filter((port) => port.required).map((port) => port.id),
    additionalProperties: false,
  };
}

function frozenUnsigned(pack: WorkflowInvocationFrozenResolutionPack) {
  return {
    versionDigest: pack.versionDigest,
    execution: pack.execution,
    runPurpose: pack.runPurpose,
    ...(pack.evaluationMode ? { evaluationMode: pack.evaluationMode } : {}),
    resolvedExecutions: pack.resolvedExecutions,
    resolvedActions: pack.resolvedActions,
  };
}

export function workflowInvocationFrozenResolutionDigest(
  pack: Omit<WorkflowInvocationFrozenResolutionPack, "digest">,
): string {
  return digest(pack);
}

function assertExactKeys(
  actual: Readonly<Record<string, unknown>>,
  expected: readonly string[],
  label: string,
) {
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = [...expected].sort();
  if (canonicalWorkflowJson(actualKeys) !== canonicalWorkflowJson(expectedKeys)) {
    throw new WorkflowInvocationPreparedBuilderError(
      `Frozen ${label} keys do not exactly match the retained workflow steps.`,
    );
  }
}

function assertResolvedAgent(
  step: Extract<WorkflowExecutionVersionSnapshot["executable"]["steps"][number], { kind: "agent" }>,
  resolved: WorkflowResolvedExecutionSnapshot,
  execution: WorkflowExecutionSelection,
) {
  const authorityEffect =
    step.execution.authority.mode === "read_only" ? "read" : step.execution.authority.mode;
  const expectedContextId =
    step.execution.context.kind === "filesystem_context"
      ? step.execution.context.contextId
      : execution.contextId;
  const expectedContextRevision =
    step.execution.context.kind === "filesystem_context"
      ? step.execution.context.revisionId
      : execution.contextRevisionId;
  if (
    !resolved.hostId.trim() ||
    !resolved.providerTransport.trim() ||
    !resolved.providerConfigDigest.trim() ||
    resolved.contextId !== expectedContextId ||
    resolved.providerInstanceId !== execution.providerInstanceId ||
    resolved.runtimeMode !== execution.runtimeMode ||
    (execution.runtimeAdapter !== undefined &&
      resolved.runtimeAdapter !== execution.runtimeAdapter) ||
    (expectedContextRevision !== undefined &&
      resolved.contextRevisionId !== expectedContextRevision) ||
    resolved.profileId !== step.execution.profileId ||
    !sameCapabilities(resolved.capabilityReferences, step.execution.capabilityReferences) ||
    !sameAssets(resolved.skillReferences, step.execution.skillReferences) ||
    !sameAssets(resolved.mcpReferences, step.execution.mcpReferences) ||
    canonicalWorkflowJson(resolved.authority) !== canonicalWorkflowJson(step.execution.authority) ||
    canonicalWorkflowJson(resolved.limits) !== canonicalWorkflowJson(step.execution.limits)
  ) {
    throw new WorkflowInvocationPreparedBuilderError(
      `Frozen agent resolution for ${step.id} does not match its retained execution binding.`,
    );
  }
  if (
    step.execution.authority.mode === "external_write" ||
    step.execution.authority.allowedPaths?.length ||
    step.execution.authority.allowedIntegrationIds?.length ||
    step.execution.limits.maxInputTokens !== undefined ||
    step.execution.limits.maxOutputTokens !== undefined ||
    step.execution.limits.maxCostUsd !== undefined ||
    (step.execution.authority.mode === "workspace_write" &&
      resolved.runtimeMode === "full-access") ||
    (step.execution.authority.mode === "read_only" &&
      (resolved.providerTransport !== "codex-app-server" ||
        resolved.runtimeMode !== "approval-required"))
  ) {
    throw new WorkflowInvocationPreparedBuilderError(
      `Frozen agent resolution for ${step.id} cannot enforce its retained authority.`,
    );
  }
  if (
    step.execution.context.kind === "filesystem_context" &&
    (resolved.contextId !== step.execution.context.contextId ||
      (step.execution.context.revisionId !== undefined &&
        resolved.contextRevisionId !== step.execution.context.revisionId))
  ) {
    throw new WorkflowInvocationPreparedBuilderError(
      `Frozen agent resolution for ${step.id} has a different authored context.`,
    );
  }
  if (
    Boolean(step.execution.profile) !== Boolean(resolved.profile) ||
    (step.execution.profile &&
      (canonicalWorkflowJson(step.execution.profile) !== canonicalWorkflowJson(resolved.profile) ||
        !resolved.profileDigest ||
        !/^[a-f0-9]{64}$/u.test(resolved.profileDigest) ||
        !resolved.model?.trim()))
  ) {
    throw new WorkflowInvocationPreparedBuilderError(
      `Frozen agent resolution for ${step.id} has a different profile snapshot.`,
    );
  }
  const capabilitySnapshots = resolved.capabilities ?? [];
  if (capabilitySnapshots.length !== step.execution.capabilityReferences.length) {
    throw new WorkflowInvocationPreparedBuilderError(
      `Frozen agent resolution for ${step.id} has incomplete capability snapshots.`,
    );
  }
  for (const reference of step.execution.capabilityReferences) {
    const snapshot = capabilitySnapshots.find(
      (candidate) =>
        candidate.capabilityId === reference.capabilityId &&
        candidate.version === reference.version,
    );
    if (!snapshot) {
      throw new WorkflowInvocationPreparedBuilderError(
        `Frozen agent resolution for ${step.id} is missing ${capabilityKey(reference)}.`,
      );
    }
    const { digest: snapshotDigest, ...definition } = snapshot;
    if (
      snapshotDigest !== digest(definition) ||
      !definition.access.authorityModes.includes(authorityEffect) ||
      !definition.access.providerTransports.includes(resolved.providerTransport) ||
      !definition.access.runtimeModes.includes(resolved.runtimeMode)
    ) {
      throw new WorkflowInvocationPreparedBuilderError(
        `Frozen agent capability ${capabilityKey(reference)} failed its exact enforcement check.`,
      );
    }
  }
  const expectedAssets = [
    ...step.execution.skillReferences.map((reference) => ({
      ...reference,
      kind: "skill" as const,
    })),
    ...step.execution.mcpReferences.map((reference) => ({ ...reference, kind: "mcp" as const })),
  ];
  const assetSnapshots = resolved.assets ?? [];
  if (
    assetSnapshots.length !== expectedAssets.length ||
    expectedAssets.some(
      (reference) =>
        !reference.version ||
        !assetSnapshots.some(
          (snapshot) =>
            snapshot.kind === reference.kind &&
            snapshot.id === reference.id &&
            snapshot.version === reference.version &&
            /^[a-f0-9]{64}$/u.test(snapshot.digest),
        ),
    )
  ) {
    throw new WorkflowInvocationPreparedBuilderError(
      `Frozen agent resolution for ${step.id} has incomplete asset snapshots.`,
    );
  }
}

function actionHasRequiredSources(
  executable: WorkflowExecutionVersionSnapshot["executable"],
  step: Extract<
    WorkflowExecutionVersionSnapshot["executable"]["steps"][number],
    { kind: "action" }
  >,
  resolved: WorkflowResolvedActionSnapshot,
) {
  return resolved.capability.inputSources.every((constraint) => {
    const binding = executable.dataBindings.find(
      (candidate) =>
        candidate.target.kind === "step_input" &&
        candidate.target.stepId === step.id &&
        candidate.target.inputId === constraint.inputId,
    );
    if (!binding) {
      return !step.inputPorts.some((port) => port.id === constraint.inputId && port.required);
    }
    if (constraint.source.kind === "workflow_input")
      return binding.source.kind === "workflow_input";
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
}

function assertResolvedAction(
  executable: WorkflowExecutionVersionSnapshot["executable"],
  step: Extract<
    WorkflowExecutionVersionSnapshot["executable"]["steps"][number],
    { kind: "action" }
  >,
  resolved: WorkflowResolvedActionSnapshot,
  pack: WorkflowInvocationFrozenResolutionPack,
) {
  const { digest: capabilityDigest, ...definition } = resolved.capability;
  if (
    resolved.capability.capabilityId !== step.capability.capabilityId ||
    resolved.capability.version !== step.capability.version ||
    capabilityDigest !== digest(definition) ||
    canonicalWorkflowJson(resolved.capability.inputSchema) !==
      canonicalWorkflowJson(portsSchema(step.inputPorts)) ||
    canonicalWorkflowJson(resolved.capability.outputSchema) !==
      canonicalWorkflowJson(portsSchema(step.outputPorts)) ||
    !actionHasRequiredSources(executable, step, resolved) ||
    (executable.policies.defaultRetry?.maxAttempts ?? 1) > resolved.capability.retry.maxAttempts ||
    resolved.runPurpose !== pack.runPurpose ||
    resolved.evaluationMode !== pack.evaluationMode ||
    !resolved.capability.access.runPurposes.includes(pack.runPurpose) ||
    (pack.runPurpose === "evaluation" &&
      (!pack.evaluationMode ||
        !resolved.capability.access.evaluationModes.includes(pack.evaluationMode))) ||
    resolved.context.contextId !== pack.execution.contextId ||
    (pack.execution.contextRevisionId !== undefined &&
      resolved.context.contextRevisionId !== pack.execution.contextRevisionId) ||
    (resolved.capability.access.requiresTrustedContext && !resolved.context.hostId.trim())
  ) {
    throw new WorkflowInvocationPreparedBuilderError(
      `Frozen action resolution for ${step.id} does not match its retained binding.`,
    );
  }
  if (resolved.capability.profile.requirement === "forbidden") {
    if (step.profile || resolved.profile) {
      throw new WorkflowInvocationPreparedBuilderError(
        `Frozen action resolution for ${step.id} carries a forbidden profile.`,
      );
    }
    return;
  }
  if (!step.profile || !resolved.profile) {
    throw new WorkflowInvocationPreparedBuilderError(
      `Frozen action resolution for ${step.id} is missing its required profile.`,
    );
  }
  if (
    canonicalWorkflowJson(resolved.profile.reference) !== canonicalWorkflowJson(step.profile) ||
    resolved.profile.profile.kind !== resolved.capability.profile.kind ||
    resolved.profile.digest !== digest(resolved.profile.profile) ||
    resolved.profile.argvDigest !== digest(resolved.profile.profile.argv) ||
    resolved.profile.sandboxDigest !== digest(resolved.profile.profile.sandbox) ||
    !/^[a-f0-9]{64}$/u.test(resolved.profile.executableDigest)
  ) {
    throw new WorkflowInvocationPreparedBuilderError(
      `Frozen action resolution for ${step.id} failed its exact profile digest check.`,
    );
  }
  if (resolved.profile.profile.sandbox.kind === "docker_container") {
    const container = resolved.profile.container;
    if (
      !container ||
      container.sourceCommitSha !== resolved.context.contextRevisionId ||
      !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(container.sourceTreeSha) ||
      !container.imageDigest.startsWith("sha256:") ||
      [
        container.sourceArchiveSha256,
        container.lockfileSha256,
        container.dependencySnapshotSha256,
      ].some((value) => !/^[a-f0-9]{64}$/u.test(value))
    ) {
      throw new WorkflowInvocationPreparedBuilderError(
        `Frozen action resolution for ${step.id} has invalid container provenance.`,
      );
    }
  } else if (resolved.profile.container) {
    throw new WorkflowInvocationPreparedBuilderError(
      `Frozen action resolution for ${step.id} cannot attach container provenance to a native profile.`,
    );
  }
}

/**
 * Builds a scheduler-compatible pack from root-admitted bytes and actual child
 * inputs. This module performs no provider, profile, capability, or asset lookup.
 */
export function buildWorkflowInvocationPreparedSnapshot(input: {
  request: StartWorkflowExecutionRequest;
  version: WorkflowExecutionVersionSnapshot;
  frozen: WorkflowInvocationFrozenResolutionPack;
}): WorkflowPreparedSnapshot {
  const { request, version, frozen } = input;
  if (
    !version.workflowId.trim() ||
    !Number.isSafeInteger(version.version) ||
    version.version < 1 ||
    !Number.isSafeInteger(version.sourceDraftRevision) ||
    version.sourceDraftRevision < 0
  ) {
    throw new WorkflowInvocationPreparedBuilderError(
      "Retained invocation version has an invalid immutable identity.",
    );
  }
  if (
    frozen.digest !== digest(frozenUnsigned(frozen)) ||
    frozen.versionDigest !== digest(version)
  ) {
    throw new WorkflowInvocationPreparedBuilderError(
      "Frozen invocation resolution pack failed its exact digest check.",
    );
  }
  if (
    request.workflowId !== version.workflowId ||
    request.version !== version.version ||
    canonicalWorkflowJson(request.execution) !== canonicalWorkflowJson(frozen.execution)
  ) {
    throw new WorkflowInvocationPreparedBuilderError(
      "Invocation request does not match the retained version and inherited execution selection.",
    );
  }
  if (
    version.executableSnapshot !== canonicalWorkflowJson(version.executable) ||
    version.digest !== workflowExecutableDigest(version.executable)
  ) {
    throw new WorkflowInvocationPreparedBuilderError(
      "Retained invocation version failed its immutable snapshot check.",
    );
  }
  const inputIssues = validateWorkflowJsonValue(
    portsSchema(version.executable.inputs),
    request.inputs,
    "inputs",
  );
  if (inputIssues.length) {
    throw new WorkflowInvocationPreparedBuilderError(
      `Invocation inputs do not match the retained workflow boundary: ${inputIssues[0]!.message}`,
    );
  }
  const agentSteps = version.executable.steps.filter((step) => step.kind === "agent");
  const actionSteps = version.executable.steps.filter((step) => step.kind === "action");
  assertExactKeys(
    frozen.resolvedExecutions,
    agentSteps.map((step) => step.id),
    "agent resolution",
  );
  assertExactKeys(
    frozen.resolvedActions,
    actionSteps.map((step) => step.id),
    "action resolution",
  );
  for (const step of agentSteps) {
    assertResolvedAgent(step, frozen.resolvedExecutions[step.id]!, frozen.execution);
  }
  for (const step of actionSteps) {
    assertResolvedAction(version.executable, step, frozen.resolvedActions[step.id]!, frozen);
  }
  const prepared = {
    requestDigest: digest(request),
    versionDigest: frozen.versionDigest,
    runPurpose: frozen.runPurpose,
    ...(frozen.evaluationMode ? { evaluationMode: frozen.evaluationMode } : {}),
    resolvedExecutions: frozen.resolvedExecutions,
    resolvedActions: frozen.resolvedActions,
  };
  return { ...prepared, digest: digest(prepared) };
}
