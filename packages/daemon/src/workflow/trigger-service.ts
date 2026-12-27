import type {
  AcceptWorkflowExternalEventResult,
  AuthenticatedWorkflowExternalEvent,
  ResolveWorkflowTriggerRuntimeInput,
  StartWorkflowTriggerRunInput,
  WorkflowExecutionSelection,
} from "@agent-canvas/shared";
import { canonicalWorkflowJson, type WorkflowActor } from "@agent-canvas/shared";
import {
  WorkflowTriggerStoreError,
  workflowTriggerRunProvenance,
  type WorkflowTriggerStore,
} from "./trigger-store";
import type { WorkflowExecutionRunTransactionPrecondition } from "./execution-store";

export type WorkflowTriggerRunIdentity = {
  id: string;
  workflowId: string;
  workflowVersion: number;
  workflowDigest: string;
  inputs: Readonly<Record<string, unknown>>;
  startedBy: WorkflowActor;
  triggerProvenance?: Record<string, unknown>;
};

export type WorkflowTriggerServiceOptions = {
  store: WorkflowTriggerStore;
  resolveRuntimeSelection(
    input: ResolveWorkflowTriggerRuntimeInput,
  ): Promise<WorkflowExecutionSelection>;
  /** Must honor request.runId as an idempotency key. */
  startRun(
    input: StartWorkflowTriggerRunInput,
    transaction: { transactionPrecondition: WorkflowExecutionRunTransactionPrecondition },
  ): Promise<unknown>;
  getRun(runId: string): Promise<WorkflowTriggerRunIdentity | undefined>;
  owner: string;
  maxAttempts?: number;
  baseBackoffMs?: number;
  /** Runs only after the receipt batch and all strict wait matches commit. */
  onMatchedWaits?: (waitIds: readonly string[]) => void;
};

export function createWorkflowTriggerService({
  store,
  resolveRuntimeSelection,
  startRun,
  getRun,
  owner,
  maxAttempts = 5,
  baseBackoffMs = 1_000,
  onMatchedWaits,
}: WorkflowTriggerServiceOptions) {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
    throw new Error("Workflow trigger maxAttempts must be an integer from 1 to 20.");
  }

  const acceptAuthenticatedEvents = (events: readonly AuthenticatedWorkflowExternalEvent[]) => {
    const accepted = store.acceptAuthenticatedEvents(events);
    if (accepted.matchedWaitIds.length) onMatchedWaits?.(accepted.matchedWaitIds);
    return accepted;
  };

  const acceptAuthenticatedEvent = (
    event: AuthenticatedWorkflowExternalEvent,
  ): AcceptWorkflowExternalEventResult => acceptAuthenticatedEvents([event]).results[0]!;

  const processAvailable = async (limit = 20): Promise<number> => {
    const dispatches = store.claimDispatches({ owner, limit });
    for (const dispatch of dispatches) {
      try {
        const receipt = store.getReceipt(dispatch.receiptId);
        if (!receipt) throw new Error(`Missing trigger receipt ${dispatch.receiptId}.`);
        const triggerProvenance = workflowTriggerRunProvenance(dispatch, receipt);
        const matchesReservedRun = (run: WorkflowTriggerRunIdentity) =>
          run.workflowId === dispatch.workflowId &&
          run.workflowVersion === dispatch.workflowVersion &&
          run.workflowDigest === dispatch.workflowDigest &&
          canonicalWorkflowJson(run.inputs) === canonicalWorkflowJson(dispatch.inputs) &&
          canonicalWorkflowJson(run.startedBy) === canonicalWorkflowJson(receipt.actor) &&
          canonicalWorkflowJson(run.triggerProvenance) === canonicalWorkflowJson(triggerProvenance);
        const existing = await getRun(dispatch.runId);
        if (existing) {
          if (!matchesReservedRun(existing)) {
            throw new Error(
              `Reserved run id ${dispatch.runId} does not match its exact trigger provenance.`,
            );
          }
          store.markStarted(dispatch.id, owner, dispatch.attempts);
          store.synchronizeCompleted();
          continue;
        }
        const contract = store.getContract(receipt.contract);
        if (!contract) {
          throw new Error(
            `Event contract ${receipt.contract.capabilityId}@${receipt.contract.version} is no longer installed.`,
          );
        }
        const selection = await resolveRuntimeSelection({
          policy: dispatch.runtimePolicy,
          event: receipt,
          contract,
        });
        const startInput: StartWorkflowTriggerRunInput = {
          runId: dispatch.runId,
          workflowId: dispatch.workflowId,
          version: dispatch.workflowVersion,
          workflowDigest: dispatch.workflowDigest,
          inputs: dispatch.inputs,
          selection,
          dispatchLease: { owner, claimAttempt: dispatch.attempts },
          startedBy: receipt.actor,
          trigger: triggerProvenance,
        };
        await startRun(startInput, {
          transactionPrecondition: store.runStartPrecondition({
            dispatchId: dispatch.id,
            owner,
            claimAttempt: dispatch.attempts,
          }),
        });
        const created = await getRun(dispatch.runId);
        if (!created || !matchesReservedRun(created)) {
          throw new Error(`Trusted start adapter did not persist exact trigger provenance.`);
        }
        store.markStarted(dispatch.id, owner, dispatch.attempts);
        store.synchronizeCompleted();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const exponent = Math.max(0, dispatch.attempts - 1);
        try {
          store.releaseDispatch({
            dispatchId: dispatch.id,
            owner,
            claimAttempt: dispatch.attempts,
            error: message,
            maxAttempts,
            backoffMs: Math.min(baseBackoffMs * 2 ** exponent, 5 * 60_000),
          });
        } catch (releaseError) {
          if (
            !(releaseError instanceof WorkflowTriggerStoreError) ||
            releaseError.code !== "lease_lost"
          ) {
            throw releaseError;
          }
          // Another claim generation now owns recovery. Never abort the batch
          // or launch again from this stale worker.
        }
      }
    }
    return dispatches.length;
  };

  return {
    acceptAuthenticatedEvent,
    acceptAuthenticatedEvents,
    processAvailable,
    synchronizeCompleted: store.synchronizeCompleted,
  };
}

export type WorkflowTriggerService = ReturnType<typeof createWorkflowTriggerService>;
