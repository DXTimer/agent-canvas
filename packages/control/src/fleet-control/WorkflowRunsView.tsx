import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { relativeTime } from "../data/view-model-formatters";
import { WorkflowDecisionForm } from "./WorkflowDecisionForm";
import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  WorkflowExecutionRun,
  WorkflowExecutionSessionLink,
  WorkflowPortDefinition,
  WorkflowRecord,
} from "@agent-canvas/shared";
import { runtimeModesForTransport } from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { LayoutPanel } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { workflowApi } from "../data/client-workflows";
import { WorkflowRunInspector } from "./WorkflowRunInspector";
import { WorkflowPrimitivesInspector } from "./WorkflowPrimitivesInspector";
import { parseWorkflowStartInputs, WorkflowStartInputs } from "./WorkflowStartInputs";
import { workflowControlRunSummary } from "./WorkflowControlRunInspector";
import {
  readWorkflowRunInspection,
  type WorkflowChildRunInspection,
} from "./workflow-run-inspection-model";

type WorkflowRunsViewProps = {
  workflowId?: string;
  workflows: readonly WorkflowRecord[];
  contexts: readonly FilesystemContextRecord[];
  providerInstances: readonly ProviderInstanceRecord[];
  activeInputs?: readonly WorkflowPortDefinition[];
  /** When opened from version history, show only runs pinned to that immutable version. */
  pinnedVersion?: number;
  selectedRunId?: string;
  onSelectRun: (runId: string | undefined) => void;
  onOpenSession?: (sessionId: string) => void;
};

function errorText(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

export function WorkflowRunsView({
  workflowId,
  workflows,
  contexts,
  providerInstances,
  activeInputs,
  pinnedVersion,
  selectedRunId,
  onSelectRun,
  onOpenSession,
}: WorkflowRunsViewProps) {
  const [runs, setRuns] = useState<WorkflowExecutionRun[]>([]);
  const [inspectedRun, setInspectedRun] = useState<WorkflowExecutionRun>();
  const [childRuns, setChildRuns] = useState<WorkflowChildRunInspection[]>([]);
  const [loadedScope, setLoadedScope] = useState("");
  const [executorSessions, setExecutorSessions] = useState<WorkflowExecutionSessionLink[]>([]);
  const [providerId, setProviderId] = useState("");
  const [contextId, setContextId] = useState("");
  const [inputText, setInputText] = useState<Readonly<Record<string, string>>>({});
  const [runInputs, setRunInputs] = useState<Record<string, unknown>>();
  const [loading, setLoading] = useState(false);
  const [actionPending, setActionPending] = useState(false);
  const [error, setError] = useState("");

  const enabledProviders = useMemo(
    () => providerInstances.filter((provider) => provider.enabled),
    [providerInstances],
  );
  const selectedProvider = enabledProviders.find((provider) => provider.id === providerId);
  const availableContexts = useMemo(
    () =>
      contexts.filter((context) => !selectedProvider || context.hostId === selectedProvider.hostId),
    [contexts, selectedProvider],
  );
  const selectedContext = availableContexts.find((context) => context.id === contextId);
  const selectedWorkflow = workflows.find((workflow) => workflow.id === workflowId);
  const visibleRuns = pinnedVersion
    ? runs.filter((run) => run.workflowVersion === pinnedVersion)
    : runs;
  const selectionScope = JSON.stringify([workflowId, selectedRunId, pinnedVersion]);
  const actionGeneration = useRef(0);
  const actionRequest = useRef(0);
  useLayoutEffect(() => {
    // Invalidate on every committed transition, including A → B → A and unmount.
    actionGeneration.current += 1;
    setActionPending(false);
    return () => {
      actionGeneration.current += 1;
    };
  }, [selectionScope]);
  const beginAction = () => {
    const generation = actionGeneration.current;
    const request = ++actionRequest.current;
    setActionPending(true);
    setError("");
    return () => generation === actionGeneration.current && request === actionRequest.current;
  };
  const selectedRun =
    loadedScope !== selectionScope
      ? undefined
      : selectedRunId
        ? inspectedRun?.id === selectedRunId
          ? inspectedRun
          : undefined
        : visibleRuns[0];
  const viewingHistoricalVersion =
    pinnedVersion !== undefined && pinnedVersion !== selectedWorkflow?.activeVersion;
  const openDecisions =
    selectedRun?.decisions.filter((decision) => decision.status === "open") ?? [];

  useEffect(() => {
    if (!enabledProviders.some((provider) => provider.id === providerId)) {
      setProviderId(
        enabledProviders.find((provider) => provider.transport === "codex-app-server")?.id ??
          enabledProviders.find((provider) => provider.transport === "claude-sdk")?.id ??
          enabledProviders[0]?.id ??
          "",
      );
    }
  }, [enabledProviders, providerId]);

  useEffect(() => {
    if (!availableContexts.some((context) => context.id === contextId)) {
      const next =
        availableContexts.find((context) => context.type === "repo_worktree") ??
        availableContexts.find((context) => context.type === "repo_main") ??
        availableContexts[0];
      setContextId(next?.id ?? "");
    }
  }, [availableContexts, contextId]);

  useEffect(() => {
    const parsed = parseWorkflowStartInputs(activeInputs ?? [], {});
    setInputText(parsed.text);
    setRunInputs(activeInputs ? parsed.inputs : undefined);
  }, [activeInputs, workflowId]);

  useEffect(() => {
    let current = true;
    let pending = false;
    setLoading(true);
    const refreshRuns = async () => {
      if (!workflowId || pending) return;
      pending = true;
      try {
        const response = await readWorkflowRunInspection(workflowId, selectedRunId);
        if (!current) return;
        setRuns(response.runs);
        setInspectedRun(response.selectedRun);
        setChildRuns(response.childRuns);
        setExecutorSessions(response.executorSessions);
        setLoadedScope(selectionScope);
        setError("");
        const first = response.runs.find(
          (run) => !pinnedVersion || run.workflowVersion === pinnedVersion,
        );
        if (!selectedRunId && first) onSelectRun(first.id);
      } catch (reason) {
        if (current) setError(errorText(reason));
      } finally {
        pending = false;
        if (current) setLoading(false);
      }
    };
    if (!workflowId) {
      setRuns([]);
      setInspectedRun(undefined);
      setLoading(false);
    }
    void refreshRuns();
    const interval = setInterval(() => void refreshRuns(), 1_500);
    return () => {
      current = false;
      clearInterval(interval);
    };
  }, [onSelectRun, pinnedVersion, selectedRunId, selectionScope, workflowId]);

  const startRun = async () => {
    if (!workflowId || !selectedProvider || !selectedContext || !runInputs) return;
    const isCurrentAction = beginAction();
    try {
      const response = await workflowApi.startExecution({
        workflowId,
        inputs: runInputs,
        execution: {
          contextId: selectedContext.id,
          providerInstanceId: selectedProvider.id,
          runtimeAdapter: selectedProvider.kind,
          runtimeMode: runtimeModesForTransport(selectedProvider.transport)[0]!,
        },
      });
      if (!isCurrentAction()) return;
      setRuns((current) => [response.run, ...current.filter((run) => run.id !== response.run.id)]);
      setExecutorSessions((current) => [
        ...response.executorSessions,
        ...current.filter(
          (link) =>
            !response.executorSessions.some(
              (candidate) => candidate.executorId === link.executorId,
            ),
        ),
      ]);
      onSelectRun(response.run.id);
    } catch (reason) {
      if (isCurrentAction()) setError(errorText(reason));
    } finally {
      if (isCurrentAction()) setActionPending(false);
    }
  };

  const replaceRun = (run: WorkflowExecutionRun) => {
    setInspectedRun(run);
    if (run.workflowId === workflowId) {
      setRuns((current) => [run, ...current.filter((candidate) => candidate.id !== run.id)]);
    }
  };

  const respond = async (
    decisionId: string,
    outcomeId: string,
    responseValue: Record<string, unknown>,
  ) => {
    if (!selectedRun) return;
    const isCurrentAction = beginAction();
    try {
      const response = await workflowApi.respondExecutionDecision(selectedRun.id, decisionId, {
        outcomeId,
        response: responseValue,
        ...(selectedRun.decisions.find((decision) => decision.id === decisionId)?.snapshotApproval
          ? {
              expectedRevision: selectedRun.decisions.find(
                (decision) => decision.id === decisionId,
              )!.snapshotApproval!.revision,
              snapshotDigest: selectedRun.decisions.find((decision) => decision.id === decisionId)!
                .snapshotApproval!.snapshotDigest,
            }
          : {}),
      });
      if (!isCurrentAction()) return;
      replaceRun(response.run);
      setExecutorSessions(response.executorSessions);
    } catch (reason) {
      if (isCurrentAction()) setError(errorText(reason));
    } finally {
      if (isCurrentAction()) setActionPending(false);
    }
  };

  const cancel = async () => {
    if (!selectedRun) return;
    const isCurrentAction = beginAction();
    try {
      const response = await workflowApi.cancelExecution(selectedRun.id, {
        reason: "Cancelled from the workflow run view.",
      });
      if (!isCurrentAction()) return;
      replaceRun(response.run);
      setExecutorSessions(response.executorSessions);
    } catch (reason) {
      if (isCurrentAction()) setError(errorText(reason));
    } finally {
      if (isCurrentAction()) setActionPending(false);
    }
  };

  return (
    <HStack height="100%" gap={0}>
      <LayoutPanel width={320} hasDivider isScrollable padding={3} label="Workflow runs">
        <VStack gap={4}>
          <VStack gap={1}>
            <Heading level={3}>Start a run</Heading>
            <Text type="supporting" color="secondary">
              {selectedWorkflow?.title ?? "Select a workflow in the editor first."}
            </Text>
          </VStack>
          <Selector
            label="Provider"
            value={providerId}
            options={enabledProviders.map((provider) => ({
              value: provider.id,
              label: provider.label,
              description: provider.transport,
            }))}
            placeholder="Choose a provider"
            onChange={setProviderId}
            isDisabled={!enabledProviders.length || actionPending}
          />
          <Selector
            label="Workspace"
            value={contextId}
            options={availableContexts.map((context) => ({
              value: context.id,
              label: context.label,
              description: context.path,
            }))}
            placeholder="Choose a workspace"
            onChange={setContextId}
            isDisabled={!availableContexts.length || actionPending}
          />
          {viewingHistoricalVersion ? (
            <Banner
              status="warning"
              title={`Viewing runs pinned to v${pinnedVersion}`}
              description="Historical runs retain their original version and digest. Start a new run from the active version in the editor's Runs view."
            />
          ) : activeInputs ? (
            <WorkflowStartInputs
              inputs={activeInputs}
              value={inputText}
              disabled={actionPending}
              onChange={(change) => {
                setInputText(change.text);
                setRunInputs(change.inputs);
              }}
            />
          ) : (
            <Banner
              status="warning"
              title="No active version"
              description="Activate a workflow version before starting a run."
            />
          )}
          <Button
            label="Start run"
            isDisabled={
              !workflowId ||
              !selectedProvider ||
              !selectedContext ||
              !runInputs ||
              actionPending ||
              viewingHistoricalVersion
            }
            onClick={() => void startRun()}
          />
          <Divider />
          <Heading level={3}>Run history</Heading>
          {loading && !runs.length && (
            <Text type="supporting" color="secondary">
              Loading runs…
            </Text>
          )}
          {!loading && !visibleRuns.length && (
            <EmptyState
              title="No runs yet"
              description="Start the active workflow version to see its progress here."
            />
          )}
          <List hasDividers density="compact">
            {visibleRuns.map((run) => (
              <ListItem
                key={run.id}
                label={`Started ${relativeTime(run.createdAt)} ago`}
                description={
                  <Text type="supporting">
                    {run.status.replaceAll("_", " ")} · v{run.workflowVersion}
                    {workflowControlRunSummary(run) ? ` · ${workflowControlRunSummary(run)}` : ""}
                  </Text>
                }
                isSelected={run.id === selectedRun?.id}
                onClick={() => onSelectRun(run.id)}
              />
            ))}
          </List>
        </VStack>
      </LayoutPanel>
      {/* The stretched flex item owns the viewport budget; an auto-height inner panel cannot scroll. */}
      <StackItem
        key={selectionScope}
        size="fill"
        isScrollable
        as="section"
        aria-label="Run details"
        tabIndex={0}
      >
        <VStack gap={4} padding={4}>
          {error && (
            <StatusNotice
              source="Workflow runs"
              status="error"
              title="Run action failed"
              description={error}
            />
          )}
          {!selectedRun ? (
            <EmptyState
              title={
                selectedRunId
                  ? loading
                    ? "Loading selected run"
                    : "Selected run unavailable"
                  : "Choose or start a run"
              }
              description={
                selectedRunId
                  ? `Run ${selectedRunId}. A reserved child may not have started yet; this view will retry automatically.`
                  : "Progress, decisions, evidence, and artifacts will appear here."
              }
            />
          ) : (
            <>
              <HStack gap={2} vAlign="center">
                {selectedRun.workflowId !== workflowId && (
                  <Button
                    label="Back to workflow run history"
                    variant="ghost"
                    onClick={() => onSelectRun(undefined)}
                  />
                )}
                <StackItem size="fill" />
                {selectedRun.status !== "succeeded" &&
                  selectedRun.status !== "failed" &&
                  selectedRun.status !== "cancelled" && (
                    <Button
                      label="Cancel run"
                      variant="destructive"
                      isDisabled={actionPending}
                      onClick={() => void cancel()}
                    />
                  )}
              </HStack>
              {selectedRun.versionSnapshot.executable.documentSchemaVersion === 5 && (
                <WorkflowPrimitivesInspector
                  key={selectedRun.workflowId}
                  workflowId={selectedRun.workflowId}
                  executable={selectedRun.versionSnapshot.executable}
                  onInspectRun={onSelectRun}
                />
              )}
              {openDecisions
                .filter((decision) => !decision.snapshotApproval)
                .map((decision) => (
                  <VStack
                    key={decision.id}
                    gap={2}
                    padding={3}
                    style={{
                      border: "var(--border-width) solid var(--color-border-emphasized)",
                      borderRadius: "var(--radius-container)",
                    }}
                  >
                    <Text type="label" weight="semibold">
                      This run is waiting for your decision
                    </Text>
                    <WorkflowDecisionForm
                      question={decision.question}
                      inputSchema={decision.inputSchema}
                      outcomes={decision.outcomes}
                      disabled={actionPending}
                      onRespond={(outcomeId, response) => respond(decision.id, outcomeId, response)}
                    />
                  </VStack>
                ))}
              <WorkflowRunInspector
                run={selectedRun}
                executorSessions={executorSessions}
                onOpenSession={onOpenSession}
                onOpenRun={onSelectRun}
                childRuns={childRuns}
              />
            </>
          )}
        </VStack>
      </StackItem>
    </HStack>
  );
}
