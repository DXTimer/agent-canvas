import type { GitHubPullRequestRecord } from "@agent-canvas/shared";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { WorkflowsView, type WorkflowsViewProps } from "./WorkflowsView";
import { WorkstreamsView, WORKSTREAMS_NARROW_BREAKPOINT_PX } from "./WorkstreamsView";

type WorkflowWorkspaceViewProps = WorkflowsViewProps & {
  procedureRunId?: string;
  workflowSection?: "procedures";
  onSelectSection: (section: "procedures" | undefined) => void;
  pullRequests: readonly GitHubPullRequestRecord[];
  onSelectProcedureRun: (runId: string | undefined) => void;
};

/**
 * The existing AppShell owns the frame. This header uses its natural height;
 * the remaining space belongs to either workflow authoring or PR readiness.
 * PR readiness keeps its 400px inspector and switches to a single region below
 * its existing 900px region budget, preserving access to human decisions.
 */
export function WorkflowWorkspaceView({
  procedureRunId,
  workflowSection,
  onSelectSection,
  pullRequests,
  onSelectProcedureRun,
  ...workflows
}: WorkflowWorkspaceViewProps) {
  const surface = workflowSection ?? "workflows";
  const isNarrow = useMediaQuery(`(max-width: ${WORKSTREAMS_NARROW_BREAKPOINT_PX}px)`);

  return (
    <VStack height="100%" gap={0}>
      <HStack paddingInline={3}>
        <TabList
          value={surface}
          onChange={(value) => onSelectSection(value === "procedures" ? "procedures" : undefined)}
          hasDivider
        >
          <Tab value="workflows" label="Workflows" />
          <Tab value="procedures" label="PR readiness" />
        </TabList>
      </HStack>
      <StackItem size="fill">
        {surface === "procedures" ? (
          <WorkstreamsView
            pullRequests={pullRequests}
            selectedRunId={procedureRunId}
            onSelectRun={onSelectProcedureRun}
            onOpenSession={workflows.onOpenSession}
            isNarrow={isNarrow}
          />
        ) : (
          <WorkflowsView {...workflows} />
        )}
      </StackItem>
    </VStack>
  );
}
