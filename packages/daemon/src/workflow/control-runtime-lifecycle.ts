import type { WorkflowControlProductionBridge } from "./control-runtime-production";
import type { WorkflowExecutionStore } from "./execution-store";

/** One queue owns daemon control reconciliation across starts, receipts, and timers. */
export function createWorkflowControlRuntimeLifecycle(input: {
  bridge: WorkflowControlProductionBridge;
  runs: Pick<WorkflowExecutionStore, "listControlRecoveryRuns">;
  onBackgroundError: (error: unknown) => void;
}) {
  let tail: Promise<void> = Promise.resolve();
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const queued = tail.then(operation);
    tail = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  };
  const reconcileRoot = (rootRunId: string) => enqueue(() => input.bridge.reconcileRoot(rootRunId));

  const recover = () =>
    enqueue(async () => {
      const runs = input.runs.listControlRecoveryRuns();
      const runsById = new Map(runs.map((run) => [run.id, run]));
      const owesTransition = (
        control: { runId: string; stepId: string; status: string },
        successStatus: "succeeded" | "matched",
      ) => {
        const step = runsById
          .get(control.runId)
          ?.steps.find((step) => step.stepId === control.stepId);
        if (!step || step.status === "cancelled") return false;
        const expected =
          control.status === successStatus
            ? "succeeded"
            : control.status === "needs_attention"
              ? "needs_attention"
              : "failed";
        return step.status !== expected;
      };
      const roots = new Set([
        ...runs
          .filter(
            (run) =>
              run.invocationRoot && !["succeeded", "failed", "cancelled"].includes(run.status),
          )
          .map((run) => run.id),
        ...input.bridge.store
          .listRepeats()
          .filter((repeat) => {
            if (repeat.resumeState !== "eligible") return false;
            if (
              repeat.status === "running" ||
              (repeat.status === "needs_attention" &&
                repeat.terminalReason === "child_unknown_completion")
            )
              return true;
            const childCancellation =
              repeat.activeInvocationId &&
              (repeat.status === "cancelled" ||
                repeat.status === "timed_out" ||
                (repeat.status === "needs_attention" &&
                  repeat.terminalReason === "control_timeout"));
            const owesCancellation =
              childCancellation &&
              !input.bridge.invocationAuthority.readKnownResult(repeat.activeInvocationId!) &&
              !input.bridge.invocationAuthority.isCancellationDurable(repeat.activeInvocationId!);
            return Boolean(owesCancellation) || owesTransition(repeat, "succeeded");
          })
          .map((repeat) => repeat.rootRunId),
        // A matched receipt may have committed before its generic step transition.
        ...input.bridge.store
          .listWaits()
          .filter(
            (wait) =>
              wait.resumeState === "eligible" &&
              (wait.status === "open" || owesTransition(wait, "matched")),
          )
          .map((wait) => wait.rootRunId),
      ]);
      for (const rootRunId of [...roots].sort()) {
        try {
          await input.bridge.reconcileRoot(rootRunId);
        } catch (error) {
          input.onBackgroundError(error);
        }
      }
    });

  return {
    project: input.bridge.project,
    reconcileRoot,
    cancelTree: (cancel: Parameters<WorkflowControlProductionBridge["cancelTree"]>[0]) =>
      enqueue(() => input.bridge.cancelTree(cancel)),
    recover,
    onMatchedWaits(waitIds: readonly string[]) {
      const roots = new Set(
        waitIds.flatMap((id) => {
          const wait = input.bridge.store.getWait(id);
          return wait?.resumeState === "eligible" ? [wait.rootRunId] : [];
        }),
      );
      for (const rootRunId of [...roots].sort()) {
        void reconcileRoot(rootRunId).catch(input.onBackgroundError);
      }
    },
  };
}
