import { useEffect, useMemo, useRef, useState } from "react";
import type {
  WorkflowAuthoredExecutableDocument,
  WorkflowExternalEventTriggerDefinition,
  WorkflowHeraldSourceDetail,
  WorkflowHeraldSourceSummary,
} from "@agent-canvas/shared";
import { GITHUB_ISSUE_OPENED_EVENT_CONTRACT } from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { workflowApi } from "../data/client-workflows";

const eventFields = ["action", "repositoryId", "issueId", "issueNumber"] as const;

const inputSchemaType = (input: { schema: Record<string, unknown> }) =>
  typeof input.schema.type === "string" ? input.schema.type : undefined;

export function workflowExternalTriggerStatusVariant(
  value: string,
): "blue" | "warning" | "error" | "neutral" {
  if (["ready", "passed", "active", "receiving", "acked"].includes(value)) return "blue";
  if (["unknown", "unchecked", "disabled", "enabled", "stale"].includes(value)) return "neutral";
  if (["failed", "blocked", "backing_off", "not_ready"].includes(value)) return "warning";
  return "error";
}

function StateBadge({ label }: { label: string }) {
  return (
    <Badge
      label={label.replaceAll("_", " ")}
      variant={workflowExternalTriggerStatusVariant(label)}
    />
  );
}

function sourceDescription(source: WorkflowHeraldSourceSummary) {
  return `${source.customerId} · ${source.endpointName} · ${source.configuration} · ${source.reception}`;
}

export type WorkflowExternalTriggersPanelProps = {
  workflowId: string;
  activeVersion?: number;
  activeExecutable?: WorkflowAuthoredExecutableDocument;
  onOpenRun: (runId: string) => void;
  /** Off when the host page already titles this section (Settings). */
  showHeading?: boolean;
};

/**
 * Editor-only projection of executable trigger roots. It deliberately has no
 * canvas node ids, positions, or dependency callbacks: selecting a start root
 * must not create Canvas persistence or dependency-edge semantics.
 */
export function WorkflowExternalStartNodePicker({
  executable,
}: {
  executable: WorkflowAuthoredExecutableDocument;
}) {
  const [selectedId, setSelectedId] = useState<string>();
  const triggers = executable.triggers;
  return (
    <VStack gap={2}>
      <VStack gap={1}>
        <Heading level={3}>Workflow start nodes</Heading>
        <Text type="supporting" color="secondary">
          Select an executable trigger root. This selection is an editor projection and does not add
          a Canvas object or dependency edge.
        </Text>
      </VStack>
      <List header="Triggers" density="compact" hasDividers>
        {triggers.map((trigger) => (
          <ListItem
            key={trigger.id}
            label={
              trigger.kind === "manual"
                ? "Manual start"
                : trigger.eventContract.capabilityId + "@" + trigger.eventContract.version
            }
            description={
              trigger.kind === "manual"
                ? "Operator starts this workflow."
                : trigger.predicates.length
                  ? "Predicate-constrained external event."
                  : "External event trigger with typed inputs."
            }
            onClick={() => setSelectedId(trigger.id)}
            endContent={
              selectedId === trigger.id ? <Badge label="Selected" variant="blue" /> : undefined
            }
          />
        ))}
      </List>
    </VStack>
  );
}

export function WorkflowExternalTriggersPanel({
  workflowId,
  activeVersion,
  activeExecutable,
  onOpenRun,
  showHeading = true,
}: WorkflowExternalTriggersPanelProps) {
  const [sources, setSources] = useState<WorkflowHeraldSourceSummary[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [detail, setDetail] = useState<WorkflowHeraldSourceDetail>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const requestGeneration = useRef(0);
  const operationToken = useRef(0);

  const load = async (id?: string) => {
    const generation = ++requestGeneration.current;
    setError("");
    try {
      const response = await workflowApi.heraldSources();
      if (generation !== requestGeneration.current) return;
      setSources([...response.sources]);
      const nextId = id ?? selectedId ?? response.sources[0]?.id ?? "";
      setSelectedId(nextId);
      if (nextId) {
        const selected = await workflowApi.heraldSource(nextId);
        if (generation !== requestGeneration.current) return;
        setDetail(selected.source);
      } else {
        setDetail(undefined);
      }
    } catch (reason) {
      if (generation === requestGeneration.current)
        setError(
          reason instanceof Error ? reason.message : "External trigger sources could not load.",
        );
    }
  };

  useEffect(() => {
    void load();
    // `load` intentionally reads the current selection at invocation time;
    // adding it here would refetch after every selection state update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedTrigger = useMemo<WorkflowExternalEventTriggerDefinition | undefined>(() => {
    const trigger = activeExecutable?.triggers.find(
      (candidate) =>
        candidate.kind === "external_event" &&
        candidate.eventContract.capabilityId === GITHUB_ISSUE_OPENED_EVENT_CONTRACT.capabilityId &&
        candidate.eventContract.version === 1 &&
        candidate.predicates.length === 0,
    );
    return trigger?.kind === "external_event" ? trigger : undefined;
  }, [activeExecutable]);
  const compatible = Boolean(
    activeExecutable?.documentSchemaVersion === 2 &&
    selectedTrigger &&
    selectedTrigger.integrationId === detail?.integrationId,
  );
  const canBind = Boolean(
    detail && activeVersion && compatible && eventFields.every((field) => mapping[field]),
  );

  const perform = async (operation: () => Promise<unknown>, selectedIdForReload = selectedId) => {
    const token = ++operationToken.current;
    const generation = requestGeneration.current;
    setBusy(true);
    setError("");
    try {
      await operation();
      if (generation === requestGeneration.current && token === operationToken.current)
        await load(selectedIdForReload);
    } catch (reason) {
      if (generation === requestGeneration.current && token === operationToken.current)
        setError(reason instanceof Error ? reason.message : "External trigger action failed.");
    } finally {
      if (token === operationToken.current) setBusy(false);
    }
  };

  if (activeExecutable?.documentSchemaVersion === 5) {
    const document = activeExecutable;
    return (
      <VStack gap={3}>
        {showHeading && <Heading level={2}>External triggers</Heading>}
        <Text type="supporting">
          The agent prepares event registrations while building the workflow. Activate checks them
          and enables processing.
        </Text>
        {error && (
          <Banner status="error" title="Event connection needs attention" description={error} />
        )}
        <List density="compact" hasDividers>
          {document.triggers
            .filter((trigger) => trigger.kind === "external_event")
            .map((trigger) => {
              const setup = document.primitives.webhooks?.find(
                (webhook) => webhook.triggerId === trigger.id,
              )?.setup;
              const source = sources.find((source) => source.id === setup?.sourceId);
              const receiving = source?.status === "active" && source.connection === "passed";
              return (
                <ListItem
                  key={trigger.id}
                  label={trigger.id}
                  startContent={
                    <StatusDot
                      variant={receiving ? "success" : "warning"}
                      label={receiving ? "Reception enabled" : "Reception inactive"}
                    />
                  }
                  description={
                    <Text type="supporting">
                      {receiving
                        ? "Event reception is enabled."
                        : !setup
                          ? "This trigger needs preparation. Continue building with the agent."
                          : source
                            ? "Reception is inactive. Activate the prepared workflow to check and enable it."
                            : "The prepared event source is unavailable on this host."}
                    </Text>
                  }
                  endContent={
                    source?.status === "active" ? (
                      <Button
                        label="Check reception"
                        variant="ghost"
                        size="sm"
                        isDisabled={busy}
                        onClick={() =>
                          void perform(() => workflowApi.checkHeraldSource(source.id), source.id)
                        }
                      />
                    ) : undefined
                  }
                />
              );
            })}
        </List>
      </VStack>
    );
  }

  return (
    <VStack gap={4}>
      {showHeading && (
        <VStack gap={1}>
          <Heading level={2}>External triggers</Heading>
          <Text type="supporting" color="secondary">
            Choose an event source and attach it to this workflow's active version, so its events
            start runs.
          </Text>
        </VStack>
      )}
      {error && <Banner status="error" title="External triggers unavailable" description={error} />}
      <HStack gap={4} vAlign="start">
        <StackItem size="fill">
          {sources.length ? (
            <List header="Sources" density="compact" hasDividers>
              {sources.map((source) => (
                <ListItem
                  key={source.id}
                  label={source.label}
                  description={sourceDescription(source)}
                  onClick={() => void load(source.id)}
                  endContent={<StateBadge label={source.readiness} />}
                />
              ))}
            </List>
          ) : (
            <EmptyState
              title="No event sources yet"
              description="An administrator sets up the event relay (Herald) and connects this host to it. Its sources appear here afterwards."
            />
          )}
        </StackItem>
        <StackItem size="fill">
          {detail ? (
            <Card padding={4}>
              <VStack gap={3}>
                <HStack gap={2} vAlign="center" wrap="wrap">
                  <Heading level={3}>{detail.label}</Heading>
                  <StateBadge label={detail.configuration} />
                  <StateBadge label={detail.connection} />
                  <StateBadge label={detail.reception} />
                </HStack>
                <Text type="supporting" color="secondary">
                  Repository {detail.repositoryId} · endpoint {detail.queue.endpointName} · source
                  revision {detail.sourceRevision}
                </Text>
                {!detail.config && (
                  <Banner
                    status="warning"
                    title="Setup required"
                    description="Setting up the relay is done with an administrator. Nothing here asks for secrets."
                  />
                )}
                {detail.config && (
                  <List density="compact" hasDividers>
                    <ListItem label="Data origin" description={detail.config.dataUrl} />
                    <ListItem
                      label="Service pin"
                      description={detail.config.pinnedServiceInstanceId}
                    />
                    <ListItem label="Audience pin" description={detail.config.pinnedAudience} />
                    <ListItem
                      label="Assertion ring"
                      description={String(detail.config.pinnedRingRevision)}
                    />
                    <ListItem
                      label="Assertion keys"
                      description={`${detail.config.pinnedAssertionKeyIds.length} operator-provided key pins`}
                    />
                  </List>
                )}
                <HStack gap={2} wrap="wrap">
                  <Button
                    label="Check connection"
                    variant="secondary"
                    isDisabled={busy}
                    onClick={() => void perform(() => workflowApi.checkHeraldSource(detail.id))}
                  />
                  <Button
                    label={detail.status === "active" ? "Disable reception" : "Enable reception"}
                    variant={detail.status === "active" ? "ghost" : "primary"}
                    isDisabled={
                      busy || (detail.status === "disabled" && detail.readiness !== "ready")
                    }
                    onClick={() =>
                      void perform(() =>
                        workflowApi.setHeraldSourceStatus(detail.id, {
                          expectedSourceRevision: detail.sourceRevision,
                          status: detail.status === "active" ? "disabled" : "active",
                        }),
                      )
                    }
                  />
                </HStack>
                <Divider />
                <VStack gap={2}>
                  <Heading level={4}>Attach to activated workflow</Heading>
                  <Text type="supporting" color="secondary">
                    Draft edits do not change reception. Binding uses the selected activated version
                    and the exact fixed GitHub issue opened contract.
                  </Text>
                  {!workflowId || !activeVersion ? (
                    <Text type="supporting" color="secondary">
                      Choose a workflow with an activated version first.
                    </Text>
                  ) : !compatible ? (
                    <Banner
                      status="warning"
                      title="Unsupported workflow trigger"
                      description="Only schema-v2, predicate-free github.issue.opened@1 triggers with the selected source integration can be attached."
                    />
                  ) : (
                    <VStack gap={2}>
                      {eventFields.map((field) => (
                        <Selector
                          key={field}
                          label={`${field} input`}
                          placeholder={`Choose workflow input for ${field}`}
                          value={mapping[field] ?? ""}
                          options={(activeExecutable?.inputs ?? [])
                            .filter(
                              (input) =>
                                inputSchemaType(input) ===
                                (field === "issueNumber" ? "integer" : "string"),
                            )
                            .map((input) => ({
                              value: input.id,
                              label: input.title || input.id,
                              description: input.id,
                            }))}
                          onChange={(value) =>
                            setMapping((current) => ({ ...current, [field]: value }))
                          }
                          isDisabled={busy}
                        />
                      ))}
                      <Button
                        label="Use activated version"
                        isDisabled={busy || !canBind}
                        onClick={() =>
                          void perform(() =>
                            workflowApi.bindHeraldSource(detail.id, {
                              expectedSourceRevision: detail.sourceRevision,
                              workflowId,
                              workflowVersion: activeVersion,
                              triggerId: selectedTrigger!.id,
                              inputMapping: eventFields.map((field) => ({
                                fieldId: field,
                                inputId: mapping[field]!,
                              })),
                            }),
                          )
                        }
                      />
                    </VStack>
                  )}
                </VStack>
                <Divider />
                <VStack gap={2}>
                  <Heading level={4}>Recent admitted events</Heading>
                  {detail.recentEvents.length ? (
                    <List density="compact" hasDividers>
                      {detail.recentEvents.map((event) => (
                        <ListItem
                          key={event.inboxId}
                          label={event.decision}
                          description={`${event.factId} · ${event.admittedAt}`}
                          endContent={
                            <HStack gap={1} wrap="wrap">
                              {event.dispatches.map((dispatch) => (
                                <Button
                                  key={dispatch.id}
                                  label="Open workflow run"
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => onOpenRun(dispatch.runId)}
                                />
                              ))}
                            </HStack>
                          }
                        />
                      ))}
                    </List>
                  ) : (
                    <Text type="supporting" color="secondary">
                      No admitted event evidence yet. Unknown is shown until the local worker
                      observes an operation.
                    </Text>
                  )}
                </VStack>
                <Text type="supporting" color="secondary">
                  Observed operation: {detail.observedOperation} · pending settlement{" "}
                  {detail.observed.pendingSettlementCount} · quarantine{" "}
                  {detail.observed.quarantineCount}
                </Text>
              </VStack>
            </Card>
          ) : (
            <EmptyState
              title="Choose a source"
              description="Source configuration, readiness, and admitted event evidence appear here."
            />
          )}
        </StackItem>
      </HStack>
    </VStack>
  );
}
