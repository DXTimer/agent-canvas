import { useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "@astryxdesign/core/Button";
import { VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { WorkflowRunsView } from "./WorkflowRunsView";
import { workflowApi } from "../data/client-workflows";
import { controlRun, childRun } from "./workflow-control-run.test-fixtures";

// Rendering/interaction fixture only. No runtime or provider acceptance is implied.
const root = controlRun();
root.attempts = childRun().attempts.map((attempt) => ({
  ...attempt,
  id: "attempt-root",
  runId: root.id,
  executorId: "executor-root",
}));
const session = { executorId: "executor-child", sessionId: "session-child", label: "Child author" };
const rootSession = { executorId: "executor-root", sessionId: "session-root" };
let releaseSlow: (() => void) | undefined;
let report: (text: string) => void = () => undefined;
let delayActions = false;
let failReads = false;
let releaseAction: ((fail: boolean) => void) | undefined;
const waitForAction = async () => {
  if (!delayActions) return;
  await new Promise<void>((resolve, reject) => {
    releaseAction = (fail) => (fail ? reject(new Error("Stale child action failed")) : resolve());
  });
};
workflowApi.executionRuns = async () => {
  if (failReads) throw new Error("Fixture refresh failed");
  return { runs: [root], executorSessions: [rootSession] };
};
workflowApi.executionRun = async (id) => {
  if (failReads) throw new Error("Fixture refresh failed");
  if (id === "root-run") return { run: root, executorSessions: [rootSession] };
  if (id === "missing-run") throw new Error("Child reservation has not started");
  if (id === "child-1")
    await new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
  return { run: childRun(id), executorSessions: [session] };
};
workflowApi.respondExecutionDecision = async (runId, decisionId, request) => {
  report(
    `decision:${runId}:${decisionId}:${request.outcomeId}:${JSON.stringify(request.response)}`,
  );
  await waitForAction();
  const run = childRun(runId);
  return {
    run: { ...run, decisions: run.decisions.map((d) => ({ ...d, status: "resolved" as const })) },
    executorSessions: [session],
  };
};
workflowApi.cancelExecution = async (runId) => {
  report(`cancel:${runId}`);
  await waitForAction();
  return { run: { ...childRun(runId), status: "cancelled" }, executorSessions: [session] };
};
function Fixture() {
  const [selected, setSelected] = useState<string | undefined>("root-run");
  const [result, setResult] = useState("");
  report = setResult;
  const select = useCallback((id: string | undefined) => setSelected(id), []);
  return (
    <VStack gap={2}>
      <Button label="Fixture select root" onClick={() => setSelected("root-run")} />
      <Button label="Fixture select missing" onClick={() => setSelected("missing-run")} />
      <Button label="Fixture release slow child" onClick={() => releaseSlow?.()} />
      <Button
        label="Fixture delay actions"
        onClick={() => {
          delayActions = true;
        }}
      />
      <Button
        label="Fixture fail reads"
        onClick={() => {
          failReads = true;
        }}
      />
      <Button label="Fixture release action success" onClick={() => releaseAction?.(false)} />
      <Button label="Fixture release action error" onClick={() => releaseAction?.(true)} />
      <Text id="interaction-result">{result}</Text>
      <WorkflowRunsView
        workflowId="root-workflow"
        workflows={[
          {
            id: "root-workflow",
            title: "Root workflow",
            activeVersion: 1,
            createdBy: { kind: "human", id: "tester" },
            createdAt: root.createdAt,
            updatedAt: root.updatedAt,
          },
        ]}
        contexts={[]}
        providerInstances={[]}
        selectedRunId={selected}
        onSelectRun={select}
        onOpenSession={(id) => setResult(`session:${id}`)}
      />
    </VStack>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
