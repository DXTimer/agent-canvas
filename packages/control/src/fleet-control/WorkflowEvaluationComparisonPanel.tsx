import type {
  StartWorkflowEvaluationComparisonRequest,
  WorkflowEvaluationCase,
  WorkflowEvaluationComparison,
  WorkflowEvaluationComparisonResponse,
  WorkflowEvaluationExecutionSelection,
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
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { workflowEvaluationCaseKey } from "./WorkflowEvaluationPanel";

export type WorkflowComparisonRunOption = {
  sourceRunId: string;
  label: string;
  description?: string;
  isAvailable?: boolean;
  unavailableReason?: string;
};

export type WorkflowComparisonExecutionOption = {
  selection: WorkflowEvaluationExecutionSelection;
  label: string;
  description?: string;
  availableModes?: readonly Extract<WorkflowEvaluationMode, "isolated" | "real_provider">[];
};

export function workflowComparisonOptionDescription(option: {
  description?: string;
  unavailableReason?: string;
}) {
  return [option.description, option.unavailableReason].filter(Boolean).join(" · ");
}

function SubjectEvidence({
  label,
  detail,
  attempt,
}: {
  label: string;
  detail: WorkflowEvaluationComparisonResponse["subjects"]["baseline"];
  attempt: WorkflowEvaluationComparisonResponse["baselineAttempt"];
}) {
  return (
    <VStack gap={0.5}>
      <Heading level={5}>{label} evidence</Heading>
      <Text type="supporting" color="secondary">
        {attempt
          ? `${attempt.status} · ${attempt.providerInstanceId ?? "provider unavailable"} · ${attempt.harness ?? "harness unavailable"} · duration ${attempt.metrics.durationMs ?? "Unavailable"} · cost ${attempt.metrics.costUsd ?? "Unavailable"}`
          : "Attempt evidence unavailable."}
      </Text>
      <Text type="supporting" color="secondary">
        Missing evidence: {attempt?.missingEvidence.join(", ") || "None recorded"} · Artifacts:{" "}
        {attempt?.artifactIds.join(", ") || "None recorded"}
      </Text>
      <Text type="supporting" color="secondary">
        Resolved steps:{" "}
        {detail.resolvedConfig?.steps
          .map(
            (step) =>
              `${step.stepId} (${step.profileId ?? "no profile"}, ${step.model ?? "model unavailable"})`,
          )
          .join("; ") || "Unavailable"}
      </Text>
      <Text type="supporting" color="secondary">
        Sources:{" "}
        {detail.sourceReferences
          .map((source) => `${source.snapshotId} · ${source.digest}`)
          .join("; ") || "None recorded"}
      </Text>
    </VStack>
  );
}

export function workflowComparisonStartPlan(input: {
  proposal?: WorkflowImprovementProposal;
  evaluationCase?: WorkflowEvaluationCase;
  mode: WorkflowEvaluationMode;
  baselineRun?: WorkflowComparisonRunOption;
  candidateRun?: WorkflowComparisonRunOption;
  execution?: WorkflowComparisonExecutionOption;
  idempotencyKey?: string;
}): { request?: StartWorkflowEvaluationComparisonRequest; reason?: string } {
  if (!input.proposal) return { reason: "Choose a proposal." };
  if (!input.evaluationCase) return { reason: "Choose an evaluation case." };
  if (!input.idempotencyKey) return { reason: "A comparison request identity is required." };
  const base = {
    caseId: input.evaluationCase.id,
    caseRevision: input.evaluationCase.revision,
    idempotencyKey: input.idempotencyKey,
  };
  if (input.mode === "recorded_replay") {
    if (!input.baselineRun || !input.candidateRun)
      return { reason: "Choose matching baseline and candidate recorded runs." };
    if (input.baselineRun.isAvailable === false || input.candidateRun.isAvailable === false)
      return { reason: "A selected recorded run is unavailable." };
    return {
      request: {
        ...base,
        mode: "recorded_replay",
        baselineSourceRunId: input.baselineRun.sourceRunId,
        candidateSourceRunId: input.candidateRun.sourceRunId,
      },
    };
  }
  if (!input.execution) return { reason: "Choose an available runtime context." };
  if (!input.execution.selection.contextRevisionId?.trim()) {
    return { reason: "The selected runtime context does not have an exact revision." };
  }
  if (input.execution.availableModes && !input.execution.availableModes.includes(input.mode))
    return { reason: "The selected runtime context does not support this mode." };
  return { request: { ...base, mode: input.mode, execution: input.execution.selection } };
}

export function WorkflowEvaluationComparisonPanel({
  proposals,
  evaluationCases,
  mode,
  proposalId,
  caseKey,
  baselineRunId,
  candidateRunId,
  executionContextId,
  baselineRuns,
  candidateRuns,
  executionOptions,
  idempotencyKey,
  comparisons,
  detail,
  pending = false,
  disabled = false,
  onProposalChange,
  onCaseChange,
  onModeChange,
  onBaselineRunChange,
  onCandidateRunChange,
  onExecutionContextChange,
  onStart,
  onSelectComparison,
  onReconcile,
}: {
  proposals: readonly WorkflowImprovementProposal[];
  evaluationCases: readonly WorkflowEvaluationCase[];
  mode: WorkflowEvaluationMode;
  proposalId?: string;
  caseKey?: string;
  baselineRunId?: string;
  candidateRunId?: string;
  executionContextId?: string;
  baselineRuns: readonly WorkflowComparisonRunOption[];
  candidateRuns: readonly WorkflowComparisonRunOption[];
  executionOptions: readonly WorkflowComparisonExecutionOption[];
  idempotencyKey?: string;
  comparisons: readonly WorkflowEvaluationComparison[];
  detail?: WorkflowEvaluationComparisonResponse;
  pending?: boolean;
  disabled?: boolean;
  onProposalChange: (id: string | undefined) => void;
  onCaseChange: (key: string | undefined) => void;
  onModeChange: (mode: WorkflowEvaluationMode) => void;
  onBaselineRunChange: (id: string | undefined) => void;
  onCandidateRunChange: (id: string | undefined) => void;
  onExecutionContextChange: (id: string | undefined) => void;
  onStart: (proposalId: string, request: StartWorkflowEvaluationComparisonRequest) => void;
  onSelectComparison: (comparisonId: string) => void;
  onReconcile: (comparison: WorkflowEvaluationComparison) => void;
}) {
  const proposal = proposals.find((item) => item.id === proposalId);
  const evaluationCase = evaluationCases.find(
    (item) => workflowEvaluationCaseKey(item) === caseKey,
  );
  const baselineRun = baselineRuns.find((item) => item.sourceRunId === baselineRunId);
  const candidateRun = candidateRuns.find((item) => item.sourceRunId === candidateRunId);
  const execution = executionOptions.find(
    (item) => item.selection.contextId === executionContextId,
  );
  const plan = workflowComparisonStartPlan({
    proposal,
    evaluationCase,
    mode,
    baselineRun,
    candidateRun,
    execution,
    idempotencyKey,
  });
  const active = detail?.comparison;

  return (
    <VStack gap={3}>
      <VStack gap={0.5}>
        <Heading level={3}>Compare baseline and candidate</Heading>
        <Text type="supporting" color="secondary">
          Both subjects use the same case revision. Starting a comparison never applies a proposal
          or activates a version.
        </Text>
      </VStack>
      <Selector
        label="Proposal"
        value={proposalId ?? ""}
        options={proposals.map((item) => ({ value: item.id, label: `Proposal ${item.id}` }))}
        onChange={onProposalChange}
        isDisabled={disabled || pending}
      />
      <Selector
        label="Evaluation case"
        value={caseKey ?? ""}
        options={evaluationCases.map((item) => ({
          value: workflowEvaluationCaseKey(item),
          label: `${item.title} · r${item.revision}`,
        }))}
        onChange={onCaseChange}
        isDisabled={disabled || pending}
      />
      <Selector
        label="Mode"
        value={mode}
        options={["recorded_replay", "isolated", "real_provider"].map((value) => ({
          value,
          label: value,
        }))}
        onChange={(value) => onModeChange(value as WorkflowEvaluationMode)}
        isDisabled={disabled || pending}
      />
      {mode === "recorded_replay" ? (
        <HStack gap={2} wrap="wrap">
          <StackItem size="fill">
            <Selector
              label="Baseline run"
              value={baselineRunId ?? ""}
              options={baselineRuns.map((item) => ({
                value: item.sourceRunId,
                label: item.label,
                description: workflowComparisonOptionDescription(item),
                disabled: item.isAvailable === false,
              }))}
              onChange={onBaselineRunChange}
              isDisabled={disabled || pending}
            />
          </StackItem>
          <StackItem size="fill">
            <Selector
              label="Candidate run"
              value={candidateRunId ?? ""}
              options={candidateRuns.map((item) => ({
                value: item.sourceRunId,
                label: item.label,
                description: workflowComparisonOptionDescription(item),
                disabled: item.isAvailable === false,
              }))}
              onChange={onCandidateRunChange}
              isDisabled={disabled || pending}
            />
          </StackItem>
        </HStack>
      ) : (
        <Selector
          label="Runtime context"
          value={executionContextId ?? ""}
          options={executionOptions.map((item) => ({
            value: item.selection.contextId,
            label: item.label,
            description: item.description,
            disabled: Boolean(item.availableModes && !item.availableModes.includes(mode)),
          }))}
          onChange={onExecutionContextChange}
          isDisabled={disabled || pending}
        />
      )}
      <Button
        label="Run comparison"
        isLoading={pending}
        isDisabled={disabled || pending || !proposal || !plan.request}
        tooltip={plan.reason}
        onClick={() => proposal && plan.request && onStart(proposal.id, plan.request)}
      />
      <Divider />
      {!comparisons.length ? (
        <EmptyState
          isCompact
          title="No comparison receipts"
          description="Paired baseline and candidate jobs will appear here."
        />
      ) : (
        <List hasDividers density="compact">
          {comparisons.map((comparison) => (
            <ListItem
              key={comparison.id}
              label={`Comparison ${comparison.id.slice(0, 8)}`}
              description={`Case ${comparison.caseId} · ${comparison.mode} · ${comparison.state}`}
              isSelected={comparison.id === active?.id}
              onClick={() => onSelectComparison(comparison.id)}
              endContent={
                <Token
                  label={comparison.state}
                  color={comparison.state === "completed" ? "green" : "yellow"}
                  size="sm"
                />
              }
            />
          ))}
        </List>
      )}
      {active && detail && (
        <VStack gap={2}>
          <Heading level={4}>Paired receipt</Heading>
          <MetadataList columns="multi">
            <MetadataListItem label="Baseline digest">
              {active.baselineExecutableDigest}
            </MetadataListItem>
            <MetadataListItem label="Candidate digest">
              {active.candidateExecutableDigest}
            </MetadataListItem>
            <MetadataListItem label="Baseline job">{active.baselineJobId}</MetadataListItem>
            <MetadataListItem label="Candidate job">{active.candidateJobId}</MetadataListItem>
            <MetadataListItem label="Baseline run">
              {detail.baselineJob.runId ?? "Unavailable"}
            </MetadataListItem>
            <MetadataListItem label="Candidate run">
              {detail.candidateJob.runId ?? "Unavailable"}
            </MetadataListItem>
            <MetadataListItem label="Execution">
              {active.execution ? JSON.stringify(active.execution) : "Unavailable"}
            </MetadataListItem>
            <MetadataListItem label="Limitations">
              {active.limitations.join(", ") || "None recorded"}
            </MetadataListItem>
          </MetadataList>
          <SubjectEvidence
            label="Baseline"
            detail={detail.subjects.baseline}
            attempt={detail.baselineAttempt}
          />
          <SubjectEvidence
            label="Candidate"
            detail={detail.subjects.candidate}
            attempt={detail.candidateAttempt}
          />
          <Heading level={5}>Semantic definition diff</Heading>
          {detail.semanticDiff.truncated && (
            <Banner
              status="warning"
              title="Diff truncated"
              description="Only the bounded semantic diff entries are available."
            />
          )}
          <CodeBlock language="json" code={JSON.stringify(detail.semanticDiff.entries, null, 2)} />
          {["created", "running", "waiting_human"].includes(active.state) && (
            <Button
              label="Reconcile comparison"
              variant="secondary"
              isDisabled={pending}
              onClick={() => onReconcile(active)}
            />
          )}
        </VStack>
      )}
    </VStack>
  );
}
