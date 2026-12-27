import { useId, useState, type ReactNode } from "react";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import type {
  WorkflowExecutionArtifact,
  WorkflowExecutionAttempt,
  WorkflowExecutionRun,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { List, ListItem } from "@astryxdesign/core/List";
import { Markdown } from "@astryxdesign/core/Markdown";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Table, proportional, type TableColumn } from "@astryxdesign/core/Table";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token, type TokenColor } from "@astryxdesign/core/Token";
import { WorkflowControlRunInspector } from "./WorkflowControlRunInspector";
import type { WorkflowChildRunInspection } from "./workflow-run-inspection-model";

export type WorkflowRunExecutorSessionLink = {
  executorId: string;
  sessionId: string;
  label?: string;
};

export type WorkflowRunInspectorProps = {
  run?: WorkflowExecutionRun;
  executorSessions?: readonly WorkflowRunExecutorSessionLink[];
  onOpenSession?: (sessionId: string) => void;
  onOpenRun?: (runId: string) => void;
  childRuns?: readonly WorkflowChildRunInspection[];
};

type AttemptRow = Record<string, unknown> & {
  id: string;
  step: string;
  attempt: number;
  status: WorkflowExecutionAttempt["status"];
  executor: string;
  sessionId?: string;
  context: string;
  started: string;
  finished: string;
};

function prettyJson(value: unknown) {
  return JSON.stringify(value, null, 2);
}

function stepTitle(run: WorkflowExecutionRun, stepId: string) {
  return run.versionSnapshot.executable.steps.find((step) => step.id === stepId)?.title ?? stepId;
}

function statusColor(status: string): TokenColor {
  if (status === "succeeded" || status === "valid" || status === "resolved") return "green";
  if (status === "failed" || status === "cancelled" || status === "stale") return "red";
  if (
    status === "waiting_human" ||
    status === "needs_attention" ||
    status === "unknown_completion" ||
    status === "open"
  ) {
    return "yellow";
  }
  return "blue";
}

function applicabilityLabel(applicability: WorkflowExecutionArtifact["applicability"]) {
  if (applicability.kind === "run") return "Run";
  if (applicability.kind === "context_revision")
    return `Context ${applicability.contextId}@${applicability.revisionId}`;
  return `Workflow v${applicability.version} · ${applicability.digest}`;
}

function artifactMarkdown(artifact: WorkflowExecutionArtifact) {
  return artifact.kind === "markdown" || artifact.mediaType === "text/markdown";
}

function actorLabel(actor: { kind: string; id: string } | undefined) {
  return actor ? `${actor.kind} · ${actor.id}` : "Unavailable";
}

function ControlledDisclosure({
  title,
  isOpen,
  onOpenChange,
  children,
}: {
  title: string;
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  children: ReactNode;
}) {
  const contentId = useId();
  return (
    <VStack gap={1}>
      <Button
        label={title}
        variant="ghost"
        size="sm"
        aria-expanded={isOpen}
        aria-controls={contentId}
        onClick={() => onOpenChange(!isOpen)}
      />
      {isOpen && (
        <VStack id={contentId} gap={1}>
          {children}
        </VStack>
      )}
    </VStack>
  );
}

function attemptRows(
  run: WorkflowExecutionRun,
  links: readonly WorkflowRunExecutorSessionLink[],
): AttemptRow[] {
  const sessionByExecutor = new Map(links.map((link) => [link.executorId, link]));
  return run.attempts.map((attempt) => {
    const linkedSession = attempt.executorId
      ? sessionByExecutor.get(attempt.executorId)
      : undefined;
    return {
      id: attempt.id,
      step: stepTitle(run, attempt.stepId),
      attempt: attempt.attempt,
      status: attempt.status,
      executor:
        linkedSession?.label ?? linkedSession?.sessionId ?? attempt.executorId ?? "Unavailable",
      ...(linkedSession ? { sessionId: linkedSession.sessionId } : {}),
      context: attempt.execution?.contextId ?? "Unavailable",
      started: attempt.startedAt,
      finished: attempt.completedAt ?? "In progress",
    };
  });
}

function JsonDisclosure({
  title,
  value,
  isOpen,
  onOpenChange,
}: {
  title: string;
  value: unknown;
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
}) {
  return (
    <ControlledDisclosure title={title} isOpen={isOpen} onOpenChange={onOpenChange}>
      <CodeBlock
        code={prettyJson(value)}
        language="json"
        title={title}
        container="section"
        isWrapped
      />
    </ControlledDisclosure>
  );
}

export function WorkflowRunInspector({
  run,
  executorSessions = [],
  onOpenSession,
  onOpenRun,
  childRuns,
}: WorkflowRunInspectorProps) {
  const [openSections, setOpenSections] = useState<ReadonlySet<string>>(() => new Set());
  const disclosure = (id: string) => ({
    isOpen: openSections.has(id),
    onOpenChange: (isOpen: boolean) =>
      setOpenSections((current) => {
        const next = new Set(current);
        if (isOpen) next.add(id);
        else next.delete(id);
        return next;
      }),
  });

  if (!run) {
    return (
      <EmptyState
        title="Choose a run"
        description="Pinned inputs, step outputs, attempts, decisions, evidence, and artifacts appear here."
      />
    );
  }

  const linksByExecutor = new Map(executorSessions.map((link) => [link.executorId, link]));
  const rows = attemptRows(run, executorSessions);
  const columns: TableColumn<AttemptRow>[] = [
    { key: "step", header: "Step", width: proportional(2) },
    { key: "attempt", header: "Attempt", width: proportional(1) },
    {
      key: "status",
      header: "Status",
      width: proportional(1),
      renderCell: (row) => (
        <Token label={row.status.replace("_", " ")} color={statusColor(row.status)} size="sm" />
      ),
    },
    {
      key: "executor",
      header: "Executor session",
      width: proportional(2),
      renderCell: (row) =>
        row.sessionId && onOpenSession ? (
          <Button
            label={`Open linked session: ${row.executor}`}
            size="sm"
            variant="ghost"
            onClick={() => onOpenSession(row.sessionId!)}
          />
        ) : (
          <Text type="supporting">{row.executor}</Text>
        ),
    },
    { key: "context", header: "Context", width: proportional(2) },
    { key: "started", header: "Started", width: proportional(2) },
    { key: "finished", header: "Finished", width: proportional(2) },
  ];

  return (
    <VStack gap={4}>
      <HStack gap={2} wrap="wrap" vAlign="center">
        <Heading level={2}>Run {run.id.slice(0, 8)}</Heading>
        <Token label={run.status.replace("_", " ")} color={statusColor(run.status)} size="sm" />
      </HStack>
      {run.cancellationReason && (
        <Banner status="warning" title="Run cancelled" description={run.cancellationReason} />
      )}
      <VStack gap={2}>
        <Heading level={3}>Result</Heading>
        {!run.artifacts.length ? (
          <Text type="supporting" color="secondary">
            {run.completedAt
              ? "This run finished without recording an artifact. Its outputs are below."
              : "Nothing yet. Artifacts appear here as the run produces them."}
          </Text>
        ) : (
          run.artifacts.map((artifact) => (
            <VStack key={artifact.id} gap={1.5}>
              <HStack gap={2} wrap="wrap" vAlign="center">
                <Heading level={4}>{artifact.name}</Heading>
                <Token label={artifact.kind} color="blue" size="sm" />
                <Token label={applicabilityLabel(artifact.applicability)} color="gray" size="sm" />
              </HStack>
              {artifactMarkdown(artifact) && artifact.content ? (
                <Markdown density="compact" headingLevelStart={4} autolink="gfm">
                  {artifact.content}
                </Markdown>
              ) : artifact.content ? (
                <CodeBlock
                  code={artifact.content}
                  language="plaintext"
                  title="Stored artifact"
                  container="section"
                  isWrapped
                />
              ) : artifact.uri ? (
                <Text type="supporting" color="secondary">
                  Artifact URI: {artifact.uri}
                </Text>
              ) : (
                <Text type="supporting" color="secondary">
                  Artifact content is unavailable; digest {artifact.digest} is retained for
                  provenance.
                </Text>
              )}
              <JsonDisclosure
                title="Artifact provenance"
                value={artifact.applicability}
                {...disclosure(`artifact-provenance:${artifact.id}`)}
              />
              <JsonDisclosure
                title="Raw artifact record"
                value={artifact}
                {...disclosure(`artifact-record:${artifact.id}`)}
              />
            </VStack>
          ))
        )}
      </VStack>
      <JsonDisclosure title="Run outputs" value={run.outputs} {...disclosure("run-outputs")} />
      <WorkflowControlRunInspector
        run={run}
        onOpenRun={onOpenRun}
        childRuns={childRuns}
        onOpenSession={onOpenSession}
      />
      <Collapsible trigger="Run details" defaultIsOpen={false}>
        <VStack gap={4}>
          <MetadataList title="Pinned run" label={{ position: "start" }}>
            <MetadataListItem label="Workflow">{run.workflowId}</MetadataListItem>
            <MetadataListItem label="Workflow version">{run.workflowVersion}</MetadataListItem>
            <MetadataListItem label="Digest">{run.workflowDigest}</MetadataListItem>
            <MetadataListItem label="Started by">{actorLabel(run.startedBy)}</MetadataListItem>
            <MetadataListItem label="Started">{run.createdAt}</MetadataListItem>
            <MetadataListItem label="Completed">
              {run.completedAt ?? "Not completed"}
            </MetadataListItem>
          </MetadataList>
          <Heading level={3}>Inputs</Heading>
          <JsonDisclosure title="Run inputs" value={run.inputs} {...disclosure("run-inputs")} />
          <VStack gap={2}>
            <Heading level={3}>Steps</Heading>
            <List hasDividers density="compact">
              {run.steps.map((step) => (
                <ListItem
                  key={step.stepId}
                  label={stepTitle(run, step.stepId)}
                  description={step.error ?? step.summary ?? step.status.replace("_", " ")}
                  endContent={
                    <Token
                      label={step.status.replace("_", " ")}
                      color={statusColor(step.status)}
                      size="sm"
                    />
                  }
                />
              ))}
            </List>
            {run.steps.map((step) => {
              const detail = disclosure(`step:${step.stepId}`);
              return (
                <ControlledDisclosure
                  key={`${step.stepId}:detail`}
                  title={`${stepTitle(run, step.stepId)} input and output`}
                  {...detail}
                >
                  <VStack gap={2}>
                    <JsonDisclosure
                      title="Inputs"
                      value={step.inputs}
                      {...disclosure(`step-inputs:${step.stepId}`)}
                    />
                    <JsonDisclosure
                      title="Outputs"
                      value={step.outputs}
                      {...disclosure(`step-outputs:${step.stepId}`)}
                    />
                  </VStack>
                </ControlledDisclosure>
              );
            })}
          </VStack>
          <Divider />
          <VStack gap={2}>
            <Heading level={3}>Attempts and executor context</Heading>
            {!rows.length ? (
              <Text type="supporting" color="secondary">
                No attempt records are available for this run.
              </Text>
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
            {run.attempts.map((attempt) => {
              const session = attempt.executorId
                ? linksByExecutor.get(attempt.executorId)
                : undefined;
              const detail = disclosure(`attempt:${attempt.id}`);
              return (
                <ControlledDisclosure
                  key={`${attempt.id}:detail`}
                  title={`${stepTitle(run, attempt.stepId)} · attempt ${attempt.attempt} receipt and result`}
                  {...detail}
                >
                  <VStack gap={2}>
                    <MetadataList title="Attempt" label={{ position: "start" }}>
                      <MetadataListItem label="Effect">{attempt.effectId}</MetadataListItem>
                      <MetadataListItem label="Executor receipt">
                        {attempt.executorId ?? "Unavailable"}
                      </MetadataListItem>
                      <MetadataListItem label="Linked session">
                        {session?.sessionId ?? "Unavailable"}
                      </MetadataListItem>
                      <MetadataListItem label="Context">
                        {attempt.execution?.contextId ?? "Unavailable"}
                      </MetadataListItem>
                      <MetadataListItem label="Provider">
                        {attempt.execution?.providerInstanceId ?? "Unavailable"}
                      </MetadataListItem>
                    </MetadataList>
                    {session && onOpenSession && (
                      <Button
                        label={`Open linked session: ${session.label ?? session.sessionId}`}
                        size="sm"
                        variant="secondary"
                        onClick={() => onOpenSession(session.sessionId)}
                      />
                    )}
                    {attempt.error && (
                      <Banner status="error" title="Attempt error" description={attempt.error} />
                    )}
                    <JsonDisclosure
                      title="Reported result"
                      value={attempt.result ?? { status: "Unavailable" }}
                      {...disclosure(`attempt-result:${attempt.id}`)}
                    />
                  </VStack>
                </ControlledDisclosure>
              );
            })}
          </VStack>
          <Divider />
          <VStack gap={2}>
            <Heading level={3}>Human decisions</Heading>
            {!run.decisions.length ? (
              <Text type="supporting" color="secondary">
                This run has no decision records.
              </Text>
            ) : (
              <List hasDividers density="compact">
                {run.decisions.map((decision) => (
                  <ListItem
                    key={decision.id}
                    label={decision.question}
                    description={`${decision.status} · requested ${decision.requestedAt} · ${actorLabel(decision.decidedBy)} · ${decision.resolvedAt ?? "Not resolved"}`}
                    endContent={
                      <Token
                        label={decision.status}
                        color={statusColor(decision.status)}
                        size="sm"
                      />
                    }
                  />
                ))}
              </List>
            )}
            {run.decisions.map((decision) => (
              <JsonDisclosure
                key={`${decision.id}:response`}
                title={`Decision response · ${decision.id}`}
                value={decision.response ?? { status: "Unavailable" }}
                {...disclosure(`decision:${decision.id}`)}
              />
            ))}
          </VStack>
          <Divider />
          <VStack gap={2}>
            <Heading level={3}>Evidence</Heading>
            {!run.evidence.length ? (
              <Text type="supporting" color="secondary">
                No evidence has been recorded for this run.
              </Text>
            ) : (
              <List hasDividers density="compact">
                {run.evidence.map((evidence) => (
                  <ListItem
                    key={evidence.id}
                    label={evidence.kind}
                    description={`${applicabilityLabel(evidence.applicability)} · ${evidence.observedAt}`}
                    endContent={
                      <Token label={evidence.state} color={statusColor(evidence.state)} size="sm" />
                    }
                  />
                ))}
              </List>
            )}
            {run.evidence.map((evidence) => (
              <JsonDisclosure
                key={`${evidence.id}:value`}
                title={`Evidence value · ${evidence.kind}`}
                value={evidence.value}
                {...disclosure(`evidence:${evidence.id}`)}
              />
            ))}
          </VStack>
        </VStack>
      </Collapsible>
    </VStack>
  );
}
