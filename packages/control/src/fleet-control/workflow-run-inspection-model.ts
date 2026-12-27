import { workflowApi } from "../data/client-workflows";

export type WorkflowChildRunInspection = {
  runId: string;
  detail?: Awaited<ReturnType<typeof workflowApi.executionRun>>;
  issue?: string;
};

/** An explicit run id may belong to a child workflow outside the history filter. */
export async function readWorkflowRunInspection(
  workflowId: string,
  selectedRunId: string | undefined,
  api: Pick<typeof workflowApi, "executionRuns" | "executionRun"> = workflowApi,
) {
  const [history, selected] = await Promise.all([
    api.executionRuns({ workflowId }),
    selectedRunId ? api.executionRun(selectedRunId) : undefined,
  ]);
  if (selectedRunId && selected?.run.id !== selectedRunId) {
    throw new Error("The selected run response did not match the requested run.");
  }
  const activeChildren =
    selected?.run.versionSnapshot.executable.documentSchemaVersion === 3
      ? (selected.run.control?.invocations.filter(
          (item) =>
            item.parentRunId === selectedRunId &&
            ["reserved", "starting", "running", "needs_attention"].includes(item.status),
        ) ?? [])
      : [];
  const childRuns = await Promise.all(
    [...new Set(activeChildren.map((item) => item.childRunId))].map(
      async (runId): Promise<WorkflowChildRunInspection> => {
        try {
          const detail = await api.executionRun(runId);
          if (detail.run.id !== runId)
            throw new Error("The child run response did not match the requested run.");
          return { runId, detail };
        } catch (reason) {
          return { runId, issue: reason instanceof Error ? reason.message : String(reason) };
        }
      },
    ),
  );
  return {
    runs: history.runs,
    selectedRun: selected?.run,
    executorSessions: selected?.executorSessions ?? history.executorSessions,
    childRuns,
  };
}
