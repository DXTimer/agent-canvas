import { workflowStateCommitSchema, type WorkflowStateCommit } from "@agent-canvas/shared";
import {
  primitiveDigest,
  WorkflowPrimitiveError,
  type WorkflowPrimitivesStore,
} from "./primitives-store";
import type { WorkflowScriptRuntime, WorkflowScriptResult } from "./script-runtime";

type Claim = NonNullable<ReturnType<WorkflowPrimitivesStore["claimSchedule"]>>;
export function createWorkflowPrimitiveScheduleWorker(input: {
  store: WorkflowPrimitivesStore;
  scripts: WorkflowScriptRuntime;
  ownerId: string;
  onError?: (error: unknown) => void;
}) {
  let ticking = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const executionId = (claim: Claim) =>
    `schedule:${primitiveDigest([claim.workflowId, claim.schedule.id, claim.attempt]).slice(7)}`;
  const actor = { kind: "system" as const, id: input.ownerId };
  const complete = (claim: Claim, outputs: Record<string, unknown>) => {
    const raw = outputs.commit;
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      Object.keys(raw).some((key) => !["writes", "emit", "reason"].includes(key))
    )
      throw new WorkflowPrimitiveError(
        "invalid",
        "Polling scripts must output commit: {writes, emit, reason?}. The worker owns workflow identity and acknowledgements.",
      );
    const commit = workflowStateCommitSchema.parse({
      ...raw,
      workflowId: claim.workflowId,
      idempotencyKey: executionId(claim),
    });
    input.store.completeSchedule(claim, commit, actor);
  };
  const run = async (claim: Claim) => {
    if (claim.schedule.action.kind === "event") {
      const event = claim.schedule.action.event;
      const commit: WorkflowStateCommit = {
        workflowId: claim.workflowId,
        idempotencyKey: executionId(claim),
        writes: [],
        emit: [
          { ...event, eventId: primitiveDigest([event.eventId, claim.schedule.id, claim.attempt]) },
        ],
      };
      input.store.completeSchedule(claim, commit, actor);
      return;
    }
    const renew = setInterval(() => {
      try {
        input.store.renewSchedule(claim.workflowId, claim.schedule.id, claim.fence);
      } catch (error) {
        try {
          input.scripts.cancel(executionId(claim), claim.fence);
        } catch {
          /* Preparation may not have reserved a process yet. */
        }
        input.onError?.(error);
      }
    }, 20_000);
    try {
      const action = claim.schedule.action;
      const result = await input.scripts.execute({
        id: executionId(claim),
        attemptFence: claim.fence,
        schedule: { workflowId: claim.workflowId, id: claim.schedule.id },
        script: action.script,
        environment: action.environment,
        authority: action.authority ?? { mode: "read_only" },
        ...(action.credentials ? { credentials: action.credentials } : {}),
        inputs: {
          ...action.inputs,
          workflow: {
            workflowId: claim.workflowId,
            scheduleId: claim.schedule.id,
            attempt: claim.attempt,
            dueAt: claim.dueAt,
            enabledAt: claim.enabledAt,
          },
          state: input.store
            .listState(claim.workflowId)
            .filter((record) => record.scope === "workflow"),
        },
      });
      if (result.status !== "succeeded" || !result.outputs)
        throw new WorkflowPrimitiveError(
          "unknown",
          result.error ??
            `Polling script ${result.status}; reconcile external effects before resuming.`,
        );
      complete(claim, result.outputs);
    } finally {
      clearInterval(renew);
    }
  };
  const reconcile = () => {
    for (const claim of input.store.pendingSchedules(input.ownerId)) {
      const persisted = input.scripts.inspect(executionId(claim)) as
        | { state: string; result_json?: string }
        | undefined;
      if (persisted?.state === "succeeded" && persisted.result_json) {
        const result = JSON.parse(persisted.result_json) as WorkflowScriptResult;
        if (result.outputs) {
          complete(claim, result.outputs);
          continue;
        }
      }
      input.store.failSchedule(
        claim,
        "Daemon restarted with an unsettled polling attempt. Inspect its execution receipt and reconcile before resuming.",
      );
    }
  };
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      // A bounded drain avoids monopolizing the daemon when many schedules are due.
      for (let count = 0; count < 100; count++) {
        const claim = input.store.claimSchedule(60_000, input.ownerId);
        if (!claim) break;
        try {
          await run(claim);
        } catch (error) {
          input.store.failSchedule(claim, String(error));
          input.onError?.(error);
        }
      }
    } finally {
      ticking = false;
    }
  };
  return {
    tick,
    reconcile,
    start() {
      if (timer) return;
      reconcile();
      timer = setInterval(() => void tick().catch(input.onError ?? (() => undefined)), 1000);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
