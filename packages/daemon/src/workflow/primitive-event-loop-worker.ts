import {
  validateWorkflowHandlerResult,
  type WorkflowEventLoopStep,
  type WorkflowVersionReference,
  type WorkflowPrimitiveReceipt,
} from "@agent-canvas/shared";
import {
  primitiveDigest,
  WorkflowPrimitiveError,
  type WorkflowPrimitivesStore,
} from "./primitives-store";
import type { createContentStore } from "../external-data/content-store";

export type WorkflowPrimitiveHandlerExecution = {
  id: string;
  status: "running" | "succeeded" | "failed" | "cancelled" | "needs_attention";
  outputs?: Record<string, unknown>;
  error?: string;
};
/** The host adapter dispatches pinned workflows through the existing invocation machinery. */
export type WorkflowPrimitiveHandlerHost = {
  start(input: {
    id: string;
    rootRunId: string;
    fence: string;
    target: WorkflowVersionReference;
    inputs: Record<string, unknown>;
    timeoutMs: number;
    maxChildRuns: number;
  }): Promise<WorkflowPrimitiveHandlerExecution>;
  inspect(id: string): Promise<WorkflowPrimitiveHandlerExecution | undefined>;
  cancel(id: string, reason: string): Promise<void>;
};
export function createWorkflowPrimitiveEventLoopWorker(input: {
  store: WorkflowPrimitivesStore;
  blobs: Pick<ReturnType<typeof createContentStore>, "putBytes">;
  handlers: WorkflowPrimitiveHandlerHost;
  resolveStep: (runId: string) => WorkflowEventLoopStep | undefined;
  resolveHandlerState?: (
    target: WorkflowVersionReference,
  ) => readonly import("@agent-canvas/shared").WorkflowStateDeclaration[] | undefined;
  now?: () => string;
}) {
  const active = new Set<string>();
  const now = input.now ?? (() => new Date().toISOString());
  const tick = async (runId: string) => {
    if (active.has(runId)) return;
    active.add(runId);
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const instance = input.store.getInstance(runId);
      const step = input.resolveStep(runId);
      if (!instance || instance.phase !== "planning" || !step) return;
      const pending = input.store.inbox(runId);
      let batch:
        | { fence: string; throughSequence: number; events: WorkflowPrimitiveReceipt[] }
        | undefined;
      if (instance.handlerFence)
        batch = {
          fence: instance.handlerFence,
          throughSequence: instance.handlerThroughSequence!,
          events: pending.filter((event) => event.sequence <= instance.handlerThroughSequence!),
        };
      else {
        const type = pending[0]?.type;
        let size = 0;
        for (const event of pending) {
          if (event.type !== type || size >= step.batchSize) break;
          size++;
        }
        if (!size) return;
        batch = input.store.claimHandler(runId, 60_000, size);
      }
      if (!batch) return;
      const handler = step.handlers.find(
        (candidate) => candidate.eventType === batch.events[0]?.type,
      );
      if (
        !handler ||
        batch.events.some((event) => event.type !== handler.eventType || event.diagnostic)
      )
        throw new WorkflowPrimitiveError(
          "invalid",
          "No compatible pinned handler exists for this batch.",
        );
      const id = `handler:${primitiveDigest([runId, step.id, batch.fence, handler.target]).slice(7)}`;
      input.store.reattachHandler(runId, batch.fence, id);
      const reservation = input.store
        .listHandlerAttempts(runId)
        .find((attempt) => attempt.fence === batch.fence)!;
      const remainingMs =
        step.handlerBudget.timeoutMs - (Date.parse(now()) - Date.parse(reservation.started_at));
      const stopExpired = async () => {
        const current = input.store.getInstance(runId);
        if (current?.phase !== "planning" || current.handlerFence !== batch.fence) return;
        input.store.finish(
          runId,
          "failed",
          `Handler ${id} exceeded its execution budget. Reconcile the recorded execution before resuming.`,
        );
        await input.handlers.cancel(id, "Event handler exceeded its execution budget.");
      };
      if (remainingMs <= 0) {
        await stopExpired();
        return;
      }
      deadline = setTimeout(() => {
        void stopExpired().catch(() => undefined);
      }, remainingMs);
      heartbeat = setInterval(() => {
        try {
          input.store.renewHandler(runId, batch.fence);
        } catch {
          void input.handlers
            .cancel(id, "Event handler lost its owning lease.")
            .catch(() => undefined);
        }
      }, 20000);
      let execution = await input.handlers.inspect(id);
      if (!execution) {
        input.store.attachHandlerExecution(runId, batch.fence, id);
        execution = await input.handlers.start({
          id,
          rootRunId: runId,
          fence: batch.fence,
          target: handler.target,
          inputs: {
            [handler.eventsInputId]: batch.events,
            workflowContext: {
              workflowId: instance.workflowId,
              runId,
              key: instance.key,
              processedSequence: instance.processedSequence,
              state: input.store.listState(instance.workflowId, runId),
              artifacts: input.store.listArtifacts(runId),
            },
          },
          timeoutMs: step.handlerBudget.timeoutMs,
          maxChildRuns: step.handlerBudget.maxChildRuns,
        });
      }
      if (execution.status === "running") {
        const attempt = input.store
          .listHandlerAttempts(runId)
          .find((value) => (value as { fence: string }).fence === batch!.fence) as
          | { started_at: string }
          | undefined;
        if (
          attempt &&
          Date.parse(now()) - Date.parse(attempt.started_at) > step.handlerBudget.timeoutMs
        ) {
          await input.handlers.cancel(id, "Event handler exceeded its execution budget.");
          input.store.finish(
            runId,
            "failed",
            `Handler ${id} exceeded its execution budget. Inspect and reconcile that execution before resuming.`,
          );
          return;
        }
        input.store.renewHandler(runId, batch.fence);
        return;
      }
      if (execution.status !== "succeeded") {
        input.store.finish(
          runId,
          execution.status === "cancelled" ? "cancelled" : "failed",
          `Handler ${id} ${execution.status}. Inspect and reconcile that execution before resuming. ${execution.error ?? ""}`.trim(),
        );
        return;
      }
      const { result, complete } = validateWorkflowHandlerResult(
        execution.outputs,
        step,
        input.resolveHandlerState?.(handler.target),
      );
      const artifacts = [];
      for (const artifact of result.artifacts) {
        const blob = await input.blobs.putBytes(
          new TextEncoder().encode(artifact.content),
          artifact.mediaType,
        );
        artifacts.push({
          runId,
          name: artifact.name,
          expectedRevision: artifact.expectedRevision,
          digest: `sha256:${blob.sha256}`,
          blobDigest: blob.sha256,
          mediaType: artifact.mediaType,
        });
      }
      input.store.completeHandler(
        {
          runId,
          fence: batch.fence,
          executionId: id,
          writes: result.writes,
          emit: result.emit,
          artifacts,
          ...(result.approval ? { approval: result.approval } : {}),
          ...(complete ? { continueWith: result.continueWith ?? {} } : {}),
        },
        { kind: "agent", id },
      );
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      if (deadline) clearTimeout(deadline);
      active.delete(runId);
    }
  };
  return { tick };
}
