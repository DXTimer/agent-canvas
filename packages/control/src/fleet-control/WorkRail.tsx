import { useEffect, useState } from "react";
import type { WorkPage, WorkSummary } from "@agent-canvas/shared";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { Badge } from "@astryxdesign/core/Badge";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { RefreshCw } from "lucide-react";
import { loadWork } from "../data/client-work";
import { fleetStore } from "../data/store";
import { toWorkVM } from "../data/view-models.work";
import { useHostHumanActions } from "./host-human-actions-context";
import type { WorkflowDecisionAction } from "./WorkflowDecision";
import { workGroup, workLine, type WorkGroup } from "./work-status";

const DONE_VISIBLE = 5;

const GROUPS: { id: WorkGroup; title: string; dot: "warning" | "accent" | "neutral" }[] = [
  { id: "needs", title: "Needs you", dot: "warning" },
  { id: "running", title: "Running", dot: "accent" },
  { id: "done", title: "Done", dot: "neutral" },
];

/**
 * The work beside the Maestro conversation, grouped by what it asks of you. It
 * replaced a separate "Existing work" page whose rows each carried four status
 * chips (including a constant "Runtime: Unknown"); a row is now a title and one
 * line, and everything else is in the details drawer.
 */
export function WorkRail({
  selectedId,
  onSelect,
}: {
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  // The first page follows live updates; older pages are appended on request.
  const [first, setFirst] = useState<WorkPage | null>(null);
  const [older, setOlder] = useState<WorkPage[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState("");
  const [showAllDone, setShowAllDone] = useState(false);
  useEffect(() => fleetStore.subscribeWorkUpdates(() => setRefresh((value) => value + 1)), []);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    loadWork({ limit: 50 }, controller.signal)
      .then((page) => {
        if (controller.signal.aborted) return;
        setError("");
        setFirst(page);
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted)
          setError(failure instanceof Error ? failure.message : String(failure));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [refresh]);
  const pages = first ? [first, ...older] : [];
  const workflowDecisions = (useHostHumanActions().snapshot?.items ?? []).filter(
    (action): action is WorkflowDecisionAction => action.kind === "workflow_decision",
  );
  const loadOlder = (cursor: string) => {
    setLoadingOlder(true);
    loadWork({ cursor, limit: 50 }, new AbortController().signal)
      .then((page) => setOlder((current) => [...current, page]))
      .catch((failure: unknown) =>
        setError(failure instanceof Error ? failure.message : String(failure)),
      )
      .finally(() => setLoadingOlder(false));
  };
  const seen = new Set<string>();
  const all = pages
    .flatMap((page) => page.items)
    .filter((item) => !seen.has(item.id) && Boolean(seen.add(item.id)));
  // The work list returns one item per record (launch, session),
  // so a single delegated task arrives twice. To a person it is
  // one piece of work: keep one row per task, preferring the session view.
  const rank = { session: 0, launch: 1 } as Record<string, number>;
  const byWork = new Map<string, WorkSummary>();
  for (const item of all) {
    const key = item.session?.id ?? item.latestLaunch?.id ?? item.id;
    const current = byWork.get(key);
    if (!current || (rank[item.kind] ?? 3) < (rank[current.kind] ?? 3)) byWork.set(key, item);
  }
  const items = [...byWork.values()];
  const last = pages.at(-1);
  const grouped = Object.fromEntries(
    GROUPS.map((group) => [group.id, items.filter((item) => workGroup(item) === group.id)]),
  ) as Record<WorkGroup, WorkSummary[]>;
  return (
    <VStack
      height="100%"
      gap={0}
      data-root-work-rail
      style={{ background: "var(--color-background-body)" }}
    >
      <HStack padding={4} gap={2} vAlign="center">
        <VStack gap={0.5}>
          <Heading level={3}>Work</Heading>
          <Text type="supporting" color="secondary">
            Tasks and decisions
          </Text>
        </VStack>
        <StackItem size="fill" />
        <IconButton
          label="Refresh work"
          tooltip="Refresh work"
          icon={<Icon icon={RefreshCw} size="sm" />}
          variant="ghost"
          size="sm"
          isLoading={loading}
          onClick={() => {
            setOlder([]);
            setRefresh((value) => value + 1);
          }}
        />
      </HStack>
      <StackItem size="fill" isScrollable>
        <VStack gap={4} paddingInline={2} style={{ paddingBlockEnd: "var(--spacing-4)" }}>
          {error && (
            <StatusNotice
              source="Maestro work"
              status="error"
              title="Could not load work"
              description={error}
              endContent={
                <Button
                  label="Retry"
                  size="sm"
                  variant="secondary"
                  onClick={() => setRefresh((value) => value + 1)}
                />
              }
            />
          )}
          {!items.length && !workflowDecisions.length && !loading && !error && (
            <EmptyState
              isCompact
              title="No work yet"
              description="Ask Maestro to start something, or start a session. It shows up here."
            />
          )}
          {GROUPS.map((group) => {
            const all = grouped[group.id];
            // Workflow runs waiting for a decision need the person like any task does.
            const decisions = group.id === "needs" ? workflowDecisions : [];
            if (!all.length && !decisions.length) return null;
            const visible = group.id === "done" && !showAllDone ? all.slice(0, DONE_VISIBLE) : all;
            return (
              <VStack key={group.id} gap={1}>
                <List
                  density="compact"
                  hasDividers
                  header={
                    <HStack gap={2} vAlign="center" paddingInline={2} paddingBlock={1}>
                      <StatusDot variant={group.dot} label={group.title} />
                      <Text type="supporting" weight="semibold">
                        {group.title}
                      </Text>
                      <StackItem size="fill" />
                      <Badge label={all.length + decisions.length} />
                    </HStack>
                  }
                >
                  {decisions.map((action) => (
                    <ListItem
                      key={action.id}
                      label={
                        <Text weight="medium" maxLines={2}>
                          {action.workflow.workflowTitle}
                        </Text>
                      }
                      description={
                        <Text
                          type="supporting"
                          color="secondary"
                          maxLines={2}
                        >{`Workflow decision: ${action.workflow.question}`}</Text>
                      }
                      isSelected={action.id === selectedId}
                      onClick={() => onSelect(action.id)}
                    />
                  ))}
                  {visible.map((item) => (
                    <ListItem
                      key={item.id}
                      label={
                        <Text weight="medium" maxLines={2}>
                          {toWorkVM(item).title}
                        </Text>
                      }
                      description={
                        <Text type="supporting" color="secondary" maxLines={2}>
                          {workLine(item)}
                        </Text>
                      }
                      isSelected={item.id === selectedId}
                      onClick={() => onSelect(item.id)}
                    />
                  ))}
                </List>
                {group.id === "done" && all.length > DONE_VISIBLE && (
                  <HStack paddingInline={2}>
                    <Button
                      label={showAllDone ? "Show fewer" : `Show ${all.length - DONE_VISIBLE} more`}
                      size="sm"
                      variant="ghost"
                      onClick={() => setShowAllDone(!showAllDone)}
                    />
                  </HStack>
                )}
              </VStack>
            );
          })}
          {last?.nextCursor && (
            <HStack paddingInline={2}>
              <Button
                label="Load older work"
                size="sm"
                variant="ghost"
                isLoading={loadingOlder}
                onClick={() => loadOlder(last.nextCursor!)}
              />
            </HStack>
          )}
        </VStack>
      </StackItem>
    </VStack>
  );
}
