import {
  canonicalWorkflowJson,
  workflowCanonicalDigest,
  type WorkflowActor,
  type WorkflowExecutionRun,
  type WorkflowTriggerReceipt,
} from "@agent-canvas/shared";
import {
  createWorkflowControlRuntimeController,
  type WorkflowControlInvocationAuthority,
  type WorkflowControlRootAuthority,
} from "./control-runtime-controller";
import {
  createWorkflowControlRuntimeStore,
  type WorkflowControlRuntimeDatabase,
} from "./control-runtime-store";
import type { WorkflowExecutionStore } from "./execution-store";
import { workflowInvocationProjection } from "./invocation-execution-controller";
import type { WorkflowInvocationOrchestrator } from "./invocation-orchestrator";
import {
  type WorkflowInvocationReservation,
  type WorkflowInvocationStore,
} from "./invocation-store";
import { inspectWorkflowInvocationStoredAuthority } from "./invocation-orchestrator";

type ProductionDatabase = WorkflowControlRuntimeDatabase & {
  exec(sql: string): unknown;
};

const CONTROL_ACTOR: WorkflowActor = { kind: "system", id: "workflow-control-runtime" };

export class WorkflowControlProductionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowControlProductionError";
  }
}

function parseJson<T>(value: unknown, label: string): T {
  if (typeof value !== "string") {
    throw new WorkflowControlProductionError(`${label} is not durable JSON.`);
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    throw new WorkflowControlProductionError(`${label} is malformed.`);
  }
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value) {
    throw new WorkflowControlProductionError(`${label} is missing.`);
  }
  return value;
}

function integer(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new WorkflowControlProductionError(`${label} is invalid.`);
  }
  return Number(value);
}

function reservationDepth(
  reservation: WorkflowInvocationReservation,
  reservations: readonly WorkflowInvocationReservation[],
): number {
  const byChild = new Map(
    reservations
      .filter((candidate) => candidate.childRunId)
      .map((candidate) => [candidate.childRunId!, candidate]),
  );
  let depth = 1;
  let parentRunId = reservation.parentRunId;
  const seen = new Set<string>();
  while (parentRunId !== reservation.rootRunId) {
    if (seen.has(parentRunId)) {
      throw new WorkflowControlProductionError("Invocation ancestry is cyclic.");
    }
    seen.add(parentRunId);
    const parent = byChild.get(parentRunId);
    if (!parent || parent.rootRunId !== reservation.rootRunId) {
      throw new WorkflowControlProductionError("Invocation ancestry escaped its sealed root.");
    }
    depth += 1;
    parentRunId = parent.parentRunId;
  }
  return depth;
}

export function createWorkflowControlProductionBridge(input: {
  db: ProductionDatabase;
  runs: WorkflowExecutionStore;
  invocations: WorkflowInvocationStore;
  orchestrator: Pick<
    WorkflowInvocationOrchestrator,
    "startOrReconcileReservation" | "reconcile" | "cancelTree"
  >;
  now: () => string;
}) {
  const store = createWorkflowControlRuntimeStore({ db: input.db });
  const transactions = {
    run<T>(operation: () => T): T {
      if (input.db.inTransaction) {
        throw new WorkflowControlProductionError(
          "Control runtime cannot open a nested production transaction.",
        );
      }
      input.db.exec("BEGIN IMMEDIATE");
      try {
        const result = operation();
        input.db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          input.db.exec("ROLLBACK");
        } catch {
          // Preserve the transition failure that caused the rollback.
        }
        throw error;
      }
    },
  };

  const storedAuthority = (rootRunId: string) => {
    const root = input.runs.getRun(rootRunId);
    const packs = input.invocations.getRootPacks(rootRunId);
    if (!root || !packs) {
      throw new WorkflowControlProductionError(
        `Root run ${rootRunId} has incomplete durable control authority.`,
      );
    }
    return { root, packs, authority: inspectWorkflowInvocationStoredAuthority({ root, packs }) };
  };

  const readKnownResult: WorkflowControlInvocationAuthority["readKnownResult"] = (invocationId) => {
    const reservation = input.invocations.get(invocationId);
    if (
      !reservation ||
      !reservation.childRunId ||
      !reservation.completedAt ||
      !["succeeded", "failed", "cancelled"].includes(reservation.status)
    ) {
      return undefined;
    }
    workflowInvocationProjection(reservation, input.runs.getRun(reservation.childRunId));
    if (reservation.status === "cancelled") {
      return {
        status: "cancelled",
        childRunId: reservation.childRunId,
        resultDigest: workflowCanonicalDigest({
          status: reservation.status,
          childRunId: reservation.childRunId,
          completedAt: reservation.completedAt,
          reason: reservation.cancellationReason,
        }),
        outputs: {},
        completedAt: reservation.completedAt,
      };
    }
    if (!reservation.resultJson || !reservation.resultDigest) return undefined;
    const result = parseJson<{ status: "succeeded" | "failed"; outputs: Record<string, unknown> }>(
      reservation.resultJson,
      `Invocation ${invocationId} result`,
    );
    if (result.status !== reservation.status) {
      throw new WorkflowControlProductionError(
        `Invocation ${invocationId} result disagrees with its durable status.`,
      );
    }
    return {
      status: result.status,
      childRunId: reservation.childRunId,
      resultDigest: reservation.resultDigest,
      outputs: result.outputs,
      completedAt: reservation.completedAt,
    };
  };

  const invocationAuthority: WorkflowControlInvocationAuthority = {
    reserve(reservation) {
      if (!input.db.inTransaction) {
        throw new WorkflowControlProductionError(
          "Repeat reservations require the controller's outer transaction.",
        );
      }
      const { root, packs, authority } = storedAuthority(reservation.rootRunId);
      if (
        reservation.rootClosureDigest !== packs.closureDigest ||
        reservation.rootResolutionDigest !== packs.resolutionDigest ||
        canonicalWorkflowJson(reservation.limits) !==
          canonicalWorkflowJson(authority.closure.limits)
      ) {
        throw new WorkflowControlProductionError(
          `Repeat ${reservation.parentRunId}/${reservation.parentStepId} does not match its sealed root limits or packs.`,
        );
      }
      const key = `${reservation.target.workflowId}@${reservation.target.version}:${reservation.target.digest}`;
      const version = authority.versions.get(key);
      const resolution = authority.entries.get(key);
      const parent = input.runs.getRun(reservation.parentRunId);
      const definition = parent?.versionSnapshot.executable.steps.find(
        (step) => step.id === reservation.parentStepId,
      );
      if (
        !version ||
        !resolution ||
        !parent ||
        definition?.kind !== "repeat" ||
        canonicalWorkflowJson(definition.target) !== canonicalWorkflowJson(reservation.target) ||
        root.id !== reservation.rootRunId
      ) {
        throw new WorkflowControlProductionError(
          `Repeat ${reservation.parentRunId}/${reservation.parentStepId} escaped its sealed root resolution.`,
        );
      }
      const prospective = {
        id: "prospective",
        rootRunId: reservation.rootRunId,
        parentRunId: reservation.parentRunId,
        parentStepId: reservation.parentStepId,
        invocationIndex: reservation.invocationIndex,
      } as WorkflowInvocationReservation;
      if (
        reservationDepth(prospective, input.invocations.list(reservation.rootRunId)) >
        authority.closure.limits.maxInvocationDepth
      ) {
        throw new WorkflowControlProductionError(
          `Repeat ${reservation.parentRunId}/${reservation.parentStepId} exceeds the sealed invocation depth.`,
        );
      }
      return input.invocations.reserve({
        rootRunId: reservation.rootRunId,
        parentRunId: reservation.parentRunId,
        parentStepId: reservation.parentStepId,
        invocationIndex: reservation.invocationIndex,
        target: reservation.target,
        inputs: reservation.inputs,
        versionSnapshot: version,
        resolution: {
          resolvedExecutions: resolution.resolvedExecutions,
          resolvedActions: resolution.resolvedActions,
        },
        createdAt: input.now(),
        maxTotalChildRuns: authority.closure.limits.maxTotalChildRuns,
      }).reservation;
    },
    readKnownResult,
    async startOrReconcile(invocationId) {
      const reservation = await input.orchestrator.startOrReconcileReservation(invocationId);
      const known = readKnownResult(invocationId);
      if (known) return { status: "known", result: known };
      const child = reservation.childRunId ? input.runs.getRun(reservation.childRunId) : undefined;
      if (child?.status === "needs_attention") {
        return {
          status: "unknown_completion",
          reason: `Invoked child ${child.id} requires authoritative completion reconciliation.`,
          observedAt: input.now(),
        };
      }
      return { status: "pending" };
    },
    async cancel(cancel) {
      const reservation = input.invocations.get(cancel.invocationId);
      if (!reservation) {
        throw new WorkflowControlProductionError(`Unknown invocation ${cancel.invocationId}.`);
      }
      if (reservation.childRunId && input.runs.getRun(reservation.childRunId)) {
        await input.orchestrator.cancelTree({
          runId: reservation.childRunId,
          reason: cancel.reason,
          actor: CONTROL_ACTOR,
        });
        input.invocations.cancel({
          id: reservation.id,
          reason: cancel.reason,
          cancelledAt: cancel.cancelledAt,
        });
      } else {
        input.invocations.cancel({
          id: reservation.id,
          reason: cancel.reason,
          cancelledAt: cancel.cancelledAt,
        });
      }
    },
    isCancellationDurable(invocationId) {
      const reservation = input.invocations.get(invocationId);
      if (reservation?.status !== "cancelled") return false;
      if (!reservation.childRunId) return true;
      const descendants = new Set<string>([reservation.childRunId]);
      const reservations = input.invocations.list(reservation.rootRunId);
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const candidate of reservations) {
          if (!descendants.has(candidate.parentRunId) || !candidate.childRunId) continue;
          if (!descendants.has(candidate.childRunId)) {
            descendants.add(candidate.childRunId);
            expanded = true;
          }
        }
      }
      const durableRuns = [...descendants].every((runId) =>
        ["succeeded", "failed", "cancelled"].includes(input.runs.getRun(runId)?.status ?? ""),
      );
      const durableReservations = reservations
        .filter((candidate) => descendants.has(candidate.parentRunId))
        .every((candidate) => ["succeeded", "failed", "cancelled"].includes(candidate.status));
      return durableRuns && durableReservations;
    },
    getRootAuthority(rootRunId): WorkflowControlRootAuthority | undefined {
      if (!input.invocations.getRootPacks(rootRunId) || !input.runs.getRun(rootRunId)) {
        return undefined;
      }
      const { packs, authority } = storedAuthority(rootRunId);
      return {
        closureDigest: packs.closureDigest,
        resolutionDigest: packs.resolutionDigest,
        closure: authority.closure,
      };
    },
    listProjection(rootRunId) {
      return input.invocations
        .list(rootRunId)
        .map((reservation) =>
          workflowInvocationProjection(
            reservation,
            reservation.childRunId ? input.runs.getRun(reservation.childRunId) : undefined,
          ),
        );
    },
  };

  const receipts = {
    list(query: {
      eventCapabilityId: string;
      eventContractVersion: number;
      integrationId: string;
      acceptedThrough: string;
    }): readonly WorkflowTriggerReceipt[] {
      if (!input.db.inTransaction) {
        throw new WorkflowControlProductionError(
          "External-wait receipt enumeration escaped its controller transaction.",
        );
      }
      const rows = input.db
        .prepare(
          `SELECT r.*, a.definition_id, a.definition_version, a.binding_digest
           FROM workflow_trigger_receipts r
           JOIN workflow_trigger_receipt_ingress_authority a ON a.receipt_id = r.id
           WHERE r.event_capability_id = ? AND r.event_contract_version = ?
             AND r.integration_id = ? AND r.accepted_at <= ?
             AND a.route_kind = 'wait_eligible'
           ORDER BY r.accepted_at, r.id`,
        )
        .all(
          query.eventCapabilityId,
          query.eventContractVersion,
          query.integrationId,
          query.acceptedThrough,
        ) as Record<string, unknown>[];
      return rows.map((row) => ({
        id: text(row.id, "receipt.id"),
        contract: {
          capabilityId: text(row.event_capability_id, "receipt.event_capability_id"),
          version: integer(row.event_contract_version, "receipt.event_contract_version"),
        },
        integrationId: text(row.integration_id, "receipt.integration_id"),
        ingressAuthority: {
          definitionId: text(row.definition_id, "receipt.definition_id"),
          definitionVersion: integer(row.definition_version, "receipt.definition_version"),
          bindingDigest: text(row.binding_digest, "receipt.binding_digest"),
        },
        factId: text(row.fact_id, "receipt.fact_id"),
        factDigest: text(row.fact_digest, "receipt.fact_digest") as `sha256:${string}`,
        fields: parseJson<Record<string, unknown>>(row.fields_json, "receipt.fields_json"),
        actor: parseJson<WorkflowTriggerReceipt["actor"]>(row.actor_json, "receipt.actor_json"),
        observedAt: text(row.observed_at, "receipt.observed_at"),
        acceptedAt: text(row.accepted_at, "receipt.accepted_at"),
      }));
    },
  };

  const controller = createWorkflowControlRuntimeController({
    store,
    transactions,
    invocations: invocationAuthority,
    receipts,
    transitionSink: {
      apply(transition) {
        input.runs.applyControlStepTransitionInTransaction({
          controllerKind: transition.controllerKind,
          runId: transition.runId,
          stepId: transition.stepId,
          disposition: transition.disposition as "succeed" | "fail" | "needs_attention",
          observedAt: transition.transitionedAt,
          outputs: transition.outputs,
          reason: transition.reason,
        });
      },
    },
    now: input.now,
  });

  const repairTerminalTransitions = (rootRunId: string): void => {
    for (const repeat of store.listRepeats(rootRunId)) {
      if (repeat.status === "running") continue;
      const step = input.runs
        .getRun(repeat.runId)
        ?.steps.find((candidate) => candidate.stepId === repeat.stepId);
      if (!step || step.status === "cancelled") continue;
      const disposition =
        repeat.status === "succeeded"
          ? "succeed"
          : repeat.status === "needs_attention"
            ? "needs_attention"
            : "fail";
      const expectedStepStatus =
        disposition === "succeed"
          ? "succeeded"
          : disposition === "needs_attention"
            ? "needs_attention"
            : "failed";
      if (step.status === expectedStepStatus) continue;
      if (["succeeded", "failed"].includes(step.status)) {
        throw new WorkflowControlProductionError(
          `Repeat ${repeat.id} conflicts with terminal generic step ${step.status}.`,
        );
      }
      let outputs: Readonly<Record<string, unknown>> | undefined;
      if (disposition === "succeed") {
        const known = repeat.finalInvocationId
          ? invocationAuthority.readKnownResult(repeat.finalInvocationId)
          : undefined;
        if (!known || known.status !== "succeeded") {
          throw new WorkflowControlProductionError(
            `Succeeded repeat ${repeat.id} lost its durable final invocation result.`,
          );
        }
        outputs = Object.fromEntries(
          repeat.outputBindings.map((binding) => [
            binding.stepOutputId,
            structuredClone(known.outputs[binding.workflowOutputId]),
          ]),
        );
        if (workflowCanonicalDigest(outputs) !== repeat.outputDigest) {
          throw new WorkflowControlProductionError(
            `Succeeded repeat ${repeat.id} output bytes drifted from its durable digest.`,
          );
        }
      }
      transactions.run(() =>
        input.runs.applyControlStepTransitionInTransaction({
          controllerKind: "repeat",
          runId: repeat.runId,
          stepId: repeat.stepId,
          disposition,
          observedAt: repeat.updatedAt,
          outputs,
          reason: repeat.terminalReason,
        }),
      );
    }
    for (const wait of store.listWaits(rootRunId)) {
      if (wait.status === "open") continue;
      const step = input.runs
        .getRun(wait.runId)
        ?.steps.find((candidate) => candidate.stepId === wait.stepId);
      if (!step || step.status === "cancelled") continue;
      const disposition =
        wait.status === "matched"
          ? "succeed"
          : wait.status === "needs_attention"
            ? "needs_attention"
            : "fail";
      const expectedStepStatus =
        disposition === "succeed"
          ? "succeeded"
          : disposition === "needs_attention"
            ? "needs_attention"
            : "failed";
      if (step.status === expectedStepStatus) continue;
      if (["succeeded", "failed"].includes(step.status)) {
        throw new WorkflowControlProductionError(
          `External wait ${wait.id} conflicts with terminal generic step ${step.status}.`,
        );
      }
      transactions.run(() =>
        input.runs.applyControlStepTransitionInTransaction({
          controllerKind: "external_wait",
          runId: wait.runId,
          stepId: wait.stepId,
          disposition,
          observedAt: wait.updatedAt,
          ...(wait.status === "matched" ? { outputs: wait.output } : {}),
          reason: wait.terminalReason,
        }),
      );
    }
  };

  const treeRuns = (rootRunId: string): WorkflowExecutionRun[] => {
    const ids = new Set<string>([rootRunId]);
    for (const reservation of input.invocations.list(rootRunId)) {
      if (reservation.childRunId) ids.add(reservation.childRunId);
    }
    return [...ids].map((id) => input.runs.getRun(id)).filter(Boolean) as WorkflowExecutionRun[];
  };

  const cancellationTree = (rootRunId: string, runId: string) => {
    const reservations = input.invocations.list(rootRunId);
    const runIds = new Set<string>([runId]);
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const reservation of reservations) {
        if (!runIds.has(reservation.parentRunId) || !reservation.childRunId) continue;
        if (!runIds.has(reservation.childRunId)) {
          runIds.add(reservation.childRunId);
          expanded = true;
        }
      }
    }
    return { reservations, runIds };
  };

  /**
   * The durable half of cancellation is one SQLite transaction across controller rows,
   * invocation reservations, and generic runs. Scheduler cancellation follows the commit:
   * if it fails, the database remains fully fenced and a duplicate call retries only that
   * idempotent external cleanup.
   */
  const cancelTree = async (cancel: {
    runId: string;
    reason: string;
    actor: WorkflowActor;
  }): Promise<WorkflowExecutionRun> => {
    const owner = input.invocations.getByChildRunId(cancel.runId);
    const rootRunId = owner?.rootRunId ?? cancel.runId;
    storedAuthority(rootRunId);
    const cancelledAt = input.now();
    const activeRepeatInvocations = transactions.run(() => {
      const { reservations, runIds } = cancellationTree(rootRunId, cancel.runId);
      if (!input.runs.getRun(cancel.runId)) {
        throw new WorkflowControlProductionError(`Unknown workflow run ${cancel.runId}.`);
      }
      const activeInvocationIds = new Set<string>();
      for (const repeat of store
        .listRepeats(rootRunId)
        .filter((candidate) => runIds.has(candidate.runId))) {
        const result = store.cancelRepeat({
          id: repeat.id,
          reason: cancel.reason,
          cancelledAt,
        });
        if (result.childCancellationId) activeInvocationIds.add(result.childCancellationId);
        if (result.repeat.status === "cancelled" && result.repeat.activeInvocationId) {
          activeInvocationIds.add(result.repeat.activeInvocationId);
        }
      }
      for (const wait of store
        .listWaits(rootRunId)
        .filter((candidate) => runIds.has(candidate.runId))) {
        store.cancelExternalWait({ id: wait.id, reason: cancel.reason, cancelledAt });
      }
      for (const reservation of reservations.filter((candidate) =>
        runIds.has(candidate.parentRunId),
      )) {
        const child = reservation.childRunId
          ? input.runs.getRun(reservation.childRunId)
          : undefined;
        if (child?.status === "succeeded" || child?.status === "failed") {
          input.invocations.reconcileStoredChildOutcome({
            id: reservation.id,
            reconciledAt: cancelledAt,
          });
        }
        input.invocations.cancel({ id: reservation.id, reason: cancel.reason, cancelledAt });
      }
      for (const id of runIds) {
        input.runs.cancelRunInTransaction(id, cancel.reason, cancel.actor, cancelledAt);
      }
      return [...activeInvocationIds];
    });

    for (const invocationId of activeRepeatInvocations) {
      if (
        !invocationAuthority.readKnownResult(invocationId) &&
        !invocationAuthority.isCancellationDurable(invocationId)
      ) {
        throw new WorkflowControlProductionError(
          `Repeat child ${invocationId} cancellation was not durably acknowledged.`,
        );
      }
    }
    await input.orchestrator.cancelTree(cancel);
    return input.runs.getRun(cancel.runId)!;
  };

  const openReadyControls = async (rootRunId: string): Promise<void> => {
    const { root, authority } = storedAuthority(rootRunId);
    for (const run of treeRuns(rootRunId)) {
      for (const step of run.steps) {
        const definition = run.versionSnapshot.executable.steps.find(
          (candidate) => candidate.id === step.stepId,
        );
        if (!definition) continue;
        if (definition.kind === "repeat" && step.status === "waiting_child") {
          await controller.openRepeat({
            rootRunId,
            runId: run.id,
            stepId: step.stepId,
            target: definition.target,
            stepInputs: step.inputs,
            inputBindings: definition.inputBindings,
            outputBindings: definition.outputBindings,
            until: { outputId: definition.until.outputId, value: definition.until.value },
            maxIterations: definition.maxIterations,
            timeoutMs: definition.timeoutMs,
            onExhausted: definition.onExhausted,
            onTimeout: definition.onTimeout,
            rootCreatedAt: root.createdAt,
            openedAt: step.startedAt ?? input.now(),
          });
        }
        if (definition.kind === "external_wait" && step.status === "waiting_external") {
          const integration = authority.closure.integrations.find(
            (candidate) => candidate.integrationId === definition.integrationId,
          );
          if (!integration) {
            throw new WorkflowControlProductionError(
              `External wait ${run.id}/${step.stepId} lost its sealed integration authority.`,
            );
          }
          const contract = authority.closure.eventContracts.find(
            (candidate) =>
              candidate.capabilityId === definition.eventContract.capabilityId &&
              candidate.version === definition.eventContract.version,
          );
          if (!contract) {
            throw new WorkflowControlProductionError(
              `External wait ${run.id}/${step.stepId} lost its sealed event contract.`,
            );
          }
          if (definition.correlation.kind === "subject" && !contract.subjectKeyField) {
            throw new WorkflowControlProductionError(
              `External wait ${run.id}/${step.stepId} has no sealed subject field.`,
            );
          }
          const correlation =
            definition.correlation.kind === "fact"
              ? {
                  kind: "fact" as const,
                  value: text(
                    step.inputs[definition.correlation.factIdInputId],
                    `External wait ${run.id}/${step.stepId} fact correlation`,
                  ),
                }
              : {
                  kind: "subject" as const,
                  value: step.inputs[definition.correlation.subjectInputId] as never,
                  subjectFieldId: text(contract.subjectKeyField, "wait subjectFieldId"),
                };
          const applicability =
            definition.applicability.kind === "immutable_context"
              ? ({ kind: "run" } as const)
              : ({
                  kind: "context_revision" as const,
                  contextId: text(
                    step.inputs[definition.applicability.contextIdInputId],
                    "wait contextId",
                  ),
                  eventContextId: text(
                    step.inputs[definition.applicability.eventContextInputId],
                    "wait eventContextId",
                  ),
                  eventContextFieldId: definition.applicability.eventContextFieldId,
                  revisionId: text(
                    step.inputs[definition.applicability.expectedRevisionInputId],
                    "wait revisionId",
                  ),
                  eventRevisionFieldId: definition.applicability.eventRevisionFieldId,
                  revisionNamespace: definition.applicability.revisionNamespace,
                } as const);
          const dependencyStepId =
            definition.causality.kind === "dependency_completed"
              ? definition.causality.stepId
              : undefined;
          const notBeforeAt = dependencyStepId
            ? text(
                run.steps.find((candidate) => candidate.stepId === dependencyStepId)?.completedAt,
                `External wait ${run.id}/${step.stepId} dependency completion`,
              )
            : run.createdAt;
          controller.openExternalWait({
            rootRunId,
            runId: run.id,
            stepId: step.stepId,
            eventContract: definition.eventContract,
            integrationId: definition.integrationId,
            ingressAuthority: {
              definitionId: integration.definitionId,
              definitionVersion: integration.definitionVersion,
              bindingDigest: integration.bindingDigest,
            },
            predicates: definition.predicates,
            correlation,
            applicability,
            outputBindings: definition.outputBindings,
            timeoutMs: definition.timeoutMs,
            onTimeout: definition.onTimeout,
            notBeforeAt,
            rootCreatedAt: root.createdAt,
            openedAt: step.startedAt ?? input.now(),
          });
        }
      }
    }
  };

  const reconcileRoot = async (rootRunId: string): Promise<WorkflowExecutionRun> => {
    const maxPasses = storedAuthority(rootRunId).authority.closure.limits.maxTotalChildRuns + 2;
    for (let pass = 0; pass < maxPasses; pass += 1) {
      const before = canonicalWorkflowJson({
        runs: treeRuns(rootRunId),
        control: controller.project(rootRunId),
      });
      await input.orchestrator.reconcile(rootRunId);
      repairTerminalTransitions(rootRunId);
      await openReadyControls(rootRunId);
      await controller.reconcileRoot(rootRunId);
      const after = canonicalWorkflowJson({
        runs: treeRuns(rootRunId),
        control: controller.project(rootRunId),
      });
      if (after === before) return input.runs.getRun(rootRunId)!;
    }
    throw new WorkflowControlProductionError(
      `Control root ${rootRunId} exceeded its bounded reconciliation pass count.`,
    );
  };

  return {
    store,
    invocationAuthority,
    controller,
    project: controller.project,
    openReadyControls,
    repairTerminalTransitions,
    reconcileRoot,
    cancelTree,
  };
}

export type WorkflowControlProductionBridge = ReturnType<
  typeof createWorkflowControlProductionBridge
>;
