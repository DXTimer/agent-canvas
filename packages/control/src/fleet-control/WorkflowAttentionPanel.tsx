import { useCallback, useEffect, useRef, useState } from "react";
import { WorkflowDecisionForm } from "./WorkflowDecisionForm";
import type { WorkflowAttentionItem } from "@agent-canvas/shared";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { workflowApi } from "../data/client-workflows";
import {
  workflowAttentionAction,
  workflowAttentionReasonLabel,
  workflowAttentionSeverityPresentation,
} from "./workflow-attention-panel-model";
import { WorkflowRecoveryPanel } from "./WorkflowRecoveryPanel";

export type WorkflowAttentionPanelProps = {
  workflowId?: string;
  refreshIntervalMs?: number;
  onOpenSession?: (sessionId: string) => void;
  onItemsChange?: (items: readonly WorkflowAttentionItem[]) => void;
  /** The run already open beside this panel; its items render there, not here. */
  selectedRunId?: string;
  onSelectRun?: (runId: string) => void;
};

export type WorkflowAttentionPanelViewProps = {
  items: readonly WorkflowAttentionItem[];
  isLoading?: boolean;
  loadError?: string;
  actionError?: string;
  pendingItemId?: string;
  canOpenSession?: boolean;
  /** Items for the run open beside the panel, counted but not repeated. */
  hiddenCount?: number;
  onRefresh: () => void;
  onSelectRun?: (runId: string) => void;
  onRespondDecision: (
    itemId: string,
    outcomeId: string,
    response: Record<string, unknown>,
  ) => Promise<unknown>;
  onOpenSession: (sessionId: string) => void;
  onCancelRun: (itemId: string) => void;
};

function errorText(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

function AttentionItemActions({
  item,
  pendingItemId,
  canOpenSession,
  onRespondDecision,
  onOpenSession,
  onCancelRun,
}: {
  item: WorkflowAttentionItem;
  pendingItemId?: string;
  canOpenSession: boolean;
  onRespondDecision: (
    itemId: string,
    outcomeId: string,
    response: Record<string, unknown>,
  ) => Promise<unknown>;
  onOpenSession: (sessionId: string) => void;
  onCancelRun: (itemId: string) => void;
}) {
  const respondAction = workflowAttentionAction(item, "respond_decision");
  const openAction = workflowAttentionAction(item, "open_session");
  const cancelAction = workflowAttentionAction(item, "cancel_run");
  const isPending = pendingItemId === item.id;
  const decisionInput =
    item.requiredInput.kind === "decision_response" && respondAction
      ? item.requiredInput
      : undefined;

  return (
    <VStack gap={2}>
      {decisionInput && (
        <WorkflowDecisionForm
          inputSchema={decisionInput.inputSchema}
          outcomes={decisionInput.outcomes}
          disabled={isPending}
          onRespond={(outcomeId, response) => onRespondDecision(item.id, outcomeId, response)}
        />
      )}
      {(openAction || cancelAction) && (
        <HStack gap={2} wrap="wrap">
          {openAction && (
            <Button
              label="Open executor session"
              variant="secondary"
              isDisabled={isPending || !canOpenSession}
              onClick={() => onOpenSession(openAction.sessionId)}
            />
          )}
          {cancelAction && (
            <Button
              label="Cancel active run"
              variant="destructive"
              isDisabled={isPending}
              isLoading={isPending}
              onClick={() => onCancelRun(item.id)}
            />
          )}
        </HStack>
      )}
    </VStack>
  );
}

export function WorkflowAttentionPanelView({
  items,
  isLoading = false,
  loadError,
  actionError,
  pendingItemId,
  canOpenSession = false,
  hiddenCount = 0,
  onRefresh,
  onSelectRun,
  onRespondDecision,
  onOpenSession,
  onCancelRun,
}: WorkflowAttentionPanelViewProps) {
  return (
    <VStack gap={3}>
      <HStack gap={3} vAlign="center">
        <VStack gap={0.5}>
          <Heading level={2}>Attention</Heading>
          <Text type="supporting" color="secondary">
            {items.length
              ? `${items.length} open workflow ${items.length === 1 ? "item" : "items"}`
              : hiddenCount
                ? "Only the run you have open needs you. Answer it there."
                : "Open workflow decisions and execution boundaries"}
          </Text>
        </VStack>
      </HStack>

      {loadError && (
        <StatusNotice
          source="Workflow attention"
          status="error"
          title="Attention could not be refreshed"
          description={loadError}
        />
      )}
      {actionError && (
        <StatusNotice
          source="Workflow attention"
          status="error"
          title="Attention action failed"
          description={actionError}
        />
      )}

      {isLoading && !items.length ? (
        <EmptyState
          isCompact
          title="Loading workflow attention"
          description="Reading the current queue from workflow-owned source records."
        />
      ) : !items.length && hiddenCount ? null : !items.length ? (
        <EmptyState
          isCompact
          title="No workflow attention needed"
          description="Resolved items disappear from this queue automatically."
        />
      ) : (
        <List hasDividers density="compact" header="Open items">
          {items.map((item) => {
            const severity = workflowAttentionSeverityPresentation(item.severity);
            return (
              <ListItem
                key={item.id}
                label={item.title}
                startContent={<StatusDot variant={severity.variant} label={severity.label} />}
                endContent={
                  <Token label={item.runStatus.replaceAll("_", " ")} color="gray" size="sm" />
                }
                description={
                  <VStack gap={2}>
                    <Text type="supporting" color="secondary">
                      {workflowAttentionReasonLabel(item.reason)}
                    </Text>
                    {item.detail && <Text type="body">{item.detail}</Text>}
                    <AttentionItemActions
                      item={item}
                      pendingItemId={pendingItemId}
                      canOpenSession={canOpenSession}
                      onRespondDecision={onRespondDecision}
                      onOpenSession={onOpenSession}
                      onCancelRun={onCancelRun}
                    />
                    {onSelectRun && (
                      <HStack>
                        <Button
                          label="Open run"
                          variant="secondary"
                          size="sm"
                          onClick={() => onSelectRun(item.runId)}
                        />
                      </HStack>
                    )}
                    <WorkflowRecoveryPanel item={item} onRefreshAttention={onRefresh} />
                  </VStack>
                }
              />
            );
          })}
        </List>
      )}
    </VStack>
  );
}

export function WorkflowAttentionPanel({
  workflowId,
  refreshIntervalMs = 3_000,
  onOpenSession,
  onItemsChange,
  selectedRunId,
  onSelectRun,
}: WorkflowAttentionPanelProps) {
  const [items, setItems] = useState<WorkflowAttentionItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [pendingItemId, setPendingItemId] = useState<string>();
  const refreshSequence = useRef(0);
  const loadedOnce = useRef(false);
  const onItemsChangeRef = useRef(onItemsChange);

  useEffect(() => {
    onItemsChangeRef.current = onItemsChange;
  }, [onItemsChange]);

  const refresh = useCallback(async () => {
    const sequence = ++refreshSequence.current;
    // Background polls stay quiet; only the first read shows loading.
    if (!loadedOnce.current) setIsLoading(true);
    try {
      const response = await workflowApi.workflowAttention({ workflowId });
      if (sequence !== refreshSequence.current) return;
      setItems(response.items);
      loadedOnce.current = true;
      onItemsChangeRef.current?.(response.items);
      setLoadError("");
    } catch (reason) {
      if (sequence === refreshSequence.current) setLoadError(errorText(reason));
    } finally {
      if (sequence === refreshSequence.current) setIsLoading(false);
    }
  }, [workflowId]);

  useEffect(() => {
    void refresh();
    const interval =
      refreshIntervalMs > 0
        ? window.setInterval(() => void refresh(), refreshIntervalMs)
        : undefined;
    return () => {
      refreshSequence.current += 1;
      if (interval !== undefined) window.clearInterval(interval);
    };
  }, [refresh, refreshIntervalMs]);

  const respondDecision = useCallback(
    async (itemId: string, outcomeId: string, response: Record<string, unknown>) => {
      const item = items.find((candidate) => candidate.id === itemId);
      if (!item) return;
      const action = workflowAttentionAction(item, "respond_decision");
      if (!action || item.requiredInput.kind !== "decision_response") return;
      setPendingItemId(itemId);
      setActionError("");
      try {
        await workflowApi.respondExecutionDecision(action.runId, action.decisionId, {
          outcomeId,
          response,
          ...(item.requiredInput.snapshotApproval
            ? {
                expectedRevision: item.requiredInput.snapshotApproval.revision,
                snapshotDigest: item.requiredInput.snapshotApproval.snapshotDigest,
              }
            : {}),
        });
      } catch (reason) {
        setActionError(errorText(reason));
      } finally {
        await refresh();
        setPendingItemId(undefined);
      }
    },
    [items, refresh],
  );

  const cancelRun = useCallback(
    async (itemId: string) => {
      const item = items.find((candidate) => candidate.id === itemId);
      if (!item) return;
      const action = workflowAttentionAction(item, "cancel_run");
      if (!action) return;
      setPendingItemId(itemId);
      setActionError("");
      try {
        await workflowApi.cancelExecution(action.runId, {
          reason: "Cancelled from the workflow attention queue.",
        });
      } catch (reason) {
        setActionError(errorText(reason));
      } finally {
        await refresh();
        setPendingItemId(undefined);
      }
    },
    [items, refresh],
  );

  const scopedItems = workflowId ? items.filter((item) => item.workflowId === workflowId) : items;
  const visibleItems = selectedRunId
    ? scopedItems.filter((item) => item.runId !== selectedRunId)
    : scopedItems;

  return (
    <WorkflowAttentionPanelView
      items={visibleItems}
      isLoading={isLoading}
      loadError={loadError}
      actionError={actionError}
      pendingItemId={pendingItemId}
      canOpenSession={Boolean(onOpenSession)}
      hiddenCount={scopedItems.length - visibleItems.length}
      onRefresh={() => void refresh()}
      onSelectRun={onSelectRun}
      onRespondDecision={respondDecision}
      onOpenSession={(sessionId) => onOpenSession?.(sessionId)}
      onCancelRun={(itemId) => void cancelRun(itemId)}
    />
  );
}
