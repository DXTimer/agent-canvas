/**
 * Workstreams: the operator surface for the durable workflow kernel.
 *
 * Frame (budgeted before content, per the Astryx layout contract):
 *   header  auto   — identity, counts, PR launch, manual refresh
 *   content flex   — dense grouped rows, edge-to-edge, no cards
 *   end     400px  — inspector for the selected durable outcome
 *
 * Narrow-viewport contract: below the inspector budget the panel is not
 * squeezed; the view switches to one region at a time, so a selected run shows
 * the inspector full width with an explicit control back to the list. Clipping
 * the inspector would make the gate controls unreachable, which is the one thing
 * this view exists to do.
 *
 * Scope: inspection plus the two manual controls the daemon actually exposes —
 * start a PR-readiness run, resolve an open decision. No effect worker, no
 * claiming, no polling, no timers.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  CircleCheck,
  ClipboardList,
  GitPullRequest,
  Inbox,
  RefreshCw,
  ShieldQuestion,
  Workflow,
} from "lucide-react";
import type {
  GitHubPullRequestRecord,
  ProcedureRun,
  WorkflowEffectRecord,
  WorkflowJournaledSignal,
  WorkflowProcedureDefinitionSummary,
  WorkflowReplayAudit,
  Workstream,
} from "@agent-canvas/shared";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutHeader, LayoutPanel } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { Selector } from "@astryxdesign/core/Selector";
import { Spinner } from "@astryxdesign/core/Spinner";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot, type StatusDotVariant } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { jsonRequestStatus } from "../data/client-request";
import { workflowApi } from "../data/client-workflows";
import {
  createSelectionGuard,
  decisionDeliveryId,
  evidenceRows,
  executorLinks,
  groupRunsByOutcome,
  openDecisions,
  pullRequestChoices,
  resolvedDecisions,
  retryableDelivery,
  runFrontier,
  runOutcome,
  shortSha,
  stepLabel,
  subjectLabel,
  workstreamOf,
  type WorkstreamOutcome,
} from "./workstreams-view-model";

const INSPECTOR_WIDTH = 400;

/**
 * The width below which the list and the inspector stop fitting side by side.
 * Exported so the region budget and the media query that switches on it stay a
 * single number rather than two that can drift apart.
 */
export const WORKSTREAMS_NARROW_BREAKPOINT_PX = 900;

export type WorkstreamsViewProps = {
  /** Persisted pull requests already loaded from the real bootstrap snapshot. */
  pullRequests: readonly GitHubPullRequestRecord[];
  /** Durable selection, owned by the route so it survives reload and restart. */
  selectedRunId?: string;
  onSelectRun: (runId: string | undefined) => void;
  /** Navigate to a linked executor session through Agent Canvas's own router. */
  onOpenSession?: (sessionId: string) => void;
  /** Narrow viewports show one region at a time rather than clipping. */
  isNarrow?: boolean;
};

type RunDetail = {
  run: ProcedureRun;
  signals: WorkflowJournaledSignal[];
  effects: WorkflowEffectRecord[];
  audit: WorkflowReplayAudit;
};

/** Published definitions, keyed so a run can name its procedure in words. */
type DefinitionIndex = Map<string, WorkflowProcedureDefinitionSummary>;

function definitionKey(procedureId: string, version: number) {
  return `${procedureId}@${version}`;
}

type LoadState = "idle" | "loading" | "ready" | "error";

function outcomeVariant(outcome: WorkstreamOutcome): StatusDotVariant {
  switch (outcome) {
    case "gated":
      return "warning";
    case "running":
      return "accent";
    case "waiting":
      return "neutral";
    case "succeeded":
      return "success";
    case "failed":
      return "error";
  }
}

function errorText(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

export function WorkstreamsView({
  pullRequests,
  selectedRunId,
  onSelectRun,
  onOpenSession,
  isNarrow = false,
}: WorkstreamsViewProps) {
  const [listState, setListState] = useState<LoadState>("idle");
  const [listError, setListError] = useState("");
  const [runs, setRuns] = useState<ProcedureRun[]>([]);
  const [workstreams, setWorkstreams] = useState<Workstream[]>([]);
  const [definitions, setDefinitions] = useState<DefinitionIndex>(new Map());

  const [detailState, setDetailState] = useState<LoadState>("idle");
  const [detailError, setDetailError] = useState("");
  const [detailMissing, setDetailMissing] = useState(false);
  const [detail, setDetail] = useState<RunDetail | undefined>();

  const [busy, setBusy] = useState("");
  const [actionError, setActionError] = useState("");
  const [actionNotice, setActionNotice] = useState("");
  const [deniedNotice, setDeniedNotice] = useState("");
  const [choiceId, setChoiceId] = useState("");

  // Live ordering guard. It must hold the CURRENT selection by reference: a
  // closure capturing the selection a request was issued for could only compare
  // that value against itself, so a slow response for run A would repaint the
  // inspector after the operator had already moved to run B.
  const guard = useRef(createSelectionGuard(selectedRunId ?? ""));
  guard.current.select(selectedRunId ?? "");

  const loadList = useCallback(async () => {
    setListState("loading");
    setListError("");
    try {
      const [runsResponse, workstreamsResponse, definitionsResponse] = await Promise.all([
        workflowApi.runs(),
        workflowApi.workstreams(),
        workflowApi.definitions(),
      ]);
      setRuns(runsResponse.runs);
      setWorkstreams(workstreamsResponse.workstreams);
      setDefinitions(
        new Map(
          definitionsResponse.definitions.map((definition) => [
            definitionKey(definition.procedureId, definition.version),
            definition,
          ]),
        ),
      );
      setListState("ready");
    } catch (reason) {
      setListError(errorText(reason));
      setListState("error");
    }
  }, []);

  const loadDetail = useCallback(async (runId: string) => {
    const request = guard.current.issue();
    setDetailState("loading");
    setDetailError("");
    setDetailMissing(false);
    try {
      const [runResponse, signals, effects, replay] = await Promise.all([
        workflowApi.run(runId),
        workflowApi.signals(runId),
        workflowApi.effects(runId),
        workflowApi.replay(runId),
      ]);
      if (!guard.current.accept(runId, request)) return;
      setDetail({
        run: runResponse.run,
        signals: signals.signals,
        effects: effects.effects,
        audit: replay.audit,
      });
      setDetailState("ready");
    } catch (reason) {
      if (!guard.current.accept(runId, request)) return;
      if (jsonRequestStatus(reason) === 404) {
        setDetail(undefined);
        setDetailMissing(true);
        setDetailState("ready");
        return;
      }
      setDetailError(errorText(reason));
      setDetailState("error");
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (!selectedRunId) {
      setDetail(undefined);
      setDetailMissing(false);
      setDetailState("idle");
      return;
    }
    void loadDetail(selectedRunId);
  }, [selectedRunId, loadDetail]);

  const refresh = useCallback(async () => {
    await loadList();
    if (selectedRunId) await loadDetail(selectedRunId);
  }, [loadList, loadDetail, selectedRunId]);

  const groups = useMemo(() => groupRunsByOutcome(runs), [runs]);
  const choices = useMemo(() => pullRequestChoices(pullRequests, runs), [pullRequests, runs]);
  const chosen = choices.find((choice) => choice.id === choiceId);

  const startRun = useCallback(async () => {
    if (!chosen) return;
    setBusy("start");
    setActionError("");
    setActionNotice("");
    setDeniedNotice("");
    try {
      // The operator picked a readable PR; its durable id and head SHA travel
      // internally from the persisted record.
      const response = await workflowApi.startPrReadiness({
        subject: { kind: "pull_request", pullRequestId: chosen.id },
        headSha: chosen.headSha,
      });
      setActionNotice(`Started readiness for ${chosen.label}`);
      setChoiceId("");
      await loadList();
      onSelectRun(response.run.id);
    } catch (reason) {
      const status = jsonRequestStatus(reason);
      if (status === 403) setDeniedNotice(errorText(reason));
      else setActionError(errorText(reason));
    } finally {
      setBusy("");
    }
  }, [chosen, loadList, onSelectRun]);

  const deliverDecision = useCallback(
    async (
      decisionRequestId: string,
      optionId: string,
      optionLabel: string,
      mode: "resolve" | "retry" = "resolve",
    ) => {
      if (!detail) return;
      setBusy(`${mode === "retry" ? "retry" : "decision"}:${optionId}`);
      setActionError("");
      setActionNotice("");
      setDeniedNotice("");
      try {
        // Stable by construction: the same decision and option always produce
        // the same delivery id, so retrying this exact intent is idempotent.
        const sourceEventId = decisionDeliveryId(decisionRequestId, optionId);
        const response = await workflowApi.deliverSignal(detail.run.id, {
          type: "human.decision_recorded",
          source: "human_control",
          sourceEventId,
          deliveredBy: "manual",
          subject: detail.run.subject,
          decisionRequestId,
          optionId,
          observedAt: new Date().toISOString(),
        });
        setActionNotice(
          response.applied
            ? `Applied “${optionLabel}” as delivery ${sourceEventId}`
            : `Already recorded (${response.ignoredReason ?? "not applied"}) — delivery ${sourceEventId} was not processed twice`,
        );
        await loadList();
        await loadDetail(detail.run.id);
      } catch (reason) {
        const status = jsonRequestStatus(reason);
        if (status === 403) setDeniedNotice(errorText(reason));
        else setActionError(errorText(reason));
      } finally {
        setBusy("");
      }
    },
    [detail, loadDetail, loadList],
  );

  const showList = !isNarrow || !selectedRunId;
  const showInspector = !isNarrow || Boolean(selectedRunId);

  const listRegion = (
    <LayoutContent padding={0} isScrollable>
      {listState === "loading" && runs.length === 0 ? (
        <VStack gap={2} padding={6} hAlign="center">
          <Spinner size="md" label="Loading workstreams" />
          <Text type="supporting" color="secondary">
            Loading workstreams from the daemon…
          </Text>
        </VStack>
      ) : listState === "error" ? (
        <VStack padding={4}>
          <Banner
            status="error"
            title="Could not load workstreams"
            description={listError}
            endContent={
              <Button label="Retry" variant="secondary" onClick={() => void loadList()} />
            }
          />
        </VStack>
      ) : groups.length === 0 ? (
        <EmptyState
          icon={<Icon icon={Inbox} size="lg" color="secondary" />}
          title="No workstreams yet"
          description="Start pull-request readiness for a tracked pull request to begin supervising it here."
        />
      ) : (
        <VStack gap={0}>
          {groups.map((group) => (
            <VStack key={group.outcome} gap={0}>
              <Divider />
              {/* The group heading is the list's accessible name via `header`. */}
              <List
                density="balanced"
                hasDividers
                header={
                  <HStack gap={2} padding={3} vAlign="center">
                    <StatusDot variant={outcomeVariant(group.outcome)} label={group.label} />
                    <Text type="label" weight="semibold">
                      {group.label}
                    </Text>
                    <Badge label={String(group.runs.length)} />
                  </HStack>
                }
              >
                {group.runs.map((run) => {
                  const frontier = runFrontier(run);
                  const stream = workstreamOf(workstreams, run);
                  return (
                    <ListItem
                      key={run.id}
                      isSelected={run.id === selectedRunId}
                      onClick={() => onSelectRun(run.id)}
                      startContent={
                        <StatusDot
                          variant={outcomeVariant(runOutcome(run))}
                          label={run.status}
                          isPulsing={run.status === "running"}
                        />
                      }
                      label={stream?.title || subjectLabel(run, pullRequests)}
                      description={
                        <VStack gap={0.5}>
                          <Text type="supporting" color="secondary" maxLines={1}>
                            {subjectLabel(run, pullRequests)} · head {shortSha(run.headSha)} ·{" "}
                            {frontier.label}
                          </Text>
                          <Text type="supporting" color="disabled" maxLines={1}>
                            {frontier.reason}
                          </Text>
                        </VStack>
                      }
                      endContent={
                        <Token label={`${run.procedureId} v${run.procedureVersion}`} size="sm" />
                      }
                    />
                  );
                })}
              </List>
            </VStack>
          ))}
        </VStack>
      )}
    </LayoutContent>
  );

  const inspectorBody = () => {
    if (!selectedRunId) {
      return (
        <EmptyState
          isCompact
          icon={<Icon icon={Workflow} size="lg" color="secondary" />}
          title="Select a workstream"
          description="Inspect evidence, decisions, the signal journal, owed effects, and replay diagnostics."
        />
      );
    }
    if (detailMissing) {
      return (
        <VStack gap={3}>
          <Banner
            status="warning"
            title="This run no longer exists"
            description="The selected run was removed or the daemon no longer serves it."
          />
          <Button
            label="Back to workstreams"
            variant="secondary"
            onClick={() => onSelectRun(undefined)}
          />
        </VStack>
      );
    }
    if (detailState === "loading" && !detail) {
      return (
        <VStack gap={2} padding={4} hAlign="center">
          <Spinner size="md" label="Loading run detail" />
          <Text type="supporting" color="secondary">
            Loading run detail…
          </Text>
        </VStack>
      );
    }
    if (detailState === "error") {
      return (
        <Banner
          status="error"
          title="Could not load this run"
          description={detailError}
          endContent={
            <Button
              label="Retry"
              variant="secondary"
              onClick={() => void loadDetail(selectedRunId)}
            />
          }
        />
      );
    }
    if (!detail) return null;
    return (
      <RunInspector
        detail={detail}
        pullRequests={pullRequests}
        workstreams={workstreams}
        definition={definitions.get(
          definitionKey(detail.run.procedureId, detail.run.procedureVersion),
        )}
        busy={busy}
        onResolve={(decisionRequestId, optionId, optionLabel) =>
          deliverDecision(decisionRequestId, optionId, optionLabel, "resolve")
        }
        onRetry={(decisionRequestId, optionId, optionLabel) =>
          deliverDecision(decisionRequestId, optionId, optionLabel, "retry")
        }
        onOpenSession={onOpenSession}
      />
    );
  };

  const inspectorRegion = (
    <LayoutPanel
      width={isNarrow ? undefined : INSPECTOR_WIDTH}
      padding={4}
      hasDivider
      isScrollable
      label="Workstream inspector"
    >
      <VStack gap={3}>
        {isNarrow && selectedRunId && (
          <Button
            label="Back to workstreams"
            variant="ghost"
            icon={<Icon icon={ArrowLeft} size="sm" />}
            onClick={() => onSelectRun(undefined)}
          />
        )}
        {inspectorBody()}
      </VStack>
    </LayoutPanel>
  );

  return (
    <Layout
      height="fill"
      header={
        <LayoutHeader hasDivider padding={4}>
          <VStack gap={3}>
            <HStack gap={3} wrap="wrap" vAlign="center">
              <VStack gap={0.5}>
                <Heading level={2}>PR readiness</Heading>
                <Text type="supporting" color="secondary">
                  Durable pull-request readiness supervised by the workflow overseer
                </Text>
              </VStack>
              <StackItem size="fill" />
              <Token label={`${runs.length} runs`} size="sm" />
              <Token label={`${workstreams.length} workstreams`} size="sm" />
              <Button
                label="Refresh"
                variant="ghost"
                icon={<Icon icon={RefreshCw} size="sm" />}
                isDisabled={listState === "loading" || Boolean(busy)}
                onClick={() => void refresh()}
              />
            </HStack>
            <HStack gap={2} wrap="wrap" vAlign="end">
              <StackItem size="fill">
                <Selector
                  label="Pull request"
                  description="Start readiness for a tracked pull request"
                  placeholder={
                    choices.length ? "Select a pull request" : "No tracked pull requests available"
                  }
                  value={choiceId}
                  isDisabled={choices.length === 0 || Boolean(busy)}
                  onChange={(value) => setChoiceId(String(value ?? ""))}
                  options={choices.map((choice) => ({
                    value: choice.id,
                    label: choice.label,
                    description: choice.description,
                  }))}
                />
              </StackItem>
              <Button
                label="Start readiness"
                variant="primary"
                icon={<Icon icon={GitPullRequest} size="sm" />}
                isDisabled={!chosen || Boolean(busy)}
                isLoading={busy === "start"}
                onClick={() => void startRun()}
              />
            </HStack>
            {deniedNotice && (
              <Banner
                status="warning"
                title="This host refused the change"
                description={deniedNotice}
              />
            )}
            {actionError && (
              <Banner status="error" title="Workflow action failed" description={actionError} />
            )}
            {actionNotice && <Banner status="success" title={actionNotice} />}
          </VStack>
        </LayoutHeader>
      }
      content={
        <Layout
          height="fill"
          content={showList ? listRegion : inspectorRegion}
          end={showList && showInspector ? inspectorRegion : undefined}
        />
      }
    />
  );
}

function RunInspector({
  detail,
  pullRequests,
  workstreams,
  definition,
  busy,
  onResolve,
  onRetry,
  onOpenSession,
}: {
  detail: RunDetail;
  pullRequests: readonly GitHubPullRequestRecord[];
  workstreams: readonly Workstream[];
  definition?: WorkflowProcedureDefinitionSummary;
  busy: string;
  onResolve: (decisionRequestId: string, optionId: string, optionLabel: string) => Promise<void>;
  /** Re-issue the identical durable delivery for an already-resolved decision. */
  onRetry: (decisionRequestId: string, optionId: string, optionLabel: string) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
}) {
  const { run, signals, effects, audit } = detail;
  const frontier = runFrontier(run);
  const stream = workstreamOf(workstreams, run);
  const rows = evidenceRows(run);
  const open = openDecisions(run);
  const resolved = resolvedDecisions(run);
  const links = executorLinks(run);
  const pullRequest = pullRequests.find((candidate) => candidate.id === run.subject.pullRequestId);

  return (
    <VStack gap={4}>
      <VStack gap={1}>
        <HStack gap={2} vAlign="center">
          <StatusDot variant={outcomeVariant(runOutcome(run))} label={run.status} />
          <Heading level={3}>{stream?.title || subjectLabel(run, pullRequests)}</Heading>
        </HStack>
        <Text type="supporting" color="secondary">
          {frontier.label} — {frontier.reason}
        </Text>
      </VStack>

      <MetadataList title="Durable identity" label={{ position: "start", width: 140 }}>
        <MetadataListItem label="Subject">
          {pullRequest
            ? `${pullRequest.repositoryFullName} #${pullRequest.number}`
            : run.subject.pullRequestId}
        </MetadataListItem>
        {pullRequest && <MetadataListItem label="Title">{pullRequest.title}</MetadataListItem>}
        <MetadataListItem label="Procedure">
          <VStack gap={0.5}>
            {/* The published definition's own title, so the procedure reads as
                words rather than only as a slug and a digest. */}
            <Text type="body">{definition?.title ?? run.procedureId}</Text>
            <HStack gap={2} vAlign="center" wrap="wrap">
              <Token label={`${run.procedureId} v${run.procedureVersion}`} size="sm" />
              {definition && definition.digest !== run.procedureDigest && (
                <Token label="definition drift" size="sm" />
              )}
            </HStack>
            {definition?.description && (
              <Text type="supporting" color="secondary">
                {definition.description}
              </Text>
            )}
          </VStack>
        </MetadataListItem>
        <MetadataListItem label="Digest">
          <Text type="supporting" color="secondary">
            {run.procedureDigest}
          </Text>
        </MetadataListItem>
        <MetadataListItem label="Head SHA">
          <Token label={shortSha(run.headSha)} size="sm" />
        </MetadataListItem>
        <MetadataListItem label="Revision">{String(run.revision)}</MetadataListItem>
        {run.terminalReason && (
          <MetadataListItem label="Terminal reason">{run.terminalReason}</MetadataListItem>
        )}
        <MetadataListItem label="Run id">
          <Text type="supporting" color="disabled">
            {run.id}
          </Text>
        </MetadataListItem>
      </MetadataList>

      {open.length > 0 && (
        <VStack gap={2}>
          <HStack gap={2} vAlign="center">
            <Icon icon={ShieldQuestion} size="sm" color="secondary" />
            <Text type="label" weight="semibold">
              Open decision
            </Text>
          </HStack>
          {open.map((decision) => (
            <VStack key={decision.id} gap={2}>
              <Text type="body">{decision.question}</Text>
              <Text type="supporting" color="secondary">
                Asked about head {shortSha(decision.headSha)}
              </Text>
              <HStack gap={2} wrap="wrap">
                {decision.options.map((option) => (
                  <Button
                    key={option.id}
                    label={option.label}
                    variant={option.outcome === "approve" ? "primary" : "secondary"}
                    isDisabled={Boolean(busy)}
                    isLoading={busy === `decision:${option.id}`}
                    onClick={() => void onResolve(decision.id, option.id, option.label)}
                  />
                ))}
              </HStack>
              <Text type="supporting" color="disabled">
                Delivery id {decisionDeliveryId(decision.id, decision.options[0]?.id ?? "")} —
                retrying the same choice is idempotent.
              </Text>
            </VStack>
          ))}
        </VStack>
      )}

      <MetadataList title="Steps" label={{ position: "start", width: 140 }}>
        {run.steps.map((step) => (
          <MetadataListItem key={step.stepId} label={stepLabel(step)}>
            <VStack gap={0.5}>
              <HStack gap={2} vAlign="center">
                <StatusDot
                  variant={
                    step.status === "failed"
                      ? "error"
                      : step.status === "succeeded"
                        ? "success"
                        : "neutral"
                  }
                  label={step.status}
                />
                <Text type="supporting">{step.status.replaceAll("_", " ")}</Text>
              </HStack>
              {step.attempts.length > 0 && (
                <Text type="supporting" color="disabled">
                  {step.attempts.length} attempt{step.attempts.length === 1 ? "" : "s"} ·{" "}
                  {step.attempts
                    .map(
                      (attempt) =>
                        `#${attempt.attempt} ${attempt.status} @ ${shortSha(attempt.headSha)}`,
                    )
                    .join(" · ")}
                </Text>
              )}
            </VStack>
          </MetadataListItem>
        ))}
      </MetadataList>

      <MetadataList title="Evidence" label={{ position: "start", width: 140 }}>
        {rows.length === 0 ? (
          <MetadataListItem label="None">
            <Text type="supporting" color="secondary">
              No evidence recorded yet.
            </Text>
          </MetadataListItem>
        ) : (
          rows.map((row) => (
            <MetadataListItem key={row.evidence.id} label={row.evidence.kind.replaceAll("_", " ")}>
              <HStack gap={2} vAlign="center" wrap="wrap">
                <StatusDot
                  variant={row.isValidHere ? "success" : "warning"}
                  label={row.isValidHere ? "valid here" : "not valid at this head"}
                />
                <Text type="supporting">{row.evidence.state}</Text>
                <Token label={row.scopeLabel} size="sm" />
                {row.evidence.invalidationReason && (
                  <Text type="supporting" color="disabled">
                    {row.evidence.invalidationReason}
                  </Text>
                )}
              </HStack>
            </MetadataListItem>
          ))
        )}
      </MetadataList>

      {resolved.length > 0 && (
        <MetadataList title="Resolved decisions" label={{ position: "start", width: 140 }}>
          {resolved.map((decision) => {
            const retry = retryableDelivery(decision);
            return (
              <MetadataListItem key={decision.id} label={decision.status}>
                <VStack gap={1}>
                  <Text type="supporting" color="secondary">
                    {decision.selectedOptionId ?? "—"}
                    {decision.decidedBy ? ` by ${decision.decidedBy}` : ""}
                    {decision.note ? ` · ${decision.note}` : ""}
                  </Text>
                  {/* Re-issuing the identical durable delivery is how an operator
                      confirms the kernel refuses it rather than resolving twice.
                      Absent when the resolved choice cannot be mapped back to a
                      real option, because then the delivery id would name an
                      intent nobody expressed. */}
                  {retry && (
                    <VStack gap={0.5}>
                      <Button
                        label={`Retry delivery of “${retry.optionLabel}”`}
                        variant="ghost"
                        size="sm"
                        isDisabled={Boolean(busy)}
                        isLoading={busy === `retry:${retry.optionId}`}
                        onClick={() =>
                          void onRetry(retry.decisionRequestId, retry.optionId, retry.optionLabel)
                        }
                      />
                      <Text type="supporting" color="disabled">
                        Sends {retry.deliveryId} again
                      </Text>
                    </VStack>
                  )}
                </VStack>
              </MetadataListItem>
            );
          })}
        </MetadataList>
      )}

      <MetadataList
        title="Signal journal"
        label={{ position: "start", width: 140 }}
        maxNumOfItems={8}
      >
        {signals.length === 0 ? (
          <MetadataListItem label="Empty">
            <Text type="supporting" color="secondary">
              No signals have been folded into this run.
            </Text>
          </MetadataListItem>
        ) : (
          signals.map((entry) => (
            <MetadataListItem key={entry.sequence} label={`#${entry.sequence}`}>
              <VStack gap={0.5}>
                <Text type="supporting">{entry.signal.type}</Text>
                <Text type="supporting" color="disabled" maxLines={1}>
                  {entry.signal.source} · {entry.signalKey}
                </Text>
              </VStack>
            </MetadataListItem>
          ))
        )}
      </MetadataList>

      <MetadataList title="Effect outbox" label={{ position: "start", width: 140 }}>
        {effects.length === 0 ? (
          <MetadataListItem label="Empty">
            <Text type="supporting" color="secondary">
              This run owes no effects.
            </Text>
          </MetadataListItem>
        ) : (
          effects.map((effect) => (
            <MetadataListItem key={effect.id} label={effect.effect.kind.replaceAll("_", " ")}>
              <HStack gap={2} vAlign="center" wrap="wrap">
                <StatusDot
                  variant={
                    effect.status === "failed"
                      ? "error"
                      : effect.status === "completed"
                        ? "success"
                        : effect.status === "leased"
                          ? "accent"
                          : "neutral"
                  }
                  label={effect.status}
                />
                <Text type="supporting">{effect.status}</Text>
                <Text type="supporting" color="disabled">
                  {effect.attempts} attempt{effect.attempts === 1 ? "" : "s"}
                </Text>
              </HStack>
            </MetadataListItem>
          ))
        )}
      </MetadataList>

      <VStack gap={2}>
        <HStack gap={2} vAlign="center">
          <Icon icon={ClipboardList} size="sm" color="secondary" />
          <Text type="label" weight="semibold">
            Replay diagnostics
          </Text>
        </HStack>
        {audit.matches ? (
          <HStack gap={2} vAlign="center">
            <Icon icon={CircleCheck} size="sm" color="success" />
            <Text type="supporting">
              Replaying {audit.signalCount} journal entr{audit.signalCount === 1 ? "y" : "ies"}{" "}
              reproduces the stored projection exactly.
            </Text>
          </HStack>
        ) : (
          <Banner
            status="warning"
            title="Replay does not match the stored projection"
            description={`Differences: ${audit.differences.join(", ") || "unspecified"}. Stored effects ${audit.storedEffectIds.length}, replayed ${audit.replayedEffectIds.length}. This is a diagnostic; nothing was repaired.`}
          />
        )}
      </VStack>

      {links.length > 0 && (
        <MetadataList title="Linked executor sessions" label={{ position: "start", width: 140 }}>
          {links.map((link) => (
            <MetadataListItem
              key={`${link.stepId}-${link.attempt}`}
              label={stepLabel({
                stepId: link.stepId,
                kind: "agent",
                status: "running",
                attempts: [],
                updatedAt: "",
              })}
            >
              <Button
                label={`Open session ${link.sessionId.slice(0, 8)}`}
                variant="ghost"
                size="sm"
                isDisabled={!onOpenSession}
                onClick={() => onOpenSession?.(link.sessionId)}
              />
            </MetadataListItem>
          ))}
        </MetadataList>
      )}
    </VStack>
  );
}
