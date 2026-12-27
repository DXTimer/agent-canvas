import { useEffect, useState } from "react";
import type { WorkItem } from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Layout, LayoutContent, LayoutPanel } from "@astryxdesign/core/Layout";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { inspectWork } from "../data/client-work";
import { fleetStore } from "../data/store";
import { WorkContextDetails } from "./WorkContextDetails";
import { MaestroConversation } from "../maestro/MaestroConversation";
import { WorkDetails } from "./WorkDetails";
import { WorkRail } from "./WorkRail";
import { useHostHumanActions } from "./host-human-actions-context";
import {
  WorkflowDecision,
  openWorkflowRunInWorkspace,
  type WorkflowDecisionAction,
} from "./WorkflowDecision";
import { followUpMaestroWork, useWorkInspectRequests } from "./maestro-surface";

const NARROW_WIDTH_PX = 1000;

export function MaestroHome({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const contextId = new URL(window.location.href).searchParams.get("rootContextId");
  return contextId ? (
    <WorkContextDetails key={contextId} contextId={contextId} />
  ) : (
    <MaestroHomeContent onOpenSettings={onOpenSettings} />
  );
}

/**
 * Maestro's home: the conversation where work is asked for and decided, with the
 * work itself beside it. Selecting work (in the rail, or "Task details" on a
 * card in the conversation) swaps the rail for that work's details. Below
 * 1000px the two share the space behind a switch.
 */
function MaestroHomeContent({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const narrow = useMediaQuery(`(max-width: ${NARROW_WIDTH_PX}px)`);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pane, setPane] = useState<"conversation" | "work">("conversation");
  useWorkInspectRequests((id) => {
    setSelectedId(id);
    setPane("work");
  });
  const side = selectedId?.startsWith("workflow-decision:") ? (
    <WorkflowDecisionInspector id={selectedId} onClose={() => setSelectedId(null)} />
  ) : selectedId ? (
    <WorkInspector
      key={selectedId}
      id={selectedId}
      onClose={() => setSelectedId(null)}
      onFollowUp={(task) => {
        followUpMaestroWork(task);
        setPane("conversation");
      }}
    />
  ) : (
    <WorkRail selectedId={selectedId} onSelect={setSelectedId} />
  );
  const conversation = <MaestroConversation onOpenSettings={onOpenSettings} />;
  return (
    // Astryx Layout does not forward data attributes, so the page marker sits on a wrapper.
    <VStack data-root-home height="100%" minHeight={0} gap={0}>
      <Layout
        height="fill"
        content={
          <LayoutContent padding={0} isScrollable={false}>
            {narrow ? (
              <VStack height="100%" gap={0}>
                <HStack padding={2} hAlign="center">
                  <SegmentedControl
                    label="Maestro view"
                    size="sm"
                    value={pane}
                    onChange={(value) => setPane(value as "conversation" | "work")}
                  >
                    <SegmentedControlItem value="conversation" label="Conversation" />
                    <SegmentedControlItem value="work" label="Work" />
                  </SegmentedControl>
                </HStack>
                <StackItem size="fill" style={{ minHeight: 0 }}>
                  {pane === "conversation" ? conversation : side}
                </StackItem>
              </VStack>
            ) : (
              conversation
            )}
          </LayoutContent>
        }
        end={
          narrow ? undefined : (
            <LayoutPanel
              width="calc(var(--spacing-10) * 8.5)"
              padding={0}
              hasDivider
              label={selectedId ? "Work details" : "Work"}
              role="region"
            >
              {side}
            </LayoutPanel>
          )
        }
      />
    </VStack>
  );
}

function WorkflowDecisionInspector({ id, onClose }: { id: string; onClose: () => void }) {
  const { snapshot, disabled, refresh } = useHostHumanActions();
  const action = snapshot?.items.find(
    (item): item is WorkflowDecisionAction => item.id === id && item.kind === "workflow_decision",
  );
  // Remember what was asked so the answered state can still lead to the run.
  const [lastSeen, setLastSeen] = useState<WorkflowDecisionAction>();
  if (action && action !== lastSeen) setLastSeen(action);
  const answered = lastSeen?.id === id ? lastSeen : undefined;
  return (
    <VStack gap={4} padding={5} data-root-work-details>
      <HStack hAlign="end">
        <Button label="Back to work" size="sm" variant="ghost" onClick={onClose} />
      </HStack>
      {action ? (
        <WorkflowDecision action={action} disabled={disabled} refresh={refresh} showHeading />
      ) : (
        <VStack gap={2}>
          <Text color="secondary">
            {answered
              ? `Answered. ${answered.workflow.workflowTitle} continues without you.`
              : "This decision has been answered."}
          </Text>
          {answered && (
            <HStack>
              <Button
                label="Open run"
                size="sm"
                variant="secondary"
                onClick={() =>
                  openWorkflowRunInWorkspace(answered.workflow.workflowId, answered.workflow.runId)
                }
              />
            </HStack>
          )}
        </VStack>
      )}
    </VStack>
  );
}

function WorkInspector({
  id,
  onClose,
  onFollowUp,
}: {
  id: string;
  onClose: () => void;
  onFollowUp: (task: { taskId: string; title: string }) => void;
}) {
  const [item, setItem] = useState<WorkItem | null>(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => fleetStore.subscribeWorkUpdates(() => setRefresh((value) => value + 1)), []);
  useEffect(() => {
    const controller = new AbortController();
    inspectWork(id, controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        setError("");
        setItem(value);
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted)
          setError(failure instanceof Error ? failure.message : "Could not load this work.");
      });
    return () => controller.abort();
  }, [id, refresh]);
  if (error)
    return (
      <VStack gap={3} padding={4}>
        <Banner status="error" title="Could not load this work" description={error} />
        <HStack gap={2}>
          <Button label="Retry" onClick={() => setRefresh((value) => value + 1)} />
          <Button label="Back to work" variant="ghost" onClick={onClose} />
        </HStack>
      </VStack>
    );
  if (!item)
    return (
      <VStack padding={4} gap={3}>
        <Text color="secondary">Loading work details…</Text>
        <HStack>
          <Button label="Back to work" variant="ghost" onClick={onClose} />
        </HStack>
      </VStack>
    );
  const canFollowUp = item.relationship === "delegated" && Boolean(item.session);
  return (
    <VStack gap={0} height="100%" style={{ overflowY: "auto" }}>
      {canFollowUp && (
        <HStack paddingInline={5} style={{ paddingBlockStart: "var(--spacing-4)" }}>
          <Button
            label="Follow up in Maestro"
            variant="primary"
            size="sm"
            onClick={() =>
              onFollowUp({
                taskId: item.session!.id,
                title: item.title,
              })
            }
          />
        </HStack>
      )}
      <WorkDetails item={item} onClose={onClose} onRefresh={setItem} />
    </VStack>
  );
}
