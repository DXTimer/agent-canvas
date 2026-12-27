import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  RecoverWorkflowExecutionRequest,
  WorkflowAttentionItem,
  WorkflowExecutionRecoveryAction,
  WorkflowExecutionRecoveryEvent,
  WorkflowExecutionRecoveryEventsResponse,
  WorkflowExecutionRecoveryResponse,
  WorkflowExecutionResponse,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { List, ListItem } from "@astryxdesign/core/List";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot, type StatusDotVariant } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { Token, type TokenColor } from "@astryxdesign/core/Token";
import { jsonRequestStatus } from "../data/client-request";
import { workflowRecoveryApi } from "../data/client-workflow-recovery";
import {
  availableWorkflowRecoveryCommands,
  prepareWorkflowRecoveryCommand,
  workflowRecoveryActionLabel,
  workflowRecoveryEventsForItem,
  workflowRecoveryOutcomeLabel,
  workflowRecoveryReasonError,
  workflowRecoveryRequestError,
  workflowRecoveryUnavailableReasonLabel,
  type WorkflowRecoveryCommand,
} from "./workflow-recovery-panel-model";

export type WorkflowRecoveryPanelProps = {
  item: WorkflowAttentionItem;
  initialEvents?: readonly WorkflowExecutionRecoveryEvent[];
  createIdempotencyKey?: () => string;
  readRun?: (runId: string) => Promise<WorkflowExecutionResponse>;
  recoverStep?: (
    runId: string,
    stepId: string,
    request: RecoverWorkflowExecutionRequest,
  ) => Promise<WorkflowExecutionRecoveryResponse>;
  listRecoveryEvents?: (runId: string) => Promise<WorkflowExecutionRecoveryEventsResponse>;
  onRecovered?: (response: WorkflowExecutionRecoveryResponse) => void;
  onRefreshAttention?: () => void | Promise<void>;
};

function errorText(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

function defaultIdempotencyKey() {
  return globalThis.crypto?.randomUUID?.() ?? `workflow-recovery-${Date.now()}`;
}

function failureClassLabel(value: string) {
  return value.replaceAll("_", " ");
}

function outcomePresentation(outcome: WorkflowExecutionRecoveryEvent["outcome"]): {
  dot: StatusDotVariant;
  token: TokenColor;
} {
  if (outcome === "confirmed_succeeded") return { dot: "success", token: "green" };
  if (outcome === "confirmed_failed" || outcome === "failed_by_human") {
    return { dot: "error", token: "red" };
  }
  if (outcome === "still_unknown") return { dot: "warning", token: "yellow" };
  return { dot: "accent", token: "blue" };
}

function recoveryActionDescription(action: WorkflowExecutionRecoveryAction) {
  if (action === "retry") {
    return "Requests a fresh attempt. Dependency recovery is rechecked authoritatively at command time.";
  }
  if (action === "reconcile") {
    return "Asks the registered reconciler for authoritative state. You cannot supply a result or outcome.";
  }
  return "Terminally fails this paused step without asserting whether remote work succeeded.";
}

export function WorkflowRecoveryAudit({
  item,
  events,
  isLoading = false,
  error,
  onRefresh,
}: {
  item: Pick<WorkflowAttentionItem, "runId" | "stepId">;
  events: readonly WorkflowExecutionRecoveryEvent[];
  isLoading?: boolean;
  error?: string;
  onRefresh: () => void;
}) {
  const relevantEvents = workflowRecoveryEventsForItem(item, events);
  return (
    <VStack gap={2}>
      <HStack gap={2} vAlign="center">
        <Heading level={4}>Recovery audit</Heading>
        <StackItem size="fill" />
        <Button
          label="Refresh recovery history"
          variant="secondary"
          size="sm"
          isLoading={isLoading}
          onClick={onRefresh}
        />
      </HStack>
      {error && (
        <Banner
          status="warning"
          title="Recovery history could not be refreshed"
          description={error}
        />
      )}
      {!relevantEvents.length ? (
        <Text type="supporting" color="secondary">
          {isLoading
            ? "Loading immutable recovery events…"
            : "No recovery command has been recorded for this step."}
        </Text>
      ) : (
        <List hasDividers density="compact" header="Immutable recovery events">
          {relevantEvents.map((event) => {
            const presentation = outcomePresentation(event.outcome);
            return (
              <ListItem
                key={event.id}
                label={`${workflowRecoveryActionLabel(event.action)} · ${workflowRecoveryOutcomeLabel(event.outcome)}`}
                startContent={
                  <StatusDot
                    variant={presentation.dot}
                    label={workflowRecoveryOutcomeLabel(event.outcome)}
                  />
                }
                endContent={
                  <Token
                    label={workflowRecoveryOutcomeLabel(event.outcome)}
                    color={presentation.token}
                    size="sm"
                  />
                }
                description={
                  <VStack gap={1}>
                    <Text type="body">{event.reason}</Text>
                    <Text type="supporting" color="secondary">
                      {`Attempt ${event.attempt} · fence ${event.expectedAttemptFence} · effect ${event.effectId}`}
                    </Text>
                    <Text type="supporting" color="secondary">
                      {`${event.actor.kind}:${event.actor.id} · ${event.createdAt}`}
                    </Text>
                    {event.receipt && (
                      <Text type="supporting" color="secondary">
                        {`${event.receipt.kind} receipt · ${event.receipt.source} · ${event.receipt.reference} · ${event.receiptDigest ?? event.receipt.digest}`}
                      </Text>
                    )}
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

export function WorkflowRecoveryPanel({
  item,
  initialEvents,
  createIdempotencyKey = defaultIdempotencyKey,
  readRun = workflowRecoveryApi.executionRun,
  recoverStep = workflowRecoveryApi.recoverStep,
  listRecoveryEvents = workflowRecoveryApi.recoveryEvents,
  onRecovered,
  onRefreshAttention,
}: WorkflowRecoveryPanelProps) {
  const recovery = item.recovery;
  const commands = useMemo(() => availableWorkflowRecoveryCommands(item), [item]);
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [historyError, setHistoryError] = useState<string>();
  const [pendingAction, setPendingAction] = useState<WorkflowExecutionRecoveryAction>();
  const [confirmFail, setConfirmFail] = useState(false);
  const [actionCommitted, setActionCommitted] = useState(false);
  const [committedEvent, setCommittedEvent] = useState<WorkflowExecutionRecoveryEvent>();
  const [idempotencyKey, setIdempotencyKey] = useState(createIdempotencyKey);
  const createIdempotencyKeyRef = useRef(createIdempotencyKey);
  const [events, setEvents] = useState<readonly WorkflowExecutionRecoveryEvent[]>(
    initialEvents ?? [],
  );
  const [isLoadingEvents, setIsLoadingEvents] = useState(initialEvents === undefined);

  useEffect(() => {
    createIdempotencyKeyRef.current = createIdempotencyKey;
  }, [createIdempotencyKey]);

  const refreshEvents = useCallback(async () => {
    setIsLoadingEvents(true);
    setHistoryError(undefined);
    try {
      const response = await listRecoveryEvents(item.runId);
      setEvents(response.events);
    } catch (reasonValue) {
      setHistoryError(errorText(reasonValue));
    } finally {
      setIsLoadingEvents(false);
    }
  }, [item.runId, listRecoveryEvents]);

  useEffect(() => {
    if (initialEvents !== undefined) return;
    void refreshEvents();
  }, [initialEvents, refreshEvents]);

  useEffect(() => {
    setReason("");
    setReasonError(undefined);
    setActionError(undefined);
    setConfirmFail(false);
    setActionCommitted(false);
    setCommittedEvent(undefined);
    setIdempotencyKey(createIdempotencyKeyRef.current());
  }, [item.id]);

  const execute = useCallback(
    async (command: WorkflowRecoveryCommand) => {
      const invalidReason = workflowRecoveryReasonError(reason);
      setReasonError(invalidReason);
      if (invalidReason) return;
      setActionError(undefined);
      setPendingAction(command.action);
      try {
        const current = await readRun(command.runId);
        const prepared = prepareWorkflowRecoveryCommand({
          command,
          currentRun: current.run,
          idempotencyKey,
          reason,
        });
        if (!prepared.ok) {
          if (prepared.kind === "invalid_reason") setReasonError(prepared.error);
          else setActionError(prepared.error);
          if (prepared.kind === "stale") void onRefreshAttention?.();
          return;
        }
        const response = await recoverStep(prepared.runId, prepared.stepId, prepared.request);
        setEvents((currentEvents) => [
          response.event,
          ...currentEvents.filter((event) => event.id !== response.event.id),
        ]);
        setActionCommitted(true);
        setCommittedEvent(response.event);
        setConfirmFail(false);
        setIdempotencyKey(createIdempotencyKey());
        onRecovered?.(response);
        void onRefreshAttention?.();
      } catch (reasonValue) {
        const status = jsonRequestStatus(reasonValue);
        setActionError(workflowRecoveryRequestError(status, errorText(reasonValue)));
        if (status === 409 || status === 422) void onRefreshAttention?.();
      } finally {
        setPendingAction(undefined);
      }
    },
    [
      createIdempotencyKey,
      idempotencyKey,
      onRecovered,
      onRefreshAttention,
      readRun,
      reason,
      recoverStep,
    ],
  );

  if (!recovery) return null;

  const unavailableOptions = recovery.options.filter((option) => !option.available);
  const advertisedAvailableCount = recovery.options.filter((option) => option.available).length;
  const projectionMismatch = advertisedAvailableCount !== commands.length;
  const primaryAction = commands.some((command) => command.action === "reconcile")
    ? "reconcile"
    : commands.some((command) => command.action === "retry")
      ? "retry"
      : undefined;
  const failCommand = commands.find((command) => command.action === "fail");
  const dependency = recovery.failure.dependency;

  return (
    <VStack gap={3}>
      <Divider />
      <HStack gap={2} vAlign="center" wrap="wrap">
        <StatusDot variant="warning" label="Recovery requires an explicit action" />
        <Heading level={3}>Step recovery</Heading>
        <Token label={failureClassLabel(recovery.failure.class)} color="yellow" size="sm" />
      </HStack>

      <Banner
        status={recovery.failure.class === "unknown_completion" ? "warning" : "error"}
        title={recovery.failure.code}
        description={recovery.failure.message}
      />

      <MetadataList columns="multi">
        <MetadataListItem label="Run">{item.runId}</MetadataListItem>
        <MetadataListItem label="Step">{item.stepId}</MetadataListItem>
        <MetadataListItem label="Attempt">{String(item.attempt ?? "Unavailable")}</MetadataListItem>
        <MetadataListItem label="Effect">{item.effectId ?? "Unavailable"}</MetadataListItem>
        <MetadataListItem label="Failure class">
          {failureClassLabel(recovery.failure.class)}
        </MetadataListItem>
        {dependency && (
          <MetadataListItem label="Pinned dependency">
            {`${dependency.kind}:${dependency.id}${dependency.version ? `@${dependency.version}` : ""}${dependency.digest ? ` · ${dependency.digest}` : ""}`}
          </MetadataListItem>
        )}
      </MetadataList>

      {projectionMismatch && (
        <Banner
          status="error"
          title="Recovery controls withheld"
          description="The availability table and fenced action projection do not match. Refresh Attention before acting."
        />
      )}
      {actionError && (
        <Banner status="error" title="Recovery action was not accepted" description={actionError} />
      )}
      {actionCommitted && committedEvent && (
        <Banner
          status={committedEvent.outcome === "still_unknown" ? "warning" : "info"}
          title={workflowRecoveryOutcomeLabel(committedEvent.outcome)}
          description="The daemon recorded an immutable recovery event. Refresh Attention for the current source-owned state."
        />
      )}

      <TextArea
        label="Recovery reason"
        description="Required operator rationale. It is stored in the immutable recovery audit event."
        value={reason}
        onChange={(value) => {
          setReason(value);
          setReasonError(undefined);
        }}
        maxLength={4_000}
        isRequired
        isDisabled={Boolean(pendingAction) || actionCommitted}
        disabledMessage="Wait for Attention to refresh before issuing another recovery command."
        status={reasonError ? { type: "error", message: reasonError } : undefined}
        rows={3}
        width="100%"
      />

      {!commands.length || projectionMismatch ? (
        <Banner
          status="warning"
          title="No recovery command is currently advertised"
          description="The daemon must advertise both an available option and an exact fenced command before a control is shown."
        />
      ) : (
        <VStack gap={2}>
          <Heading level={4}>Available commands</Heading>
          <List hasDividers density="compact" header="Advertised recovery commands">
            {commands.map((command) => (
              <ListItem
                key={command.action}
                label={workflowRecoveryActionLabel(command.action)}
                description={recoveryActionDescription(command.action)}
                endContent={
                  command.action === "fail" ? (
                    <Button
                      label="Fail step"
                      variant="destructive"
                      size="sm"
                      isDisabled={Boolean(pendingAction) || actionCommitted || projectionMismatch}
                      isLoading={pendingAction === "fail"}
                      onClick={() => {
                        const invalidReason = workflowRecoveryReasonError(reason);
                        setReasonError(invalidReason);
                        if (!invalidReason) setConfirmFail(true);
                      }}
                    />
                  ) : (
                    <Button
                      label={workflowRecoveryActionLabel(command.action)}
                      variant={command.action === primaryAction ? "primary" : "secondary"}
                      size="sm"
                      isDisabled={Boolean(pendingAction) || actionCommitted || projectionMismatch}
                      isLoading={pendingAction === command.action}
                      onClick={() => void execute(command)}
                    />
                  )
                }
              />
            ))}
          </List>
        </VStack>
      )}

      {confirmFail && failCommand && (
        <VStack gap={2}>
          <Banner
            status="warning"
            title="Confirm terminal failure"
            description="This fails the paused step and run. It does not claim the remote work succeeded or failed."
          />
          <HStack gap={2} wrap="wrap">
            <Button
              label="Keep paused"
              variant="secondary"
              isDisabled={Boolean(pendingAction)}
              onClick={() => setConfirmFail(false)}
            />
            <Button
              label="Confirm fail step"
              variant="destructive"
              isDisabled={Boolean(pendingAction)}
              isLoading={pendingAction === "fail"}
              onClick={() => void execute(failCommand)}
            />
          </HStack>
        </VStack>
      )}

      {unavailableOptions.length > 0 && (
        <VStack gap={2}>
          <Heading level={4}>Unavailable commands</Heading>
          <List hasDividers density="compact" header="Source-owned recovery limits">
            {unavailableOptions.map((option) => (
              <ListItem
                key={option.action}
                label={workflowRecoveryActionLabel(option.action)}
                description={workflowRecoveryUnavailableReasonLabel(option.reason)}
                endContent={<Token label="Unavailable" color="gray" size="sm" />}
              />
            ))}
          </List>
        </VStack>
      )}

      <WorkflowRecoveryAudit
        item={item}
        events={events}
        isLoading={isLoadingEvents}
        error={historyError}
        onRefresh={() => void refreshEvents()}
      />
    </VStack>
  );
}
