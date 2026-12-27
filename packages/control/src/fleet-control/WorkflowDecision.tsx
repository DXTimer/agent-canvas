import { useState } from "react";
import type { HostHumanAction } from "@agent-canvas/shared";
import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { workflowApi } from "../data/client-workflows";
import { WorkflowDecisionForm } from "./WorkflowDecisionForm";

export type WorkflowDecisionAction = Extract<HostHumanAction, { kind: "workflow_decision" }>;

/** Open a workflow run in the Workflows view without reloading. */
export function openWorkflowRunInWorkspace(workflowId: string, runId: string) {
  const url = new URL(window.location.href);
  for (const key of [...url.searchParams.keys()])
    if (key !== "canvasId") url.searchParams.delete(key);
  url.searchParams.set("view", "workflows");
  url.searchParams.set("workflowId", workflowId);
  url.searchParams.set("workflowRunId", runId);
  window.history.pushState(null, "", url);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/**
 * A workflow run's decision, answered from Maestro. Workflow decisions used to be
 * visible only inside that workflow's Runs tab; now they wait in Maestro's
 * "needs you" with every other decision.
 */
export function WorkflowDecision({
  action,
  disabled,
  refresh,
  showHeading = false,
}: {
  action: WorkflowDecisionAction;
  disabled?: boolean;
  refresh: () => Promise<void>;
  showHeading?: boolean;
}) {
  const { workflow } = action;
  const [done, setDone] = useState(false);
  return (
    <VStack gap={3} data-root-workflow-decision={workflow.decisionId}>
      {showHeading && (
        <VStack gap={0.5}>
          <Text type="supporting" color="secondary">
            Workflow decision
          </Text>
          <Heading level={2}>{workflow.workflowTitle}</Heading>
        </VStack>
      )}
      {done ? (
        <Text role="status">Decision sent. The run continues.</Text>
      ) : (
        <WorkflowDecisionForm
          question={workflow.question}
          inputSchema={workflow.inputSchema}
          outcomes={workflow.outcomes}
          disabled={disabled}
          onRespond={async (outcomeId, response) => {
            await workflowApi.respondExecutionDecision(workflow.runId, workflow.decisionId, {
              outcomeId,
              response,
            });
            setDone(true);
            await refresh();
          }}
        />
      )}
      <HStack>
        <Button
          label="Open run"
          size="sm"
          variant="ghost"
          onClick={() => openWorkflowRunInWorkspace(workflow.workflowId, workflow.runId)}
        />
      </HStack>
    </VStack>
  );
}
