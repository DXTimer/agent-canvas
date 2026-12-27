import { useCallback, useEffect, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { List, ListItem } from "@astryxdesign/core/List";
import { VStack, HStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token } from "@astryxdesign/core/Token";
import {
  validateWorkflowJsonValue,
  type WorkflowExecutableDocumentV5,
  type WorkflowPrimitiveInspection,
  type WorkflowStateAddress,
  type WorkflowStateRecord,
  type WorkflowStateHistoryRecord,
  type WorkflowVersion,
} from "@agent-canvas/shared";
import { WorkflowPrimitiveDeploymentPanel } from "./WorkflowPrimitiveDeploymentPanel";
import { workflowPrimitivesApi } from "../data/client-workflow-primitives";
import { jsonRequestStatus } from "../data/client-request";

const addressOf = ({
  workflowId,
  scope,
  namespace,
  key,
  runId,
}: WorkflowStateRecord): WorkflowStateAddress => ({
  workflowId,
  scope,
  namespace,
  key,
  ...(runId ? { runId } : {}),
});
const identity = (record: WorkflowStateRecord) => JSON.stringify(addressOf(record));
/** Uses the existing 360px inspector region; rows wrap within its scrollable width. */
export function WorkflowPrimitivesInspector({
  workflowId,
  executable,
  onInspectRun,
  activeVersion,
}: {
  workflowId: string;
  executable: WorkflowExecutableDocumentV5;
  onInspectRun?: (id: string) => void;
  activeVersion?: WorkflowVersion;
}) {
  const [data, setData] = useState<WorkflowPrimitiveInspection>();
  const [selected, setSelected] = useState<WorkflowStateRecord>();
  const [history, setHistory] = useState<WorkflowStateHistoryRecord[]>([]);
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [conflicted, setConflicted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [artifact, setArtifact] = useState<{ label: string; content: string }>();
  const [resumeReasons, setResumeReasons] = useState<Record<string, string>>({});
  const [scheduleReasons, setScheduleReasons] = useState<Record<string, string>>({});
  const refresh = useCallback(async () => {
    const result = await workflowPrimitivesApi.inspect(workflowId);
    setData(result);
    return result;
  }, [workflowId]);
  useEffect(() => {
    const load = () => {
      void refresh().catch((error: unknown) => setError(String(error)));
    };
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [refresh]);
  const select = async (record: WorkflowStateRecord) => {
    setSelected(record);
    setValue(JSON.stringify(record.value, null, 2));
    setReason("");
    setConflicted(false);
    setError("");
    try {
      setHistory((await workflowPrimitivesApi.history(addressOf(record))).history);
    } catch (error) {
      setError(String(error));
    }
  };
  const save = async () => {
    if (!selected || !reason.trim() || conflicted) return;
    setBusy(true);
    setError("");
    try {
      const parsed: unknown = JSON.parse(value);
      const declaration = executable.primitives.state.find(
        (entry) => entry.scope === selected.scope && entry.namespace === selected.namespace,
      );
      if (!declaration)
        throw new Error("This namespace is not declared in the displayed workflow version.");
      const issues = validateWorkflowJsonValue(declaration.schema, parsed, "state");
      if (issues.length) throw new Error(issues.map((issue) => issue.message).join(" "));
      const result = await workflowPrimitivesApi.commit({
        workflowId,
        idempotencyKey: crypto.randomUUID(),
        writes: [
          { address: addressOf(selected), expectedRevision: selected.revision, value: parsed },
        ],
        emit: [],
        reason,
      });
      await refresh();
      if (result.records[0]) await select(result.records[0]);
    } catch (error) {
      setError(String(error));
      if (jsonRequestStatus(error) === 409) setConflicted(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <VStack gap={3}>
      <Heading level={4}>State and event processing</Heading>
      <WorkflowPrimitiveDeploymentPanel
        workflowId={workflowId}
        activeVersion={activeVersion}
        deployments={data?.deployments ?? []}
        onChanged={refresh}
      />
      {artifact && (
        <VStack gap={2}>
          <CodeBlock
            title={artifact.label}
            code={artifact.content}
            language="plaintext"
            width="100%"
            isWrapped
            size="sm"
          />
          <Button
            label="Close plan content"
            size="sm"
            variant="ghost"
            clickAction={() => setArtifact(undefined)}
          />
        </VStack>
      )}
      {error && (
        <Banner
          status="error"
          title={conflicted ? "State changed while you were editing" : "Operation needs attention"}
          description={error}
        />
      )}
      <List header="Scripts and environments" density="compact" hasDividers>
        {executable.steps
          .filter((step) => step.kind === "script")
          .map((step) => (
            <ListItem
              key={step.id}
              label={step.title}
              description={`${step.environment.id}@${step.environment.version} · ${step.script.kind === "asset" ? step.script.reference.digest : `Generated from ${step.script.inputId}`}`}
              endContent={
                step.script.kind === "asset" && (
                  <Button
                    label="Read script"
                    size="sm"
                    variant="ghost"
                    clickAction={async () => {
                      if (step.script.kind !== "asset") return;
                      try {
                        const result = await workflowPrimitivesApi.script(
                          workflowId,
                          step.script.reference.id,
                          step.script.reference.digest,
                        );
                        setArtifact({
                          label: `${step.title} · ${result.digest}`,
                          content: result.content,
                        });
                      } catch (error) {
                        setError(String(error));
                      }
                    }}
                  />
                )
              }
            />
          ))}
      </List>
      <List header="Runtime requirements" density="compact" hasDividers>
        {data?.environments?.map((environment) => (
          <ListItem
            key={`${environment.id}:${environment.version}`}
            label={`${environment.id}@${environment.version}`}
            description={
              environment.diagnostic ??
              (environment.profile
                ? `${environment.profile.runtime} · ${environment.profile.execution.kind} · ${environment.digest}`
                : "Environment unavailable")
            }
            endContent={
              <HStack gap={2}>
                <Token label={environment.status} />
                <Button
                  label="Prepare"
                  size="sm"
                  variant="ghost"
                  isDisabled={busy || environment.status === "ready"}
                  clickAction={async () => {
                    setBusy(true);
                    try {
                      await workflowPrimitivesApi.prepare(
                        workflowId,
                        environment.id,
                        environment.version,
                      );
                      await refresh();
                    } catch (error) {
                      setError(String(error));
                    } finally {
                      setBusy(false);
                    }
                  }}
                />
              </HStack>
            }
          />
        ))}
      </List>
      <List header="Script executions" density="compact" hasDividers>
        {data?.scripts?.map((script) => (
          <ListItem
            key={script.id}
            label={`${script.stepId ?? "Scheduled poll"} · ${script.state}`}
            description={
              <VStack gap={2}>
                <Text type="supporting" wordBreak="break-all">
                  {script.id} · {script.scriptDigest} · {script.environmentDigest}
                </Text>
                <Button
                  label="Inspect process and output"
                  size="sm"
                  variant="ghost"
                  clickAction={() =>
                    setArtifact({
                      label: script.id,
                      content: JSON.stringify(
                        { process: script.processIdentity, result: script.result },
                        null,
                        2,
                      ),
                    })
                  }
                />
                {script.logs.map((log) => (
                  <Button
                    key={`${log.stream}:${log.ordinal}`}
                    label={`${log.stream} · chunk ${log.ordinal} · ${log.sizeBytes} bytes`}
                    size="sm"
                    variant="ghost"
                    clickAction={async () => {
                      try {
                        const result = await workflowPrimitivesApi.log(
                          workflowId,
                          script.id,
                          log.blobDigest,
                        );
                        setArtifact({
                          label: `${script.id} · ${log.stream} · ${log.ordinal}`,
                          content: result.content,
                        });
                      } catch (error) {
                        setError(String(error));
                      }
                    }}
                  />
                ))}
              </VStack>
            }
          />
        ))}
      </List>
      <List header="Schedules" density="compact" hasDividers>
        {data?.schedules.map((schedule) => (
          <ListItem
            key={schedule.id}
            label={schedule.id}
            description={
              <VStack gap={2}>
                <Text type="supporting">Next check: {schedule.next_at}</Text>
                {schedule.attempt_result_json && (
                  <Text type="supporting" wordBreak="break-all">
                    {schedule.attempt_result_json}
                  </Text>
                )}
                {schedule.fence && schedule.attempt_status === "needs_attention" && (
                  <>
                    <Text type="supporting">
                      Reconcile the interrupted poll's external effects before clearing its
                      reservation. The schedule will remain paused.
                    </Text>
                    <TextInput
                      label="Polling recovery audit reason"
                      value={scheduleReasons[schedule.id] ?? ""}
                      onChange={(value) =>
                        setScheduleReasons((current) => ({ ...current, [schedule.id]: value }))
                      }
                    />
                    <Button
                      label="Record polling reconciliation"
                      variant="secondary"
                      isDisabled={!scheduleReasons[schedule.id]?.trim()}
                      clickAction={async () => {
                        try {
                          await workflowPrimitivesApi.reconcileSchedule(
                            workflowId,
                            schedule.id,
                            schedule.fence!,
                            scheduleReasons[schedule.id]!,
                          );
                          await refresh();
                        } catch (error) {
                          setError(String(error));
                        }
                      }}
                    />
                  </>
                )}
              </VStack>
            }
            endContent={
              <HStack gap={2}>
                <Token
                  label={
                    schedule.fence ? "Attempt reserved" : schedule.enabled ? "Enabled" : "Paused"
                  }
                />
                <Button
                  label={schedule.enabled ? "Pause" : "Resume"}
                  size="sm"
                  variant="ghost"
                  isDisabled={Boolean(schedule.fence)}
                  clickAction={async () => {
                    try {
                      await workflowPrimitivesApi.schedule(
                        workflowId,
                        schedule.id,
                        !schedule.enabled,
                      );
                      await refresh();
                    } catch (error) {
                      setError(String(error));
                    }
                  }}
                />
              </HStack>
            }
          />
        ))}
      </List>
      <List header="Persistent runs" density="compact" hasDividers>
        {data?.instances.map((instance) => (
          <ListItem
            key={instance.runId}
            label={instance.key}
            description={
              <VStack gap={2}>
                <Text type="supporting" wordBreak="break-all">
                  {instance.runId} · {instance.inbox.length} queued events ·{" "}
                  {instance.backlog.length} events for the next run · {instance.handlers.length}{" "}
                  handler executions
                </Text>
                <Token
                  label={
                    instance.phase === "executing"
                      ? "Executing"
                      : instance.phase === "paused"
                        ? "Paused"
                        : instance.phase === "closed"
                          ? "Closed after recovery"
                          : instance.phase === "succeeded"
                            ? "Completed"
                            : instance.approval?.status === "open"
                              ? "Awaiting approval"
                              : "Refreshing"
                  }
                />
                {instance.inbox.some((event) => event.diagnostic) && (
                  <Text type="supporting">
                    {instance.inbox.find((event) => event.diagnostic)?.diagnostic}
                  </Text>
                )}
                {instance.diagnostic && (
                  <Banner
                    status="warning"
                    title="Recovery required"
                    description={instance.diagnostic}
                  />
                )}
                {instance.phase === "paused" && (
                  <VStack gap={2}>
                    <TextInput
                      label="Recovery audit reason"
                      value={resumeReasons[instance.runId] ?? ""}
                      changeAction={(value) =>
                        setResumeReasons((prior) => ({ ...prior, [instance.runId]: value }))
                      }
                    />
                    <Button
                      label="Resume after reconciliation"
                      size="sm"
                      variant="secondary"
                      isDisabled={!resumeReasons[instance.runId]?.trim()}
                      clickAction={async () => {
                        try {
                          await workflowPrimitivesApi.resume(
                            workflowId,
                            instance.runId,
                            resumeReasons[instance.runId]!,
                          );
                          await refresh();
                        } catch (error) {
                          setError(String(error));
                        }
                      }}
                    />
                    <Text type="supporting">
                      If the root and its handlers have stopped, you can close this run after
                      reconciling its side effects and resume queued changes. This preserves the
                      failed plan and does not retry its approved execution.
                    </Text>
                    <Button
                      label="Close stopped run and resume queued changes"
                      variant="secondary"
                      isDisabled={!resumeReasons[instance.runId]?.trim()}
                      clickAction={async () => {
                        try {
                          await workflowPrimitivesApi.closeAndResumeBacklog(
                            workflowId,
                            instance.runId,
                            resumeReasons[instance.runId]!,
                          );
                          await refresh();
                        } catch (error) {
                          setError(String(error));
                        }
                      }}
                    />
                  </VStack>
                )}
                {onInspectRun && (
                  <Button
                    label="Inspect root run"
                    size="sm"
                    variant="ghost"
                    clickAction={() => onInspectRun(instance.runId)}
                  />
                )}
                {instance.artifacts.map((revision) => (
                  <Button
                    key={`${revision.name}:${revision.revision}`}
                    label={`Review ${revision.name} · revision ${revision.revision}`}
                    size="sm"
                    variant="ghost"
                    clickAction={async () => {
                      try {
                        const result = await workflowPrimitivesApi.artifact(
                          workflowId,
                          instance.runId,
                          revision.name,
                          revision.revision,
                        );
                        setArtifact({
                          label: `${revision.name} · revision ${revision.revision} · ${result.digest}`,
                          content: result.content,
                        });
                      } catch (error) {
                        setError(String(error));
                      }
                    }}
                  />
                ))}
                {(instance.inbox.length > 0 || instance.backlog.length > 0) && (
                  <List header="Queued events" density="compact" hasDividers>
                    {[...instance.inbox, ...instance.backlog].map((event) => (
                      <ListItem
                        key={event.sequence}
                        label={`${event.type} · ${event.eventId}`}
                        description={
                          event.diagnostic ??
                          `${event.acceptedAt} · ${JSON.stringify(event.payload)}`
                        }
                      />
                    ))}
                  </List>
                )}
                {instance.handlers.length > 0 && (
                  <List header="Handler history" density="compact" hasDividers>
                    {instance.handlers.map((handler) => (
                      <ListItem
                        key={handler.fence}
                        label={handler.status}
                        description={handler.started_at}
                        endContent={
                          onInspectRun ? (
                            <Button
                              label="Inspect handler"
                              size="sm"
                              variant="ghost"
                              isDisabled={!JSON.parse(handler.execution_ids_json).length}
                              clickAction={() => {
                                const ids = JSON.parse(handler.execution_ids_json) as string[];
                                if (ids[0]) onInspectRun(ids[0]);
                              }}
                            />
                          ) : undefined
                        }
                      />
                    ))}
                  </List>
                )}
                {instance.approval && (
                  <Text type="supporting" wordBreak="break-all">
                    {instance.approval.question} · snapshot {instance.approval.snapshotDigest}
                  </Text>
                )}
                {instance.approval?.status === "open" && (
                  <Button
                    label="Approve current plan"
                    size="sm"
                    clickAction={async () => {
                      try {
                        await workflowPrimitivesApi.approve(
                          instance.runId,
                          instance.approval!.id,
                          instance.approval!.revision,
                          instance.approval!.snapshotDigest,
                        );
                        setError("");
                      } catch (error) {
                        setError(`The plan could not be approved. ${String(error)}`);
                      }
                      await refresh();
                    }}
                  />
                )}
              </VStack>
            }
          />
        ))}
      </List>
      <List header="State records" density="compact" hasDividers>
        {data?.state.map((record) => (
          <ListItem
            key={identity(record)}
            label={`${record.namespace} / ${record.key}`}
            description={`${record.scope} · revision ${record.revision}`}
            isSelected={selected ? identity(record) === identity(selected) : false}
            onClick={() => void select(record)}
          />
        ))}
      </List>
      {selected && (
        <VStack gap={2}>
          <TextArea
            label="State JSON"
            value={value}
            onChange={setValue}
            rows={8}
            hasSpellCheck={false}
          />
          <TextInput label="Reason for change" value={reason} onChange={setReason} isRequired />
          <Text type="supporting">
            Saving creates an audit revision and refreshes any pending plan that uses this record.
            Approved execution inputs stay frozen.
          </Text>
          <HStack gap={2} wrap="wrap">
            <Button
              label={`Save revision ${selected.revision + 1}`}
              isLoading={busy}
              isDisabled={!reason.trim() || conflicted}
              clickAction={save}
            />
            <Button
              label="Reload current record"
              variant="ghost"
              clickAction={async () => {
                const current = (await refresh()).state.find(
                  (record) => identity(record) === identity(selected),
                );
                if (current) await select(current);
              }}
            />
          </HStack>
          <List header="State history" density="compact" hasDividers>
            {[...history].reverse().map((record) => (
              <ListItem
                key={record.revision}
                label={`Revision ${record.revision} · ${record.actor.id}`}
                description={`${record.updatedAt} · ${record.reason ?? record.executionId ?? "Workflow update"}`}
              />
            ))}
          </List>
        </VStack>
      )}
    </VStack>
  );
}
