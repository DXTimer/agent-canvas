import type {
  StartWorkflowEvaluationRequest,
  WorkflowEvaluationAttempt,
  WorkflowEvaluationCase,
  WorkflowEvaluationExecutionSelection,
  WorkflowEvaluationJob,
  WorkflowEvaluationJobState,
  WorkflowEvaluationMode,
  WorkflowImprovementProposal,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { List, ListItem } from "@astryxdesign/core/List";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token, type TokenColor } from "@astryxdesign/core/Token";

export type WorkflowEvaluationReplayOption = {
  sourceRunId: string;
  label: string;
  description?: string;
  isAvailable?: boolean;
  unavailableReason?: string;
};

export type WorkflowEvaluationExecutionOption = {
  selection: WorkflowEvaluationExecutionSelection;
  label: string;
  description?: string;
  availableModes?: readonly Extract<WorkflowEvaluationMode, "isolated" | "real_provider">[];
  isAvailable?: boolean;
  unavailableReason?: string;
};

export type WorkflowEvaluationModeAvailability = Partial<
  Record<WorkflowEvaluationMode, { isAvailable: boolean; unavailableReason?: string }>
>;

export type WorkflowEvaluationPanelProps = {
  workflowId?: string;
  proposals: readonly WorkflowImprovementProposal[];
  evaluationCases: readonly WorkflowEvaluationCase[];
  replayOptions: readonly WorkflowEvaluationReplayOption[];
  executionOptions: readonly WorkflowEvaluationExecutionOption[];
  selectedProposalId?: string;
  selectedCaseKey?: string;
  selectedMode: WorkflowEvaluationMode;
  selectedReplayRunId?: string;
  selectedExecutionContextId?: string;
  idempotencyKey?: string;
  modeAvailability?: WorkflowEvaluationModeAvailability;
  job?: WorkflowEvaluationJob;
  evaluationAttempt?: WorkflowEvaluationAttempt;
  modeUnavailableReason?: string;
  actionPending?: boolean;
  disabled?: boolean;
  onSelectedProposalChange: (proposalId: string | undefined) => void;
  onSelectedCaseKeyChange: (caseKey: string | undefined) => void;
  onSelectedModeChange: (mode: WorkflowEvaluationMode) => void;
  onSelectedReplayRunChange: (sourceRunId: string | undefined) => void;
  onSelectedExecutionContextChange: (contextId: string | undefined) => void;
  onStartEvaluation: (proposalId: string, request: StartWorkflowEvaluationRequest) => void;
  onReconcileEvaluation: (job: WorkflowEvaluationJob) => void;
};

export type WorkflowEvaluationStartPlan =
  | { request: StartWorkflowEvaluationRequest; disabledReason?: undefined }
  | { request?: undefined; disabledReason: string };

function modeLabel(mode: WorkflowEvaluationMode) {
  if (mode === "recorded_replay") return "Recorded replay";
  if (mode === "isolated") return "Managed checkout";
  return "Real provider";
}

/** Stable UI identity: the case identifier alone is not revision-safe. */
export function workflowEvaluationCaseKey(
  evaluationCase: Pick<WorkflowEvaluationCase, "id" | "revision">,
) {
  return JSON.stringify([evaluationCase.id, evaluationCase.revision]);
}

export function workflowEvaluationCaseForKey(
  evaluationCases: readonly WorkflowEvaluationCase[],
  caseKey: string | undefined,
) {
  return evaluationCases.find(
    (evaluationCase) => workflowEvaluationCaseKey(evaluationCase) === caseKey,
  );
}

function isAvailable(value: { isAvailable?: boolean }) {
  return value.isAvailable !== false;
}

function hasMode(
  option: WorkflowEvaluationExecutionOption,
  mode: Extract<WorkflowEvaluationMode, "isolated" | "real_provider">,
) {
  return (
    isAvailable(option) &&
    (option.availableModes === undefined || option.availableModes.includes(mode))
  );
}

function selectedExecution(
  options: readonly WorkflowEvaluationExecutionOption[],
  contextId: string | undefined,
  mode: Extract<WorkflowEvaluationMode, "isolated" | "real_provider">,
) {
  return options.find(
    (option) => option.selection.contextId === contextId && hasMode(option, mode),
  );
}

function modeReason(
  mode: WorkflowEvaluationMode,
  availability: WorkflowEvaluationModeAvailability | undefined,
) {
  const value = availability?.[mode];
  return value && !value.isAvailable
    ? (value.unavailableReason ?? "This evaluation mode is unavailable.")
    : undefined;
}

export function workflowEvaluationStartPlan(input: {
  mode: WorkflowEvaluationMode;
  evaluationCase?: WorkflowEvaluationCase;
  replayOption?: WorkflowEvaluationReplayOption;
  executionOption?: WorkflowEvaluationExecutionOption;
  idempotencyKey?: string;
  modeAvailability?: WorkflowEvaluationModeAvailability;
}): WorkflowEvaluationStartPlan {
  const unavailable = modeReason(input.mode, input.modeAvailability);
  if (unavailable) return { disabledReason: unavailable };
  if (!input.evaluationCase) return { disabledReason: "Choose an evaluation case." };
  if (!input.idempotencyKey)
    return { disabledReason: "An evaluation request identity is required." };
  if (input.mode === "recorded_replay") {
    if (!input.replayOption)
      return { disabledReason: "Choose a recorded run that matches this case." };
    if (!isAvailable(input.replayOption)) {
      return {
        disabledReason: input.replayOption.unavailableReason ?? "This recorded run is unavailable.",
      };
    }
    return {
      request: {
        mode: input.mode,
        caseId: input.evaluationCase.id,
        caseRevision: input.evaluationCase.revision,
        sourceRunId: input.replayOption.sourceRunId,
        idempotencyKey: input.idempotencyKey,
      },
    };
  }
  if (!input.executionOption || !hasMode(input.executionOption, input.mode)) {
    return { disabledReason: "Choose an available runtime context for this mode." };
  }
  return {
    request: {
      mode: input.mode,
      caseId: input.evaluationCase.id,
      caseRevision: input.evaluationCase.revision,
      execution: input.executionOption.selection,
      idempotencyKey: input.idempotencyKey,
    },
  };
}

function jobStatePresentation(state: WorkflowEvaluationJobState) {
  if (state === "completed") return { label: "Completed", variant: "success" as const };
  if (state === "failed") return { label: "Evaluation failed", variant: "error" as const };
  if (state === "inconclusive") return { label: "Inconclusive", variant: "warning" as const };
  if (state === "waiting_human") return { label: "Waiting for human", variant: "warning" as const };
  if (state === "running") return { label: "Running", variant: "accent" as const };
  return { label: "Created", variant: "neutral" as const };
}

function tokenColor(state: WorkflowEvaluationJobState, accepted: boolean | undefined): TokenColor {
  if (state === "failed") return "red";
  if (state === "completed" && accepted === false) return "yellow";
  if (state === "completed") return "green";
  return "gray";
}

function metric(value: number | undefined, format: (value: number) => string) {
  return value === undefined ? "Unavailable" : format(value);
}

function jobMetric(job: WorkflowEvaluationJob, attempt: WorkflowEvaluationAttempt | undefined) {
  if (!attempt || attempt.id !== job.evaluationAttemptId) return undefined;
  return attempt.metrics;
}

export function WorkflowEvaluationPanel({
  workflowId,
  proposals,
  evaluationCases,
  replayOptions,
  executionOptions,
  selectedProposalId,
  selectedCaseKey,
  selectedMode,
  selectedReplayRunId,
  selectedExecutionContextId,
  idempotencyKey,
  modeAvailability,
  job,
  evaluationAttempt,
  modeUnavailableReason,
  actionPending = false,
  disabled = false,
  onSelectedProposalChange,
  onSelectedCaseKeyChange,
  onSelectedModeChange,
  onSelectedReplayRunChange,
  onSelectedExecutionContextChange,
  onStartEvaluation,
  onReconcileEvaluation,
}: WorkflowEvaluationPanelProps) {
  const selectedProposal = proposals.find((proposal) => proposal.id === selectedProposalId);
  const selectedCase = workflowEvaluationCaseForKey(evaluationCases, selectedCaseKey);
  const selectedReplay = replayOptions.find((option) => option.sourceRunId === selectedReplayRunId);
  const selectedRuntime =
    selectedMode === "recorded_replay"
      ? undefined
      : selectedExecution(executionOptions, selectedExecutionContextId, selectedMode);
  const plan = workflowEvaluationStartPlan({
    mode: selectedMode,
    evaluationCase: selectedCase,
    replayOption: selectedReplay,
    executionOption: selectedRuntime,
    idempotencyKey,
    modeAvailability,
  });
  const startDisabled =
    disabled ||
    !workflowId ||
    !selectedProposal ||
    Boolean(plan.disabledReason) ||
    Boolean(modeUnavailableReason);
  const startReason =
    modeUnavailableReason ??
    (disabled
      ? "Evaluation controls are unavailable."
      : !workflowId
        ? "Choose a workflow before evaluating a proposal."
        : !selectedProposal
          ? "Choose an existing proposal."
          : plan.disabledReason);
  const presentation = job ? jobStatePresentation(job.state) : undefined;
  const metrics = job ? jobMetric(job, evaluationAttempt) : undefined;
  const evaluatorRejected = job?.state === "completed" && job.evaluatorResult?.accepted === false;
  const canReconcile =
    job?.state === "running" || job?.state === "waiting_human" || job?.state === "created";

  return (
    <VStack gap={4}>
      <VStack gap={1}>
        <Heading level={3}>Evaluate proposal</Heading>
        <Text type="supporting" color="secondary">
          Evaluation records durable evidence only. Starting or reconciling a job does not apply a
          proposal or activate a draft.
        </Text>
      </VStack>
      {modeUnavailableReason && (
        <Banner
          status="warning"
          title="Evaluation mode unavailable"
          description={modeUnavailableReason}
        />
      )}
      <Selector
        label="Proposal"
        value={selectedProposalId ?? ""}
        options={proposals.map((proposal) => ({
          value: proposal.id,
          label: `Proposal ${proposal.id}`,
          description: proposal.proposedExecutableDigest ?? "Candidate digest unavailable",
        }))}
        placeholder="Choose an existing proposal"
        disabledMessage="Evaluation controls are unavailable."
        isDisabled={disabled || actionPending || !proposals.length}
        onChange={onSelectedProposalChange}
      />
      <Selector
        label="Evaluation case"
        value={selectedCaseKey ?? ""}
        options={evaluationCases.map((evaluationCase) => ({
          value: workflowEvaluationCaseKey(evaluationCase),
          label: evaluationCase.title,
          description: `Revision ${evaluationCase.revision} · ${evaluationCase.id}`,
        }))}
        placeholder="Choose a case"
        disabledMessage="Evaluation controls are unavailable."
        isDisabled={disabled || actionPending || !evaluationCases.length}
        onChange={onSelectedCaseKeyChange}
      />
      <Selector
        label="Evaluation mode"
        value={selectedMode}
        options={(["recorded_replay", "isolated", "real_provider"] as const).map((mode) => ({
          value: mode,
          label: modeLabel(mode),
          description:
            mode === "recorded_replay"
              ? "Uses recorded evidence only; it does not execute or claim a provider."
              : mode === "isolated"
                ? "Uses a managed checkout boundary only; network and process isolation are not claimed."
                : "Uses the selected available provider runtime; evaluator acceptance remains separate.",
          disabled: Boolean(modeReason(mode, modeAvailability)),
        }))}
        disabledMessage="Evaluation controls are unavailable."
        isDisabled={disabled || actionPending}
        onChange={(value) => onSelectedModeChange(value as WorkflowEvaluationMode)}
      />
      {selectedMode === "recorded_replay" ? (
        <Selector
          label="Recorded run"
          value={selectedReplayRunId ?? ""}
          options={replayOptions.map((option) => ({
            value: option.sourceRunId,
            label: option.label,
            description: option.description,
            disabled: !isAvailable(option),
          }))}
          placeholder="Choose a matching recorded run"
          disabledMessage="No recorded replay context is available."
          isDisabled={disabled || actionPending || !replayOptions.some(isAvailable)}
          onChange={onSelectedReplayRunChange}
        />
      ) : (
        <Selector
          label="Runtime context"
          value={selectedExecutionContextId ?? ""}
          options={executionOptions.map((option) => ({
            value: option.selection.contextId,
            label: option.label,
            description: option.description,
            disabled: !hasMode(option, selectedMode),
          }))}
          placeholder="Choose an available runtime context"
          disabledMessage="No runtime context is available for this mode."
          isDisabled={
            disabled ||
            actionPending ||
            !executionOptions.some((option) => hasMode(option, selectedMode))
          }
          onChange={onSelectedExecutionContextChange}
        />
      )}
      {selectedMode === "recorded_replay" && (
        <Banner
          status="info"
          title="Replay evidence scope"
          description="Recorded replay evaluates durable outputs, routing status, and artifact metadata from the selected run. It does not execute or make a provider claim."
        />
      )}
      {selectedMode === "isolated" && (
        <Banner
          status="warning"
          title="Managed checkout boundary"
          description="Isolated evaluation is limited to an Agent Canvas-managed checkout boundary and supported read-only steps. Network and operating-system process isolation are not claimed."
        />
      )}
      {startReason && (
        <Text type="supporting" color="secondary">
          {startReason}
        </Text>
      )}
      <Button
        label="Start evaluation"
        variant="primary"
        isLoading={actionPending}
        isDisabled={startDisabled}
        tooltip={startReason}
        onClick={() => {
          if (!selectedProposal || !plan.request) return;
          onStartEvaluation(selectedProposal.id, plan.request);
        }}
      />
      <Divider />
      {!job ? (
        <EmptyState
          isCompact
          title="No durable evaluation job"
          description="A started evaluation will appear here with its durable state, evaluator result, and provenance."
        />
      ) : (
        <VStack gap={3}>
          <HStack gap={2} align="center">
            <StatusDot
              variant={presentation!.variant}
              label={presentation!.label}
              isPulsing={job.state === "running"}
            />
            <Heading level={4}>{presentation!.label}</Heading>
            <Token
              label={evaluatorRejected ? "Evaluator rejected" : job.state}
              color={tokenColor(job.state, job.evaluatorResult?.accepted)}
              size="sm"
            />
          </HStack>
          {job.state === "waiting_human" && (
            <Banner
              status="warning"
              title="Human input is required"
              description="This durable job is waiting on its associated workflow run. Resolve the run’s human decision, then reconcile this evaluation explicitly."
            />
          )}
          {evaluatorRejected && (
            <Banner
              status="warning"
              title="Evaluator rejected the result"
              description="The execution completed, but the canonical evaluator did not accept its assertions. This is distinct from a failed evaluation job."
            />
          )}
          <MetadataList columns="multi">
            <MetadataListItem label="Job">{job.id}</MetadataListItem>
            <MetadataListItem label="Candidate proposal">{job.proposalId}</MetadataListItem>
            <MetadataListItem label="Candidate executable digest">
              {job.executableDigest}
            </MetadataListItem>
            <MetadataListItem label="Case">{`${job.caseId} · revision ${job.caseRevision}`}</MetadataListItem>
            <MetadataListItem label="Mode">{modeLabel(job.mode)}</MetadataListItem>
            <MetadataListItem label="Source run">
              {job.sourceRunId ?? "Unavailable"}
            </MetadataListItem>
            <MetadataListItem label="Evaluation run">{job.runId ?? "Unavailable"}</MetadataListItem>
            <MetadataListItem label="Isolation context">
              {job.isolationContextId ?? "Unavailable"}
            </MetadataListItem>
            <MetadataListItem label="Inputs digest">{job.inputsDigest}</MetadataListItem>
            <MetadataListItem label="Observation digest">
              {job.observationDigest ?? "Unavailable"}
            </MetadataListItem>
            <MetadataListItem label="Evaluator">{`${job.evaluator.id} v${job.evaluator.version}`}</MetadataListItem>
            <MetadataListItem label="Evaluator result digest">
              {job.evaluatorResultDigest ?? "Unavailable"}
            </MetadataListItem>
            <MetadataListItem label="Evaluation attempt">
              {job.evaluationAttemptId ?? "Unavailable"}
            </MetadataListItem>
            <MetadataListItem label="Measured duration">
              {metric(metrics?.durationMs, (value) => `${value} ms`)}
            </MetadataListItem>
            <MetadataListItem label="Cost">
              {metric(metrics?.costUsd, (value) => `$${value.toFixed(3)}`)}
            </MetadataListItem>
            <MetadataListItem label="Interventions">
              {metric(metrics?.interventionCount, (value) => String(value))}
            </MetadataListItem>
          </MetadataList>
          {job.limitations.length > 0 && (
            <List hasDividers density="compact">
              {job.limitations.map((limitation) => (
                <ListItem key={limitation} label="Evaluation limit" description={limitation} />
              ))}
            </List>
          )}
          {job.evaluatorResult ? (
            <VStack gap={2}>
              <Heading level={4}>Canonical evaluator result</Heading>
              <List hasDividers density="compact">
                {job.evaluatorResult.assertions.map((assertion) => (
                  <ListItem
                    key={assertion.id}
                    label={assertion.id}
                    description={assertion.passed ? "Passed" : (assertion.reason ?? "Rejected")}
                    endContent={
                      <Token
                        label={assertion.passed ? "Passed" : "Rejected"}
                        color={assertion.passed ? "green" : "yellow"}
                        size="sm"
                      />
                    }
                  />
                ))}
              </List>
              <CodeBlock
                code={JSON.stringify(job.evaluatorResult, null, 2)}
                language="json"
                title="Canonical evaluator record"
                container="section"
                width="100%"
                isWrapped
                isCollapsible
              />
            </VStack>
          ) : (
            <Text type="supporting" color="secondary">
              Canonical evaluator result is unavailable until this job is reconciled after its run
              reaches a terminal state.
            </Text>
          )}
          {canReconcile && (
            <Button
              label="Reconcile evaluation"
              isLoading={actionPending}
              isDisabled={disabled || actionPending}
              tooltip={disabled ? "Evaluation controls are unavailable." : undefined}
              onClick={() => onReconcileEvaluation(job)}
            />
          )}
        </VStack>
      )}
    </VStack>
  );
}
