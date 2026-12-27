import type { WorkflowExecutionRun } from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { List, ListItem } from "@astryxdesign/core/List";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token, type TokenColor } from "@astryxdesign/core/Token";
import type { WorkflowChildRunInspection } from "./workflow-run-inspection-model";

function statusColor(status: string): TokenColor {
  if (["succeeded", "matched", "resolved"].includes(status)) return "green";
  if (["failed", "cancelled", "timed_out"].includes(status)) return "red";
  if (["needs_attention", "waiting_human", "exhausted", "open"].includes(status)) return "yellow";
  return "blue";
}

function Status({ value }: { value: string }) {
  return <Token label={value.replaceAll("_", " ")} color={statusColor(value)} size="sm" />;
}

export function workflowControlRunSummary(run: WorkflowExecutionRun): string | undefined {
  if (
    (run.versionSnapshot.executable.documentSchemaVersion !== 3 &&
      run.versionSnapshot.executable.documentSchemaVersion !== 4) ||
    !run.control
  )
    return;
  const repeat = run.control.repeats.find((item) => item.runId === run.id);
  if (repeat)
    return `Repeat ${repeat.status.replaceAll("_", " ")} · ${repeat.completedIterations}/${repeat.maxIterations} iterations completed`;
  const wait = run.control.waits.find((item) => item.runId === run.id);
  if (wait)
    return `External wait ${wait.status.replaceAll("_", " ")} · ${wait.eventContract.capabilityId}`;
  const invocation = run.control.invocations.find((item) => item.parentRunId === run.id);
  if (invocation)
    return `Child run ${invocation.status.replaceAll("_", " ")} · ${invocation.childRunId}`;
}

/** Read-only presentation of admitted v3 control records. Never infers execution from authored v4. */
export function WorkflowControlRunInspector({
  run,
  onOpenRun,
  childRuns = [],
  onOpenSession,
}: {
  run: WorkflowExecutionRun;
  onOpenRun?: (runId: string) => void;
  childRuns?: readonly WorkflowChildRunInspection[];
  onOpenSession?: (sessionId: string) => void;
}) {
  if (
    (run.versionSnapshot.executable.documentSchemaVersion !== 3 &&
      run.versionSnapshot.executable.documentSchemaVersion !== 4) ||
    !run.control
  )
    return null;
  const { control } = run;
  const title = (stepId: string) =>
    run.versionSnapshot.executable.steps.find((step) => step.id === stepId)?.title ?? stepId;
  const invocations = control.invocations.filter((item) => item.parentRunId === run.id);
  const repeats = control.repeats.filter((item) => item.runId === run.id);
  const waits = control.waits.filter((item) => item.runId === run.id);
  const recoveries = control.recoveries.filter((item) => item.runId === run.id);
  return (
    <VStack gap={3}>
      <Heading level={3}>Workflow controls</Heading>
      <MetadataList label={{ position: "start" }}>
        <MetadataListItem label="Reservations in this run">{invocations.length}</MetadataListItem>
        <MetadataListItem label="Child-run limit for the root">
          {control.closure.limits.maxTotalChildRuns}
        </MetadataListItem>
      </MetadataList>
      {repeats.map((repeat) => (
        <VStack key={repeat.stepId} gap={2}>
          <HStack gap={2} vAlign="center" wrap="wrap">
            <Heading level={4}>Repeat · {title(repeat.stepId)}</Heading>
            <Status value={repeat.status} />
          </HStack>
          <MetadataList label={{ position: "start" }}>
            <MetadataListItem label="Iterations reserved">
              {repeat.startedIterations} / {repeat.maxIterations}
            </MetadataListItem>
            <MetadataListItem label="Iterations completed">
              {repeat.completedIterations} / {repeat.maxIterations}
            </MetadataListItem>
            <MetadataListItem label="Iterations remaining">
              {Math.max(0, repeat.maxIterations - repeat.startedIterations)}
            </MetadataListItem>
            <MetadataListItem label="Deadline">{repeat.deadlineAt}</MetadataListItem>
          </MetadataList>
          <List header="Completed iteration history" hasDividers density="compact">
            {repeat.iterations.map((iteration) => (
              <ListItem
                key={iteration.invocationId}
                label={`Iteration ${iteration.iteration}`}
                description={
                  <Text type="supporting">
                    {iteration.stop.kind === "evaluated"
                      ? `Stop condition ${iteration.stop.matched ? "matched" : "did not match"} · value ${iteration.stop.valueJson}`
                      : `Stop condition not evaluated · ${iteration.stop.reason.replaceAll("_", " ")}`}{" "}
                    · completed {iteration.completedAt}
                  </Text>
                }
                endContent={
                  <Button
                    label={`Open iteration ${iteration.iteration}: ${iteration.childRunId}`}
                    size="sm"
                    variant="ghost"
                    isDisabled={!onOpenRun}
                    onClick={() => onOpenRun?.(iteration.childRunId)}
                  />
                }
              />
            ))}
          </List>
          {!repeat.iterations.length && (
            <Text type="supporting" color="secondary">
              No completed iterations yet.
            </Text>
          )}
        </VStack>
      ))}
      <List header="Child run reservations" hasDividers density="compact">
        {invocations.map((invocation) => (
          <ListItem
            key={invocation.id}
            label={
              repeats.some((repeat) => repeat.stepId === invocation.parentStepId)
                ? `${title(invocation.parentStepId)} · iteration ${invocation.iteration}`
                : `Invoke · ${title(invocation.parentStepId)}`
            }
            description={
              <VStack gap={1}>
                <Text type="supporting">Reservation {invocation.id}</Text>
                <Text type="supporting">
                  {invocation.target.workflowId} · v{invocation.target.version} ·{" "}
                  {invocation.target.digest}
                </Text>
                <Text type="supporting">
                  Reserved {invocation.reservedAt} · started {invocation.startedAt ?? "Not started"}{" "}
                  · completed {invocation.completedAt ?? "Not completed"}
                </Text>
                <Text type="supporting" color="secondary">
                  Open the child run to inspect its progress, human decisions, and linked executor
                  sessions.
                </Text>
                <Button
                  label={`Open child run: ${invocation.childRunId}`}
                  variant="ghost"
                  size="sm"
                  isDisabled={!onOpenRun}
                  onClick={() => onOpenRun?.(invocation.childRunId)}
                />
                {childRuns
                  .filter((child) => child.runId === invocation.childRunId)
                  .map((child) => (
                    <VStack key={child.runId} gap={1}>
                      {child.issue && (
                        <Text type="supporting" color="secondary">
                          Child details unavailable: {child.issue}
                        </Text>
                      )}
                      {child.detail && (
                        <>
                          <HStack gap={2} vAlign="center">
                            <Text type="supporting">Child run status</Text>
                            <Status value={child.detail.run.status} />
                          </HStack>
                          {child.detail.run.decisions
                            .filter((decision) => decision.status === "open")
                            .map((decision) => (
                              <Banner
                                key={decision.id}
                                status="warning"
                                title="Child decision needed"
                                description={decision.question}
                                endContent={
                                  <Button
                                    label={`Review decision: ${decision.id}`}
                                    size="sm"
                                    variant="secondary"
                                    isDisabled={!onOpenRun}
                                    onClick={() => onOpenRun?.(child.runId)}
                                  />
                                }
                              />
                            ))}
                          {child.detail.executorSessions.map((session) => (
                            <Button
                              key={session.executorId}
                              label={`Open child session: ${session.sessionId}`}
                              size="sm"
                              variant="ghost"
                              isDisabled={!onOpenSession}
                              onClick={() => onOpenSession?.(session.sessionId)}
                            />
                          ))}
                        </>
                      )}
                    </VStack>
                  ))}
              </VStack>
            }
            endContent={<Status value={invocation.status} />}
          />
        ))}
      </List>
      {!invocations.length && (
        <Text type="supporting" color="secondary">
          No child runs have been reserved for this run.
        </Text>
      )}
      {waits.map((wait) => (
        <VStack key={wait.id} gap={2}>
          <HStack gap={2} vAlign="center" wrap="wrap">
            <Heading level={4}>External wait · {title(wait.stepId)}</Heading>
            <Status value={wait.status} />
          </HStack>
          <MetadataList label={{ position: "start" }}>
            <MetadataListItem label="Wait id">{wait.id}</MetadataListItem>
            <MetadataListItem label="Integration">{wait.integrationId}</MetadataListItem>
            <MetadataListItem label="Event contract">
              {wait.eventContract.capabilityId}@{wait.eventContract.version}
            </MetadataListItem>
            <MetadataListItem label="Correlation">
              {wait.correlation.kind} · {wait.correlation.keyJson}
            </MetadataListItem>
            <MetadataListItem label="Opened">{wait.openedAt}</MetadataListItem>
            <MetadataListItem label="Accept events after">{wait.notBeforeAt}</MetadataListItem>
            <MetadataListItem label="Deadline">{wait.deadlineAt}</MetadataListItem>
            <MetadataListItem label="Applicability">
              {wait.applicability.kind === "run"
                ? "This run"
                : `${wait.applicability.contextId}@${wait.applicability.revisionId}`}
            </MetadataListItem>
            <MetadataListItem label="Resolved">
              {wait.resolvedAt ?? "Not resolved"}
            </MetadataListItem>
            <MetadataListItem label="Matched fact">
              {wait.status === "matched" ? wait.matchedFactId : "No match recorded"}
            </MetadataListItem>
            {wait.status === "matched" && (
              <>
                <MetadataListItem label="Matched receipt">{wait.matchedReceiptId}</MetadataListItem>
                <MetadataListItem label="Match observed">{wait.matchedObservedAt}</MetadataListItem>
                <MetadataListItem label="Match accepted">{wait.matchedAcceptedAt}</MetadataListItem>
              </>
            )}
          </MetadataList>
        </VStack>
      ))}
      {recoveries.length > 0 && (
        <VStack gap={2}>
          <Heading level={4}>Control attention</Heading>
          {recoveries.map((recovery) => (
            <Banner
              key={recovery.id}
              status={recovery.status === "open" ? "warning" : "info"}
              title={`${title(recovery.stepId)} · ${recovery.kind.replaceAll("_", " ")}`}
              description={
                <VStack gap={1}>
                  <Text>{recovery.reason}</Text>
                  <Text type="supporting">Attention {recovery.id}</Text>
                  <Status value={recovery.status} />
                  <Text type="supporting">
                    Opened {recovery.openedAt} · resolved {recovery.resolvedAt ?? "Not resolved"}
                  </Text>
                  <Text type="supporting">
                    {recovery.status === "open"
                      ? `Available recovery actions: ${recovery.allowedActions.map((action) => action.replaceAll("_", " ")).join(", ") || "None"}. Review this run in workflow attention before resolving it.`
                      : "This attention record is closed."}
                  </Text>
                </VStack>
              }
            />
          ))}
        </VStack>
      )}
    </VStack>
  );
}
