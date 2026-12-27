import type {
  WorkflowEvaluationAttempt,
  WorkflowEvaluationMode,
  WorkflowImprovementProposal,
  WorkflowImprovementSourceSelection,
  WorkflowImprovementSourceSnapshot,
} from "@agent-canvas/shared";
import {
  workflowEvaluationApplicability,
  workflowProposalApplicability,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { List, ListItem } from "@astryxdesign/core/List";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Table, proportional, type TableColumn } from "@astryxdesign/core/Table";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token, type TokenColor } from "@astryxdesign/core/Token";

export type WorkflowImprovementSourceOption = {
  selection: WorkflowImprovementSourceSelection;
  label: string;
  description?: string;
};

export type WorkflowImprovementSourceSelectorProps = {
  sources: readonly WorkflowImprovementSourceOption[];
  selectedSources: readonly WorkflowImprovementSourceSelection[];
  disabled?: boolean;
  disabledReason?: string;
  onSelectedSourcesChange: (next: readonly WorkflowImprovementSourceSelection[]) => void;
};

export type WorkflowImprovementProposalPanelProps = {
  proposals: readonly WorkflowImprovementProposal[];
  sourceSnapshots: readonly WorkflowImprovementSourceSnapshot[];
  selectedProposalId?: string;
  current: {
    draftRevision: number;
    layoutRevision: number;
    version?: number;
    executableDigest?: string;
  };
  disabled?: boolean;
  onSelectProposal: (proposalId: string | undefined) => void;
  onApplyProposal: (proposal: WorkflowImprovementProposal) => void;
};

export type WorkflowEvaluationComparisonProps = {
  attempts: readonly WorkflowEvaluationAttempt[];
  currentExecutableDigest: string;
  caseRevisions: Readonly<Record<string, number | undefined>>;
};

type EvaluationRow = Record<string, unknown> & {
  id: string;
  mode: WorkflowEvaluationMode;
  status: WorkflowEvaluationAttempt["status"];
  applicable: boolean;
  verified: boolean;
  digest: string;
  case: string;
  provider: string;
  duration: string;
  cost: string;
  interventions: string;
  artifacts: string;
  evidence: string;
};

function sourceKey(selection: WorkflowImprovementSourceSelection) {
  return selection.kind === "session"
    ? `session:${selection.sessionId}`
    : `workflow_run:${selection.runId}`;
}

function sourceType(selection: WorkflowImprovementSourceSelection) {
  return selection.kind === "workflow_run" ? "Workflow run" : "Session";
}

type ProvenanceState = "resolved" | "computed" | "validated" | "grounded" | "unverified_legacy";

function provenanceState(value: object): ProvenanceState {
  const state = (value as Record<string, unknown>).provenanceState;
  return state === "resolved" ||
    state === "computed" ||
    state === "validated" ||
    state === "grounded" ||
    state === "unverified_legacy"
    ? state
    : "unverified_legacy";
}

function hasProposedExecutableDigest(proposal: WorkflowImprovementProposal | undefined) {
  if (!proposal) return false;
  const digest = (proposal as Record<string, unknown>).proposedExecutableDigest;
  return typeof digest === "string" && digest.length > 0;
}

function structuralDiffIds(proposal: WorkflowImprovementProposal, field: string) {
  const value = (proposal.structuralDiff as Record<string, unknown>)[field];
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? (value as readonly string[])
    : [];
}

function proposalReason(reason: "draft_changed" | "layout_changed" | "version_changed") {
  if (reason === "draft_changed") return "The workflow draft changed after this proposal was made.";
  if (reason === "layout_changed")
    return "The workflow layout changed after this proposal was made.";
  return "The active workflow version changed after this proposal was made.";
}

function statusColor(status: WorkflowEvaluationAttempt["status"]): TokenColor {
  if (status === "completed") return "green";
  if (status === "failed") return "red";
  return "yellow";
}

function modeLabel(mode: WorkflowEvaluationMode) {
  if (mode === "recorded_replay") return "Recorded replay";
  if (mode === "real_provider") return "Real provider";
  return "Isolated";
}

function formatDuration(durationMs: number | undefined) {
  if (durationMs === undefined) return "—";
  if (durationMs < 1_000) return `${durationMs} ms`;
  return `${(durationMs / 1_000).toFixed(durationMs % 1_000 === 0 ? 0 : 1)} s`;
}

function formatCost(costUsd: number | undefined) {
  return costUsd === undefined ? "—" : `$${costUsd.toFixed(3)}`;
}

function evidenceLabel(attempt: WorkflowEvaluationAttempt, applicable: boolean, verified: boolean) {
  if (!verified) return "Unverified legacy evidence";
  if (!applicable) return "Stale evidence";
  if (attempt.missingEvidence.length) return `Missing: ${attempt.missingEvidence.join(", ")}`;
  if (attempt.mode === "recorded_replay") return "Replay only — not provider proof";
  return "Evidence captured";
}

function structuralDiffRows(proposal: WorkflowImprovementProposal) {
  const diff = proposal.structuralDiff;
  return [
    ["Steps added", diff.addedStepIds],
    ["Steps removed", diff.removedStepIds],
    ["Steps changed", diff.changedStepIds],
    ["Bindings added", diff.addedBindingIds],
    ["Bindings removed", diff.removedBindingIds],
    ["Bindings changed", structuralDiffIds(proposal, "changedBindingIds")],
    ["Layout steps added", structuralDiffIds(proposal, "addedLayoutStepIds")],
    ["Layout steps removed", structuralDiffIds(proposal, "removedLayoutStepIds")],
    ["Layout steps changed", structuralDiffIds(proposal, "changedLayoutStepIds")],
    ["Layout groups added", structuralDiffIds(proposal, "addedLayoutGroupIds")],
    ["Layout groups removed", structuralDiffIds(proposal, "removedLayoutGroupIds")],
    ["Layout groups changed", structuralDiffIds(proposal, "changedLayoutGroupIds")],
  ] as const;
}

export function WorkflowImprovementSourceSelector({
  sources,
  selectedSources,
  disabled = false,
  disabledReason,
  onSelectedSourcesChange,
}: WorkflowImprovementSourceSelectorProps) {
  const selected = new Set(selectedSources.map(sourceKey));

  const toggle = (selection: WorkflowImprovementSourceSelection) => {
    if (disabled) return;
    const key = sourceKey(selection);
    const next = selected.has(key)
      ? selectedSources.filter((candidate) => sourceKey(candidate) !== key)
      : [...selectedSources, selection];
    onSelectedSourcesChange(next);
  };

  return (
    <VStack gap={3}>
      <VStack gap={0.5}>
        <Heading level={3}>Source material</Heading>
        <Text type="supporting" color="secondary">
          Select prior sessions or workflow runs to include in an extraction request.
        </Text>
      </VStack>
      {disabledReason && (
        <Banner status="warning" title="Sources are unavailable" description={disabledReason} />
      )}
      {!sources.length ? (
        <EmptyState
          isCompact
          title="No source material"
          description="Prior sessions and workflow runs will appear when the source query returns them."
        />
      ) : (
        <List hasDividers density="compact">
          {sources.map((source) => {
            const isSelected = selected.has(sourceKey(source.selection));
            return (
              <ListItem
                key={sourceKey(source.selection)}
                label={source.label}
                description={source.description ?? sourceType(source.selection)}
                isSelected={isSelected}
                onClick={disabled ? undefined : () => toggle(source.selection)}
                endContent={
                  <Token
                    label={isSelected ? "Selected" : sourceType(source.selection)}
                    color={isSelected ? "green" : "gray"}
                    size="sm"
                  />
                }
              />
            );
          })}
        </List>
      )}
    </VStack>
  );
}

export function WorkflowImprovementProposalPanel({
  proposals,
  sourceSnapshots,
  selectedProposalId,
  current,
  disabled = false,
  onSelectProposal,
  onApplyProposal,
}: WorkflowImprovementProposalPanelProps) {
  const selectedProposal =
    proposals.find((proposal) => proposal.id === selectedProposalId) ?? proposals[0];
  const applicability = selectedProposal
    ? workflowProposalApplicability(selectedProposal, current)
    : undefined;
  const snapshots = new Map(sourceSnapshots.map((snapshot) => [snapshot.id, snapshot]));
  const verified =
    hasProposedExecutableDigest(selectedProposal) &&
    provenanceState(selectedProposal) !== "unverified_legacy";
  const applyDisabled = disabled || !applicability?.applicable || !verified;
  const applyReason = disabled
    ? "Workflow changes are currently unavailable."
    : !verified
      ? "This proposal has no verified proposed executable digest and cannot be applied."
      : applicability && !applicability.applicable
        ? proposalReason(applicability.reason)
        : undefined;

  return (
    <HStack gap={0}>
      <StackItem size="fill">
        <VStack gap={3}>
          <VStack gap={0.5}>
            <Heading level={3}>Improvement proposals</Heading>
            <Text type="supporting" color="secondary">
              Applying a proposal updates the draft only. It never activates a workflow version.
            </Text>
          </VStack>
          {!proposals.length ? (
            <EmptyState
              isCompact
              title="No improvement proposals"
              description="A proposal will appear here after the authoring flow records one."
            />
          ) : (
            <List hasDividers density="compact">
              {proposals.map((proposal) => {
                const proposalVerified =
                  hasProposedExecutableDigest(proposal) &&
                  provenanceState(proposal) !== "unverified_legacy";
                const proposalCurrent = workflowProposalApplicability(proposal, current).applicable;
                return (
                  <ListItem
                    key={proposal.id}
                    label={`Proposal ${proposal.id.slice(0, 8)}`}
                    description={`Draft ${proposal.baseDraftRevision} · ${proposal.createdBy.kind} ${proposal.createdBy.id} · ${proposal.createdAt}`}
                    isSelected={proposal.id === selectedProposal?.id}
                    onClick={() => onSelectProposal(proposal.id)}
                    endContent={
                      <Token
                        label={
                          proposalVerified ? (proposalCurrent ? "Current" : "Stale") : "Unverified"
                        }
                        color={proposalVerified && proposalCurrent ? "green" : "yellow"}
                        size="sm"
                      />
                    }
                  />
                );
              })}
            </List>
          )}
        </VStack>
      </StackItem>
      {selectedProposal && (
        <StackItem size="fill">
          <VStack gap={3} padding={3}>
            <HStack gap={2} wrap="wrap" vAlign="center">
              <Heading level={3}>Proposal detail</Heading>
              <Token
                label={
                  verified ? (applicability?.applicable ? "Ready to apply" : "Stale") : "Unverified"
                }
                color={verified && applicability?.applicable ? "green" : "yellow"}
                size="sm"
              />
            </HStack>
            {applyReason && (
              <Banner
                status="warning"
                title="Proposal cannot be applied"
                description={applyReason}
              />
            )}
            <Text>{selectedProposal.rationale}</Text>
            <MetadataList title="Base" label={{ position: "start" }}>
              <MetadataListItem label="Draft revision">
                {selectedProposal.baseDraftRevision}
              </MetadataListItem>
              <MetadataListItem label="Layout revision">
                {selectedProposal.baseLayoutRevision}
              </MetadataListItem>
              <MetadataListItem label="Version">
                {selectedProposal.baseVersion ?? "Draft only"}
              </MetadataListItem>
              <MetadataListItem label="Digest">
                {selectedProposal.baseExecutableDigest ?? "Not pinned"}
              </MetadataListItem>
              <MetadataListItem label="Proposed digest">
                {selectedProposal.proposedExecutableDigest ?? "Not computed"}
              </MetadataListItem>
              <MetadataListItem label="Created by">
                {selectedProposal.createdBy.kind} · {selectedProposal.createdBy.id}
              </MetadataListItem>
            </MetadataList>
            <Divider />
            <Heading level={4}>Structural diff</Heading>
            <Text type="supporting" color="secondary">
              This proposal separates executable and layout changes so visual arrangement never
              changes workflow behavior on its own.
            </Text>
            <MetadataList title="Changes" label={{ position: "start" }}>
              {structuralDiffRows(selectedProposal).map(([label, ids]) => (
                <MetadataListItem key={label} label={label}>
                  {ids.length ? ids.join(", ") : "None"}
                </MetadataListItem>
              ))}
              <MetadataListItem label="Policies">
                {selectedProposal.structuralDiff.policiesChanged ? "Changed" : "Unchanged"}
              </MetadataListItem>
            </MetadataList>
            <Heading level={4}>Atomic mutations</Heading>
            <Text type="supporting" color="secondary">
              Review the exact behavior and layout mutations that will be applied to the draft.
            </Text>
            <CodeBlock
              code={JSON.stringify(selectedProposal.mutations, null, 2)}
              language="json"
              title="Proposed draft mutations"
              container="section"
              width="100%"
              isWrapped
              isCollapsible
            />
            <Heading level={4}>Provenance</Heading>
            {!selectedProposal.sourceSnapshotIds.length ? (
              <Text type="supporting" color="secondary">
                No captured source snapshots are attached to this proposal.
              </Text>
            ) : (
              <List hasDividers density="compact">
                {selectedProposal.sourceSnapshotIds.map((snapshotId) => {
                  const snapshot = snapshots.get(snapshotId);
                  return (
                    <ListItem
                      key={snapshotId}
                      label={snapshot?.summary ?? snapshotId}
                      description={
                        snapshot
                          ? `${snapshot.sources.length} source${snapshot.sources.length === 1 ? "" : "s"} · ${snapshot.digest}`
                          : "Source snapshot is unavailable"
                      }
                      endContent={
                        <Token
                          label={
                            snapshot
                              ? provenanceState(snapshot) === "unverified_legacy"
                                ? "Unverified"
                                : "Captured"
                              : "Missing"
                          }
                          color={
                            snapshot && provenanceState(snapshot) !== "unverified_legacy"
                              ? "blue"
                              : "yellow"
                          }
                          size="sm"
                        />
                      }
                    />
                  );
                })}
              </List>
            )}
            {selectedProposal.sourceSnapshotIds.map((snapshotId) => {
              const snapshot = snapshots.get(snapshotId);
              return snapshot ? (
                <CodeBlock
                  key={`${snapshotId}:record`}
                  code={JSON.stringify(snapshot, null, 2)}
                  language="json"
                  title={`Source snapshot ${snapshot.id}`}
                  container="section"
                  width="100%"
                  isWrapped
                  isCollapsible
                />
              ) : null;
            })}
            <Button
              label="Apply proposal to draft"
              isDisabled={applyDisabled}
              tooltip={applyReason}
              onClick={() => onApplyProposal(selectedProposal)}
            />
          </VStack>
        </StackItem>
      )}
    </HStack>
  );
}

export function WorkflowEvaluationComparison({
  attempts,
  currentExecutableDigest,
  caseRevisions,
}: WorkflowEvaluationComparisonProps) {
  const rows: EvaluationRow[] = attempts.map((attempt) => {
    const applicability = workflowEvaluationApplicability(attempt, {
      executableDigest: currentExecutableDigest,
      caseRevision: caseRevisions[attempt.caseId] ?? -1,
    });
    const verified = provenanceState(attempt) !== "unverified_legacy";
    return {
      id: attempt.id,
      mode: attempt.mode,
      status: attempt.status,
      applicable: applicability.applicable,
      verified,
      digest: attempt.executableDigest,
      case: `${attempt.caseId} · r${attempt.caseRevision}`,
      provider:
        attempt.mode === "real_provider"
          ? [attempt.providerInstanceId, attempt.harness].filter(Boolean).join(" · ") ||
            "Not recorded"
          : "—",
      duration: formatDuration(attempt.metrics.durationMs),
      cost: formatCost(attempt.metrics.costUsd),
      interventions:
        attempt.metrics.interventionCount === undefined
          ? "—"
          : String(attempt.metrics.interventionCount),
      artifacts: attempt.artifactIds.length ? attempt.artifactIds.join(", ") : "—",
      evidence: evidenceLabel(attempt, applicability.applicable, verified),
    };
  });
  const columns: TableColumn<EvaluationRow>[] = [
    {
      key: "mode",
      header: "Mode",
      width: proportional(1),
      renderCell: (row) => <Token label={modeLabel(row.mode)} color="blue" size="sm" />,
    },
    {
      key: "status",
      header: "Outcome",
      width: proportional(1),
      renderCell: (row) => <Token label={row.status} color={statusColor(row.status)} size="sm" />,
    },
    { key: "case", header: "Case", width: proportional(1) },
    { key: "duration", header: "Time", width: proportional(1) },
    { key: "cost", header: "Cost", width: proportional(1) },
    { key: "interventions", header: "Interventions", width: proportional(1) },
    { key: "provider", header: "Provider / harness", width: proportional(2) },
    { key: "artifacts", header: "Artifacts", width: proportional(2) },
    {
      key: "evidence",
      header: "Evidence",
      width: proportional(2),
      renderCell: (row) => (
        <VStack gap={0.5}>
          <Token
            label={row.verified ? (row.applicable ? "Current" : "Stale") : "Unverified"}
            color={row.verified && row.applicable ? "green" : "yellow"}
            size="sm"
          />
          <Text type="supporting" color="secondary">
            {row.evidence}
          </Text>
        </VStack>
      ),
    },
  ];

  return (
    <VStack gap={3}>
      <VStack gap={0.5}>
        <Heading level={3}>Evaluation comparison</Heading>
        <Text type="supporting" color="secondary">
          Replay validates recorded routing only; it does not prove a provider or harness
          integration.
        </Text>
      </VStack>
      {!rows.length ? (
        <EmptyState
          isCompact
          title="No evaluation results"
          description="Completed, failed, and inconclusive evaluation attempts appear here when they are recorded."
        />
      ) : (
        <Table
          data={rows}
          columns={columns}
          idKey="id"
          density="compact"
          dividers="rows"
          hasHover
          textOverflow="wrap"
        />
      )}
    </VStack>
  );
}
