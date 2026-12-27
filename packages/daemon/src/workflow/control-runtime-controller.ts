import {
  canonicalWorkflowJson,
  workflowCanonicalDigest,
  workflowExecutionRepeatProjectionIssue,
  type WorkflowControlClosureSnapshot,
  type WorkflowControlLimits,
  type WorkflowExecutionControlProjection,
  type WorkflowExecutionExternalWait,
  type WorkflowExecutionInvocation,
  type WorkflowExecutionRepeat,
  type WorkflowTriggerReceipt,
} from "@agent-canvas/shared";
import {
  type FoldWorkflowRepeatResult,
  type OpenWorkflowExternalWaitInput,
  type OpenWorkflowRepeatInput,
  type WorkflowControlRuntimeStore,
  type WorkflowExternalWaitController,
  type WorkflowInvocationReservationPort,
  type WorkflowRepeatController,
} from "./control-runtime-store";

export class WorkflowControlRuntimeControllerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowControlRuntimeControllerError";
  }
}

export type WorkflowControlRootAuthority = {
  closureDigest: string;
  resolutionDigest: string;
  closure: WorkflowControlClosureSnapshot;
};

export type WorkflowControlInvocationAuthority = {
  /** Called inside the controller-owned transaction and must join that transaction. */
  reserve(
    input: Parameters<WorkflowInvocationReservationPort["reserve"]>[0] & {
      limits: WorkflowControlLimits;
    },
  ): { id: string };
  /** Reads only an exact durable invocation result. */
  readKnownResult: WorkflowInvocationReservationPort["readKnownResult"];
  /** Idempotently starts or reconciles the already-reserved invocation outside a DB transaction. */
  startOrReconcile(
    invocationId: string,
  ): Promise<
    | { status: "pending" }
    | { status: "known"; result: Exclude<FoldWorkflowRepeatResult, { status: "needs_attention" }> }
    | { status: "unknown_completion"; reason: string; observedAt: string }
  >;
  cancel(input: { invocationId: string; reason: string; cancelledAt: string }): Promise<void>;
  /** True only after the invocation layer durably fenced the child and its descendants. */
  isCancellationDurable(invocationId: string): boolean;
  /** Returns the invocation layer's already-validated exact root packs. */
  getRootAuthority(rootRunId: string): WorkflowControlRootAuthority | undefined;
  listProjection(rootRunId: string): readonly WorkflowExecutionInvocation[];
};

export type WorkflowControlReceiptSource = {
  /**
   * Called inside the controller-owned transaction. It must read the same authoritative database
   * snapshot; the runtime store then corroborates every supplied row again.
   */
  list(input: {
    eventCapabilityId: string;
    eventContractVersion: number;
    integrationId: string;
    acceptedThrough: string;
  }): readonly WorkflowTriggerReceipt[];
};

export type WorkflowControlTransactionOwner = {
  run<T>(operation: () => T): T;
};

export type WorkflowControlStepTransition = {
  controllerKind: "repeat" | "external_wait";
  controllerId: string;
  rootRunId: string;
  runId: string;
  stepId: string;
  disposition: "none" | "continue" | "succeed" | "fail" | "needs_attention";
  /** True only when this call durably applied the returned non-none disposition. */
  applied: boolean;
  transitionedAt: string;
  reason?: string;
  childCancellationId?: string;
  outputs?: Readonly<Record<string, unknown>>;
};

export type WorkflowControlStepTransitionSink = {
  /** Called synchronously inside the controller-owned transaction for applied terminal outcomes. */
  apply(transition: WorkflowControlStepTransition): void;
};

type RepeatOpenInput = Omit<OpenWorkflowRepeatInput, "rootClosureDigest" | "rootResolutionDigest">;

function exactClosureDigest(closure: WorkflowControlClosureSnapshot): string {
  const unsigned = {
    version: closure.version,
    root: closure.root,
    versions: closure.versions,
    eventContracts: closure.eventContracts,
    integrations: closure.integrations,
    limits: closure.limits,
  };
  return workflowCanonicalDigest(unsigned);
}

function requirePositiveSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new WorkflowControlRuntimeControllerError(`${name} must be a positive safe integer.`);
  }
  return value;
}

function validateLimits(limits: WorkflowControlLimits): void {
  requirePositiveSafeInteger(limits.maxInvocationDepth, "maxInvocationDepth");
  requirePositiveSafeInteger(limits.maxTotalChildRuns, "maxTotalChildRuns");
  requirePositiveSafeInteger(limits.maxRepeatIterations, "maxRepeatIterations");
  requirePositiveSafeInteger(limits.maxControlTimeoutMs, "maxControlTimeoutMs");
}

function requireCanonicalTimestamp(value: string, name: string): string {
  if (!Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new WorkflowControlRuntimeControllerError(`${name} must be a canonical timestamp.`);
  }
  return value;
}

function validateRootAuthority(rootRunId: string, authority: WorkflowControlRootAuthority): void {
  if (
    !authority.closureDigest.trim() ||
    !authority.resolutionDigest.trim() ||
    authority.closure.version !== 1 ||
    authority.closure.digest !== exactClosureDigest(authority.closure) ||
    !authority.closure.root.workflowId.trim() ||
    !authority.closure.root.digest.trim() ||
    !Number.isSafeInteger(authority.closure.root.version) ||
    authority.closure.root.version < 1
  ) {
    throw new WorkflowControlRuntimeControllerError(
      `Root run ${rootRunId} has invalid sealed control authority.`,
    );
  }
  validateLimits(authority.closure.limits);
}

function repeatProjection(
  repeat: WorkflowRepeatController,
  results: ReturnType<WorkflowControlRuntimeStore["listRepeatResults"]>,
): WorkflowExecutionRepeat {
  const projection: WorkflowExecutionRepeat = {
    runId: repeat.runId,
    stepId: repeat.stepId,
    status: repeat.status,
    startedIterations: repeat.startedIterations,
    completedIterations: repeat.completedIterations,
    maxIterations: repeat.maxIterations,
    iterations: results.map((result) => ({
      iteration: result.iteration,
      invocationId: result.invocationId,
      childRunId: result.childRunId,
      childResultDigest: result.childResultDigest,
      stop:
        result.outcome === "continue" || result.outcome === "matched"
          ? {
              kind: "evaluated" as const,
              valueJson: result.predicateValueJson!,
              valueDigest: result.predicateValueDigest!,
              matched: result.outcome === "matched",
            }
          : {
              kind: "not_evaluated" as const,
              reason:
                result.outcome === "failed"
                  ? ("child_failed" as const)
                  : ("child_cancelled" as const),
            },
      completedAt: result.completedAt,
    })),
    deadlineAt: repeat.deadlineAt,
  };
  const issue = workflowExecutionRepeatProjectionIssue(projection);
  if (issue) {
    throw new WorkflowControlRuntimeControllerError(
      `Repeat ${repeat.id} cannot be projected: ${issue}`,
    );
  }
  return projection;
}

function waitProjection(wait: WorkflowExternalWaitController): WorkflowExecutionExternalWait {
  const base = {
    id: wait.id,
    runId: wait.runId,
    stepId: wait.stepId,
    eventContract: wait.eventContract,
    integrationId: wait.integrationId,
    ingressAuthority: wait.ingressAuthority,
    correlation: wait.correlation,
    applicability: wait.applicability,
    notBeforeAt: wait.notBeforeAt,
    deadlineAt: wait.deadlineAt,
    openedAt: wait.openedAt,
  };
  if (wait.status === "open") return { ...base, status: wait.status };
  if (wait.status === "matched") {
    return {
      ...base,
      status: wait.status,
      matchedReceiptId: wait.matchedReceiptId,
      matchedFactId: wait.matchedFactId,
      matchedFactDigest: wait.matchedFactDigest,
      matchedObservedAt: wait.matchedObservedAt,
      matchedAcceptedAt: wait.matchedAcceptedAt,
      resolvedAt: wait.resolvedAt,
    };
  }
  return { ...base, status: wait.status, resolvedAt: wait.resolvedAt };
}

function repeatTransition(
  repeat: WorkflowRepeatController,
  disposition: WorkflowControlStepTransition["disposition"],
  applied: boolean,
  extras: Pick<WorkflowControlStepTransition, "childCancellationId" | "outputs"> = {},
): WorkflowControlStepTransition {
  return {
    controllerKind: "repeat",
    controllerId: repeat.id,
    rootRunId: repeat.rootRunId,
    runId: repeat.runId,
    stepId: repeat.stepId,
    disposition,
    applied,
    transitionedAt: repeat.updatedAt,
    ...(repeat.terminalReason ? { reason: repeat.terminalReason } : {}),
    ...(extras.childCancellationId ? { childCancellationId: extras.childCancellationId } : {}),
    ...(extras.outputs ? { outputs: extras.outputs } : {}),
  };
}

function waitTransition(
  wait: WorkflowExternalWaitController,
  disposition: WorkflowControlStepTransition["disposition"],
  applied: boolean,
): WorkflowControlStepTransition {
  return {
    controllerKind: "external_wait",
    controllerId: wait.id,
    rootRunId: wait.rootRunId,
    runId: wait.runId,
    stepId: wait.stepId,
    disposition,
    applied,
    transitionedAt: wait.updatedAt,
    ...(wait.terminalReason ? { reason: wait.terminalReason } : {}),
    ...(disposition === "succeed" && wait.status === "matched" ? { outputs: wait.output } : {}),
  };
}

export function createWorkflowControlRuntimeController(input: {
  store: WorkflowControlRuntimeStore;
  transactions: WorkflowControlTransactionOwner;
  invocations: WorkflowControlInvocationAuthority;
  receipts: WorkflowControlReceiptSource;
  transitionSink?: WorkflowControlStepTransitionSink;
  now: () => string;
}) {
  const commitTerminalTransition = (
    transition: WorkflowControlStepTransition,
  ): WorkflowControlStepTransition => {
    if (
      transition.applied &&
      transition.disposition !== "none" &&
      transition.disposition !== "continue"
    ) {
      input.transitionSink?.apply(transition);
    }
    return transition;
  };
  const rootAuthority = (rootRunId: string): WorkflowControlRootAuthority => {
    const authority = input.invocations.getRootAuthority(rootRunId);
    if (!authority) {
      throw new WorkflowControlRuntimeControllerError(
        `Root run ${rootRunId} has no sealed control authority.`,
      );
    }
    validateRootAuthority(rootRunId, authority);
    return authority;
  };

  const reservationPort = (
    rootRunId: string,
    authority: WorkflowControlRootAuthority,
  ): WorkflowInvocationReservationPort => ({
    reserve(reservation) {
      if (
        reservation.rootRunId !== rootRunId ||
        reservation.rootClosureDigest !== authority.closureDigest ||
        reservation.rootResolutionDigest !== authority.resolutionDigest
      ) {
        throw new WorkflowControlRuntimeControllerError(
          `Repeat reservation for ${reservation.parentRunId}/${reservation.parentStepId} escaped its sealed root authority.`,
        );
      }
      return input.invocations.reserve({
        ...reservation,
        limits: authority.closure.limits,
      });
    },
    readKnownResult: (invocationId) => input.invocations.readKnownResult(invocationId),
  });

  const successfulRepeatOutputs = (
    repeat: WorkflowRepeatController,
    disposition: WorkflowControlStepTransition["disposition"],
    result: Exclude<FoldWorkflowRepeatResult, { status: "needs_attention" }>,
  ): Readonly<Record<string, unknown>> | undefined => {
    if (disposition !== "succeed") return undefined;
    if (result.status !== "succeeded") {
      throw new WorkflowControlRuntimeControllerError(
        `Repeat ${repeat.id} succeeded without a successful child result.`,
      );
    }
    const outputs = Object.fromEntries(
      repeat.outputBindings.map((binding) => [
        binding.stepOutputId,
        structuredClone(result.outputs[binding.workflowOutputId]),
      ]),
    );
    if (workflowCanonicalDigest(outputs) !== repeat.outputDigest) {
      throw new WorkflowControlRuntimeControllerError(
        `Repeat ${repeat.id} projected output bytes do not match its durable result digest.`,
      );
    }
    return outputs;
  };

  const validateControlBounds = (
    authority: WorkflowControlRootAuthority,
    control: { timeoutMs: number; rootMaxDurationMs?: number },
  ) => {
    const timeoutMs = requirePositiveSafeInteger(control.timeoutMs, "timeoutMs");
    if (timeoutMs > authority.closure.limits.maxControlTimeoutMs) {
      throw new WorkflowControlRuntimeControllerError(
        `Control timeout ${timeoutMs} exceeds the sealed root limit ${authority.closure.limits.maxControlTimeoutMs}.`,
      );
    }
    if (control.rootMaxDurationMs !== undefined) {
      requirePositiveSafeInteger(control.rootMaxDurationMs, "rootMaxDurationMs");
    }
  };

  const assertWaitAuthority = (
    authority: WorkflowControlRootAuthority,
    wait: OpenWorkflowExternalWaitInput,
  ) => {
    const applicability = wait.applicability;
    const contract = authority.closure.eventContracts.find(
      (candidate) =>
        candidate.capabilityId === wait.eventContract.capabilityId &&
        candidate.version === wait.eventContract.version,
    );
    const integration = authority.closure.integrations.find(
      (candidate) => candidate.integrationId === wait.integrationId,
    );
    const contextBinding =
      integration && applicability.kind === "context_revision"
        ? integration.contextBindings.find(
            (candidate) =>
              candidate.eventContract.capabilityId === wait.eventContract.capabilityId &&
              candidate.eventContract.version === wait.eventContract.version &&
              candidate.eventContextFieldId === applicability.eventContextFieldId &&
              candidate.eventRevisionFieldId === applicability.eventRevisionFieldId &&
              candidate.eventContextId === applicability.eventContextId &&
              candidate.localContextId === applicability.contextId &&
              candidate.revisionNamespace === applicability.revisionNamespace,
          )
        : undefined;
    if (
      !contract ||
      !integration ||
      integration.definitionId !== wait.ingressAuthority.definitionId ||
      integration.definitionVersion !== wait.ingressAuthority.definitionVersion ||
      integration.bindingDigest !== wait.ingressAuthority.bindingDigest ||
      !integration.eventContracts.some(
        (candidate) =>
          candidate.capabilityId === wait.eventContract.capabilityId &&
          candidate.version === wait.eventContract.version,
      ) ||
      (applicability.kind === "context_revision" && !contextBinding)
    ) {
      throw new WorkflowControlRuntimeControllerError(
        `External wait ${wait.runId}/${wait.stepId} escaped its sealed ingress authority.`,
      );
    }
  };

  const receiptsFor = (
    wait: {
      eventContract: { capabilityId: string; version: number };
      integrationId: string;
    },
    acceptedThrough: string,
  ) =>
    input.receipts.list({
      eventCapabilityId: wait.eventContract.capabilityId,
      eventContractVersion: wait.eventContract.version,
      integrationId: wait.integrationId,
      acceptedThrough,
    });

  const childCancellationTarget = (repeat: WorkflowRepeatController): string | undefined =>
    repeat.resumeState === "eligible" &&
    repeat.activeInvocationId &&
    (repeat.status === "cancelled" ||
      repeat.status === "timed_out" ||
      (repeat.status === "needs_attention" && repeat.terminalReason === "control_timeout"))
      ? repeat.activeInvocationId
      : undefined;

  const pendingChildCancellation = (repeat: WorkflowRepeatController): string | undefined => {
    const invocationId = childCancellationTarget(repeat);
    return invocationId &&
      !input.invocations.readKnownResult(invocationId) &&
      !input.invocations.isCancellationDurable(invocationId)
      ? invocationId
      : undefined;
  };

  const fulfillChildCancellation = async (inputCancellation: {
    repeat: WorkflowRepeatController;
    reason: string;
    cancelledAt: string;
  }): Promise<WorkflowRepeatController> => {
    const invocationId = childCancellationTarget(inputCancellation.repeat);
    if (!invocationId) return inputCancellation.repeat;
    if (
      input.invocations.readKnownResult(invocationId) ||
      input.invocations.isCancellationDurable(invocationId)
    ) {
      return inputCancellation.repeat;
    }
    await input.invocations.cancel({
      invocationId,
      reason: inputCancellation.reason,
      cancelledAt: inputCancellation.cancelledAt,
    });
    if (!input.invocations.isCancellationDurable(invocationId)) {
      throw new WorkflowControlRuntimeControllerError(
        `Invocation ${invocationId} cancellation was not durably acknowledged.`,
      );
    }
    return inputCancellation.repeat;
  };

  const decideKnownRepeatResultInTransaction = (decision: {
    id: string;
    invocationId: string;
    result: Exclude<FoldWorkflowRepeatResult, { status: "needs_attention" }>;
    invocations: WorkflowInvocationReservationPort;
  }) => {
    const repeat = input.store.getRepeat(decision.id);
    if (!repeat) {
      throw new WorkflowControlRuntimeControllerError(`Unknown repeat controller ${decision.id}.`);
    }
    const durable = decision.invocations.readKnownResult(decision.invocationId);
    if (!durable || canonicalWorkflowJson(durable) !== canonicalWorkflowJson(decision.result)) {
      throw new WorkflowControlRuntimeControllerError(
        `Invocation ${decision.invocationId} result does not match its durable invocation record.`,
      );
    }
    const completedAt = requireCanonicalTimestamp(decision.result.completedAt, "completedAt");
    if (Date.parse(completedAt) > Date.parse(repeat.deadlineAt)) {
      return {
        kind: "expired" as const,
        expired: input.store.expireRepeat({ id: decision.id, at: completedAt }),
      };
    }
    return {
      kind: "folded" as const,
      folded: input.store.foldIterationResult({
        id: decision.id,
        invocationId: decision.invocationId,
        result: decision.result,
        invocations: decision.invocations,
      }),
    };
  };

  const reconcileRepeat = async (id: string): Promise<WorkflowControlStepTransition> => {
    let repeat = input.store.getRepeat(id);
    if (!repeat) {
      throw new WorkflowControlRuntimeControllerError(`Unknown repeat controller ${id}.`);
    }
    const authority = rootAuthority(repeat.rootRunId);
    const invocations = reservationPort(repeat.rootRunId, authority);
    const checkedAt = requireCanonicalTimestamp(input.now(), "now");
    const durableDecision = input.transactions.run(() => {
      const current = input.store.getRepeat(id);
      if (!current) {
        throw new WorkflowControlRuntimeControllerError(`Unknown repeat controller ${id}.`);
      }
      const cancellationId = pendingChildCancellation(current);
      if (cancellationId) {
        return { kind: "cancel_child" as const, repeat: current, cancellationId };
      }
      if (
        current.activeInvocationId &&
        current.resumeState === "eligible" &&
        (current.status === "running" ||
          (current.status === "needs_attention" &&
            current.terminalReason === "child_unknown_completion"))
      ) {
        const known = invocations.readKnownResult(current.activeInvocationId);
        if (known) {
          const decided = decideKnownRepeatResultInTransaction({
            id,
            invocationId: current.activeInvocationId,
            result: known,
            invocations,
          });
          if (decided.kind === "folded") {
            const outputs = successfulRepeatOutputs(
              decided.folded.repeat,
              decided.folded.disposition,
              known,
            );
            return {
              kind: "folded" as const,
              folded: decided.folded,
              transition: commitTerminalTransition(
                repeatTransition(
                  decided.folded.repeat,
                  decided.folded.disposition,
                  decided.folded.applied,
                  { outputs },
                ),
              ),
            };
          }
          return {
            kind: "expired" as const,
            expired: decided.expired,
            transition: commitTerminalTransition(
              repeatTransition(
                decided.expired.repeat,
                decided.expired.disposition,
                decided.expired.applied,
                { childCancellationId: decided.expired.childCancellationId },
              ),
            ),
          };
        }
      }
      const expired = input.store.expireRepeat({ id, at: checkedAt });
      return expired.applied
        ? {
            kind: "expired" as const,
            expired,
            transition: commitTerminalTransition(
              repeatTransition(expired.repeat, expired.disposition, true, {
                childCancellationId: expired.childCancellationId,
              }),
            ),
          }
        : { kind: "current" as const, repeat: expired.repeat };
    });
    if (durableDecision.kind === "cancel_child") {
      repeat = await fulfillChildCancellation({
        repeat: durableDecision.repeat,
        reason:
          durableDecision.repeat.terminalReason ??
          "Repeat controller requires descendant cancellation.",
        cancelledAt: checkedAt,
      });
      return repeatTransition(repeat, "none", false, {
        childCancellationId: durableDecision.cancellationId,
      });
    }
    if (durableDecision.kind === "folded") {
      return durableDecision.transition;
    }
    if (durableDecision.kind === "expired") {
      const cancellationId = durableDecision.expired.childCancellationId;
      if (cancellationId) {
        await fulfillChildCancellation({
          repeat: durableDecision.expired.repeat,
          reason: "Repeat controller reached its effective deadline.",
          cancelledAt: checkedAt,
        });
      }
      return {
        ...durableDecision.transition,
        ...(cancellationId ? { childCancellationId: cancellationId } : {}),
      };
    }
    repeat = durableDecision.repeat;
    if (
      repeat.resumeState !== "eligible" ||
      !["running", "needs_attention"].includes(repeat.status) ||
      (repeat.status === "needs_attention" && repeat.terminalReason !== "child_unknown_completion")
    ) {
      return repeatTransition(repeat, "none", false);
    }
    let invocationId = repeat.activeInvocationId;
    if (!invocationId && repeat.status === "running") {
      const reserved = input.transactions.run(() =>
        input.store.reserveNextIteration({ id, reservedAt: checkedAt, invocations }),
      );
      repeat = reserved.repeat;
      invocationId = reserved.invocationId;
      if (!invocationId) return repeatTransition(repeat, "none", false);
    }
    if (!invocationId) return repeatTransition(repeat, "none", false);
    const reconciled = await input.invocations.startOrReconcile(invocationId);
    if (reconciled.status === "pending") {
      return repeatTransition(input.store.getRepeat(id)!, "none", false);
    }
    if (reconciled.status === "known") {
      const result = input.transactions.run(() => {
        const decided = decideKnownRepeatResultInTransaction({
          id,
          invocationId,
          result: reconciled.result,
          invocations,
        });
        if (decided.kind === "expired") {
          return {
            decided,
            transition: commitTerminalTransition(
              repeatTransition(
                decided.expired.repeat,
                decided.expired.disposition,
                decided.expired.applied,
                { childCancellationId: decided.expired.childCancellationId },
              ),
            ),
          };
        }
        const outputs = successfulRepeatOutputs(
          decided.folded.repeat,
          decided.folded.disposition,
          reconciled.result,
        );
        return {
          decided,
          transition: commitTerminalTransition(
            repeatTransition(
              decided.folded.repeat,
              decided.folded.disposition,
              decided.folded.applied,
              { outputs },
            ),
          ),
        };
      });
      const decided = result.decided;
      if (decided.kind === "expired") {
        return result.transition;
      }
      return result.transition;
    }
    return input.transactions.run(() => {
      const folded = input.store.foldIterationResult({
        id,
        invocationId,
        result: {
          status: "needs_attention",
          reason: reconciled.reason,
          observedAt: reconciled.observedAt,
        },
        invocations,
      });
      return commitTerminalTransition(
        repeatTransition(folded.repeat, folded.disposition, folded.applied),
      );
    });
  };

  const openRepeat = async (
    definition: RepeatOpenInput,
  ): Promise<WorkflowControlStepTransition> => {
    const authority = rootAuthority(definition.rootRunId);
    validateControlBounds(authority, definition);
    if (definition.maxIterations > authority.closure.limits.maxRepeatIterations) {
      throw new WorkflowControlRuntimeControllerError(
        `Repeat iterations ${definition.maxIterations} exceed the sealed root limit ${authority.closure.limits.maxRepeatIterations}.`,
      );
    }
    const targetRetained = authority.closure.versions.some(
      (candidate) =>
        candidate.reference.workflowId === definition.target.workflowId &&
        candidate.reference.version === definition.target.version &&
        candidate.reference.digest === definition.target.digest,
    );
    if (!targetRetained) {
      throw new WorkflowControlRuntimeControllerError(
        `Repeat ${definition.runId}/${definition.stepId} target is absent from its sealed root closure.`,
      );
    }
    const opened = input.transactions.run(() =>
      input.store.openRepeat({
        ...definition,
        rootClosureDigest: authority.closureDigest,
        rootResolutionDigest: authority.resolutionDigest,
      }),
    );
    return reconcileRepeat(opened.repeat.id);
  };

  const reconcileWait = (id: string): WorkflowControlStepTransition => {
    const wait = input.store.getWait(id);
    if (!wait) {
      throw new WorkflowControlRuntimeControllerError(`Unknown external wait controller ${id}.`);
    }
    rootAuthority(wait.rootRunId);
    const acceptedThrough = requireCanonicalTimestamp(input.now(), "now");
    return input.transactions.run(() => {
      const result = input.store.reconcileExternalWait({
        id,
        receipts: receiptsFor(wait, acceptedThrough),
        at: acceptedThrough,
      });
      return commitTerminalTransition(
        waitTransition(result.wait, result.disposition, result.applied),
      );
    });
  };

  const openExternalWait = (
    definition: OpenWorkflowExternalWaitInput,
  ): WorkflowControlStepTransition => {
    const authority = rootAuthority(definition.rootRunId);
    validateControlBounds(authority, definition);
    assertWaitAuthority(authority, definition);
    const acceptedThrough = requireCanonicalTimestamp(input.now(), "now");
    return input.transactions.run(() => {
      const previous = input.store
        .listWaits(definition.rootRunId)
        .find((wait) => wait.runId === definition.runId && wait.stepId === definition.stepId);
      const opened = input.store.openExternalWaitAndScan({
        wait: definition,
        receipts: receiptsFor(definition, acceptedThrough),
      });
      return commitTerminalTransition(
        waitTransition(
          opened.wait,
          opened.matched ? "succeed" : "none",
          opened.matched && previous?.status !== "matched",
        ),
      );
    });
  };

  const matchDurableReceipt = (
    receipt: WorkflowTriggerReceipt,
  ): readonly WorkflowControlStepTransition[] => {
    for (const wait of input.store.listRecoverableWaits()) {
      if (
        wait.status === "open" &&
        wait.eventContract.capabilityId === receipt.contract.capabilityId &&
        wait.eventContract.version === receipt.contract.version &&
        wait.integrationId === receipt.integrationId
      ) {
        rootAuthority(wait.rootRunId);
      }
    }
    return input.transactions.run(() =>
      input.store
        .matchReceiptAgainstOpenWaits(receipt)
        .map((wait) => commitTerminalTransition(waitTransition(wait, "succeed", true))),
    );
  };

  const reportRepeatInvocationResult = (inputResult: {
    repeatId: string;
    invocationId: string;
    result: Exclude<FoldWorkflowRepeatResult, { status: "needs_attention" }>;
  }): WorkflowControlStepTransition => {
    const repeat = input.store.getRepeat(inputResult.repeatId);
    if (!repeat) {
      throw new WorkflowControlRuntimeControllerError(
        `Unknown repeat controller ${inputResult.repeatId}.`,
      );
    }
    const authority = rootAuthority(repeat.rootRunId);
    const invocations = reservationPort(repeat.rootRunId, authority);
    return input.transactions.run(() => {
      const result = decideKnownRepeatResultInTransaction({
        id: inputResult.repeatId,
        invocationId: inputResult.invocationId,
        result: inputResult.result,
        invocations,
      });
      if (result.kind === "expired") {
        return commitTerminalTransition(
          repeatTransition(
            result.expired.repeat,
            result.expired.disposition,
            result.expired.applied,
            {
              childCancellationId: result.expired.childCancellationId,
            },
          ),
        );
      }
      const outputs = successfulRepeatOutputs(
        result.folded.repeat,
        result.folded.disposition,
        inputResult.result,
      );
      return commitTerminalTransition(
        repeatTransition(result.folded.repeat, result.folded.disposition, result.folded.applied, {
          outputs,
        }),
      );
    });
  };

  const cancelRepeat = async (cancel: {
    id: string;
    reason: string;
  }): Promise<WorkflowControlStepTransition> => {
    const current = input.store.getRepeat(cancel.id);
    if (!current) {
      throw new WorkflowControlRuntimeControllerError(`Unknown repeat controller ${cancel.id}.`);
    }
    rootAuthority(current.rootRunId);
    const cancelledAt = requireCanonicalTimestamp(input.now(), "now");
    const result = input.transactions.run(() => {
      const result = input.store.cancelRepeat({ ...cancel, cancelledAt });
      const transition = commitTerminalTransition(
        repeatTransition(result.repeat, result.applied ? "fail" : "none", result.applied, {
          childCancellationId: result.childCancellationId,
        }),
      );
      return { ...result, transition };
    });
    const cancellationId = result.childCancellationId ?? pendingChildCancellation(result.repeat);
    if (cancellationId) {
      await fulfillChildCancellation({
        repeat: result.repeat,
        reason: cancel.reason,
        cancelledAt,
      });
    }
    return {
      ...result.transition,
      ...(cancellationId ? { childCancellationId: cancellationId } : {}),
    };
  };

  const cancelExternalWait = (cancel: {
    id: string;
    reason: string;
  }): WorkflowControlStepTransition => {
    const current = input.store.getWait(cancel.id);
    if (!current) {
      throw new WorkflowControlRuntimeControllerError(
        `Unknown external wait controller ${cancel.id}.`,
      );
    }
    rootAuthority(current.rootRunId);
    const cancelledAt = requireCanonicalTimestamp(input.now(), "now");
    return input.transactions.run(() => {
      const result = input.store.cancelExternalWait({ ...cancel, cancelledAt });
      return commitTerminalTransition(
        waitTransition(result.wait, result.applied ? "fail" : "none", result.applied),
      );
    });
  };

  const reconcileRoot = async (
    rootRunId: string,
  ): Promise<readonly WorkflowControlStepTransition[]> => {
    rootAuthority(rootRunId);
    const transitions: WorkflowControlStepTransition[] = [];
    const repeats = new Map(
      [
        ...input.store.listRecoverableRepeats(),
        ...input.store.listRepeats().filter(pendingChildCancellation),
      ]
        .filter((candidate) => candidate.rootRunId === rootRunId)
        .map((repeat) => [repeat.id, repeat] as const),
    );
    for (const repeat of repeats.values()) {
      transitions.push(await reconcileRepeat(repeat.id));
    }
    for (const wait of input.store
      .listRecoverableWaits()
      .filter((candidate) => candidate.rootRunId === rootRunId)) {
      transitions.push(reconcileWait(wait.id));
    }
    return transitions.sort(
      (left, right) =>
        left.runId.localeCompare(right.runId) ||
        left.stepId.localeCompare(right.stepId) ||
        left.controllerId.localeCompare(right.controllerId),
    );
  };

  const recoverStartup = async (): Promise<readonly WorkflowControlStepTransition[]> => {
    const rootIds = new Set([
      ...input.store.listRecoverableRepeats().map((repeat) => repeat.rootRunId),
      ...input.store
        .listRepeats()
        .filter(pendingChildCancellation)
        .map((repeat) => repeat.rootRunId),
      ...input.store.listRecoverableWaits().map((wait) => wait.rootRunId),
    ]);
    const transitions: WorkflowControlStepTransition[] = [];
    for (const rootRunId of [...rootIds].sort()) {
      transitions.push(...(await reconcileRoot(rootRunId)));
    }
    return transitions;
  };

  const project = (rootRunId: string): WorkflowExecutionControlProjection => {
    const authority = rootAuthority(rootRunId);
    const repeats = input.store
      .listRepeats(rootRunId)
      .map((repeat) => repeatProjection(repeat, input.store.listRepeatResults(repeat.id)))
      .sort(
        (left, right) =>
          left.runId.localeCompare(right.runId) || left.stepId.localeCompare(right.stepId),
      );
    const waits = input.store
      .listWaits(rootRunId)
      .map(waitProjection)
      .sort(
        (left, right) =>
          left.runId.localeCompare(right.runId) ||
          left.stepId.localeCompare(right.stepId) ||
          left.id.localeCompare(right.id),
      );
    const invocations = [...input.invocations.listProjection(rootRunId)].sort(
      (left, right) =>
        left.parentRunId.localeCompare(right.parentRunId) ||
        left.parentStepId.localeCompare(right.parentStepId) ||
        left.iteration - right.iteration ||
        left.id.localeCompare(right.id),
    );
    return {
      closure: structuredClone(authority.closure),
      invocations,
      repeats,
      waits,
      recoveries: input.store.listRecoverableControllers(rootRunId),
    };
  };

  return {
    openRepeat,
    reconcileRepeat,
    reportRepeatInvocationResult,
    openExternalWait,
    reconcileWait,
    matchDurableReceipt,
    cancelRepeat,
    cancelExternalWait,
    reconcileRoot,
    recoverStartup,
    project,
  };
}

export type WorkflowControlRuntimeController = ReturnType<
  typeof createWorkflowControlRuntimeController
>;
