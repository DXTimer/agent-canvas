import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  FilesystemContextRecord,
  ListWorkflowExtractionsQuery,
  ListWorkflowExtractionsResponse,
  ReserveWorkflowExtractionRequest,
  ReserveWorkflowExtractionResponse,
  RuntimeAdapter,
  SessionLaunchOperation,
  SessionRecord,
  WorkflowExtractionJob,
  WorkflowExtractionProvenance,
  WorkflowExtractionSourcePlan,
  WorkflowImprovementSourceSelection,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { List, ListItem } from "@astryxdesign/core/List";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot, type StatusDotVariant } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token, type TokenColor } from "@astryxdesign/core/Token";
import {
  assignWorkflowExtractionSource,
  buildWorkflowExtractionReservation,
  selectWorkflowExtractionJobId,
  sortWorkflowExtractionJobs,
  upsertWorkflowExtractionJob,
  workflowExtractionSessionSources,
  workflowExtractionSourceRole,
} from "./workflow-extraction-panel-model";

export type WorkflowExtractionAuthoringTarget = {
  contextId: string;
  contextLabel: string;
  runtimeAdapter: RuntimeAdapter;
  providerInstanceId?: string;
  providerLabel: string;
};

export type WorkflowExtractionAuthoringResult = {
  extraction: WorkflowExtractionJob;
  launch: SessionLaunchOperation;
  authoringState: "launching" | "ready";
};

export type WorkflowExtractionReadResult = {
  extraction: WorkflowExtractionJob;
  provenance?: WorkflowExtractionProvenance;
};

export type WorkflowExtractionPanelProps = {
  sessions: readonly SessionRecord[];
  contexts: readonly FilesystemContextRecord[];
  authoringTarget?: WorkflowExtractionAuthoringTarget;
  authoringTargetError?: string;
  initialResult?: WorkflowExtractionReadResult & { launch?: SessionLaunchOperation };
  selectedExtractionId?: string;
  onSelectExtraction?: (extractionId: string | undefined) => void;
  refreshIntervalMs?: number;
  createIdempotencyKey?: () => string;
  reserveExtraction: (
    request: ReserveWorkflowExtractionRequest,
  ) => Promise<ReserveWorkflowExtractionResponse>;
  startAuthoring: (
    extractionId: string,
    request: {
      expectedGeneration: number;
      runtimeAdapter: RuntimeAdapter;
      providerInstanceId?: string;
    },
  ) => Promise<WorkflowExtractionAuthoringResult>;
  readExtraction: (extractionId: string) => Promise<WorkflowExtractionReadResult>;
  listExtractions?: (
    query: ListWorkflowExtractionsQuery,
  ) => Promise<ListWorkflowExtractionsResponse>;
  onOpenSession?: (sessionId: string) => void;
  onOpenWorkflow?: (workflowId: string) => void;
};

function errorText(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

function defaultIdempotencyKey() {
  return globalThis.crypto?.randomUUID?.() ?? `workflow-extraction-${Date.now()}`;
}

function sourceLabel(selection: WorkflowImprovementSourceSelection) {
  return selection.kind === "session"
    ? `Session ${selection.sessionId}`
    : `Workflow run ${selection.runId}`;
}

function statePresentation(state: WorkflowExtractionJob["state"]): {
  label: string;
  dot: StatusDotVariant;
  token: TokenColor;
} {
  if (state === "submitted") return { label: "Draft submitted", dot: "success", token: "green" };
  if (state === "failed") return { label: "Extraction failed", dot: "error", token: "red" };
  if (state === "cancelled")
    return { label: "Extraction cancelled", dot: "neutral", token: "gray" };
  return { label: "Reserved", dot: "warning", token: "yellow" };
}

function activeLaunch(launch: SessionLaunchOperation | undefined) {
  return Boolean(
    launch && launch.phase !== "ready" && launch.phase !== "failed" && launch.phase !== "canceled",
  );
}

export async function refreshWorkflowExtractionAuthoring(input: {
  job: WorkflowExtractionJob;
  launch?: SessionLaunchOperation;
  readExtraction: WorkflowExtractionPanelProps["readExtraction"];
}): Promise<WorkflowExtractionReadResult & { launch?: SessionLaunchOperation }> {
  return {
    ...(await input.readExtraction(input.job.id)),
    ...(input.launch ? { launch: input.launch } : {}),
  };
}

export function WorkflowExtractionRecentJobs({
  jobs,
  selectedExtractionId,
  isLoading,
  error,
  onSelect,
  onNew,
}: {
  jobs: readonly WorkflowExtractionJob[];
  selectedExtractionId?: string;
  isLoading?: boolean;
  error?: string;
  onSelect: (extractionId: string) => void;
  onNew: () => void;
}) {
  const orderedJobs = sortWorkflowExtractionJobs(jobs);
  return (
    <VStack gap={2}>
      <HStack gap={2} vAlign="center" wrap="wrap">
        <Heading level={3}>Recent extraction jobs</Heading>
        <Token label={`${orderedJobs.length} available`} color="gray" size="sm" />
        <StackItem size="fill" />
        <Button label="New extraction" variant="secondary" onClick={onNew} />
      </HStack>
      {error && (
        <StatusNotice
          source="Workflow extraction"
          status="warning"
          title="Recent jobs unavailable"
          description={error}
        />
      )}
      {isLoading && orderedJobs.length === 0 ? (
        <Text type="supporting" color="secondary">
          Loading recent extraction jobs…
        </Text>
      ) : orderedJobs.length ? (
        <List hasDividers density="compact">
          {orderedJobs.map((candidate) => {
            const presentation = statePresentation(candidate.state);
            return (
              <ListItem
                key={candidate.id}
                label={candidate.targetWorkflowId}
                description={`${candidate.id} · Updated ${candidate.updatedAt}`}
                isSelected={candidate.id === selectedExtractionId}
                onClick={() => onSelect(candidate.id)}
                startContent={<StatusDot variant={presentation.dot} label={presentation.label} />}
                endContent={
                  <Token label={presentation.label} color={presentation.token} size="sm" />
                }
              />
            );
          })}
        </List>
      ) : (
        <EmptyState
          isCompact
          title="No extraction jobs in this context"
          description="Reserve an extraction to create the first durable job for this authoring context."
        />
      )}
    </VStack>
  );
}

export function WorkflowExtractionJobSummary({
  job,
  launch,
  provenance,
  isStarting = false,
  startError,
  refreshError,
  canStart,
  startDisabledReason,
  onStart,
  onOpenSession,
  onOpenWorkflow,
}: {
  job: WorkflowExtractionJob;
  launch?: SessionLaunchOperation;
  provenance?: WorkflowExtractionProvenance;
  isStarting?: boolean;
  startError?: string;
  refreshError?: string;
  canStart: boolean;
  startDisabledReason?: string;
  onStart: () => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenWorkflow?: (workflowId: string) => void;
}) {
  const presentation = statePresentation(job.state);
  const sessionId = job.authoringSessionId ?? launch?.sessionId;
  return (
    <VStack gap={3}>
      <Divider />
      <HStack gap={2} vAlign="center" wrap="wrap">
        <StatusDot
          variant={presentation.dot}
          label={presentation.label}
          isPulsing={job.state === "reserved" && (isStarting || activeLaunch(launch))}
        />
        <Heading level={3}>Extraction job</Heading>
        <Token label={presentation.label} color={presentation.token} size="sm" />
      </HStack>

      {job.state === "submitted" && (
        <Banner
          status="success"
          title="Inactive draft ready for review"
          description="The extracted workflow is saved as an inactive draft. Review its steps, cases, and provenance before any separate activation decision."
        />
      )}
      {job.state === "failed" && (
        <Banner
          status="error"
          title="Workflow extraction failed"
          description={job.lastError ?? "The authoring job failed without a public error message."}
        />
      )}
      {job.state === "cancelled" && (
        <Banner
          status="warning"
          title="Workflow extraction cancelled"
          description="This reservation cannot produce a workflow draft."
        />
      )}
      {startError && (
        <StatusNotice
          source="Workflow extraction"
          status="error"
          title="Authoring could not start"
          description={startError}
        />
      )}
      {refreshError && (
        <StatusNotice
          source="Workflow extraction"
          status="warning"
          title="Status refresh is delayed"
          description={refreshError}
        />
      )}
      {job.state === "reserved" && !sessionId && !launch && !canStart && (
        <Banner
          status="warning"
          title="Authoring target unavailable"
          description={startDisabledReason ?? "Choose an available authoring provider and context."}
        />
      )}

      <MetadataList columns="multi">
        <MetadataListItem label="Job">{job.id}</MetadataListItem>
        <MetadataListItem label="Target workflow">{job.targetWorkflowId}</MetadataListItem>
        <MetadataListItem label="Authoring context">{job.authoringContextId}</MetadataListItem>
        <MetadataListItem label="Generation">{String(job.generation)}</MetadataListItem>
        <MetadataListItem label="Executor session">{sessionId ?? "Not started"}</MetadataListItem>
        <MetadataListItem label="Source snapshot">
          {job.sourceSnapshotId ?? "Pending"}
        </MetadataListItem>
        <MetadataListItem label="Source digest">
          {job.sourceSnapshotDigest ?? "Pending"}
        </MetadataListItem>
        <MetadataListItem label="Initial executable digest">
          {job.initialExecutableDigest ?? "Pending"}
        </MetadataListItem>
      </MetadataList>

      {launch && (
        <List hasDividers density="compact">
          <ListItem
            label="Authoring launch"
            description={launch.message}
            startContent={
              <StatusDot
                variant={launch.phase === "failed" ? "error" : "accent"}
                label={launch.phase}
                isPulsing={activeLaunch(launch)}
              />
            }
            endContent={<Token label={launch.phase} color="blue" size="sm" />}
          />
        </List>
      )}

      <VStack gap={2}>
        <Heading level={4}>Source plan</Heading>
        <List hasDividers density="compact">
          {job.sourcePlan.included.map((selection) => (
            <ListItem
              key={`included:${sourceLabel(selection)}`}
              label={sourceLabel(selection)}
              description="Included in the bounded extraction context"
              endContent={<Token label="Included" color="green" size="sm" />}
            />
          ))}
          {job.sourcePlan.excluded.map((selection) => (
            <ListItem
              key={`excluded:${sourceLabel(selection)}`}
              label={sourceLabel(selection)}
              description="Explicitly excluded from the extraction context"
              endContent={<Token label="Excluded" color="gray" size="sm" />}
            />
          ))}
        </List>
      </VStack>

      {(job.directives.retain.length > 0 || job.directives.omit.length > 0) && (
        <VStack gap={2}>
          <Heading level={4}>Authoring guidance</Heading>
          <List hasDividers density="compact">
            {job.directives.retain.map((directive) => (
              <ListItem
                key={`retain:${directive}`}
                label={directive}
                endContent={<Token label="Retain" color="green" size="sm" />}
              />
            ))}
            {job.directives.omit.map((directive) => (
              <ListItem
                key={`omit:${directive}`}
                label={directive}
                endContent={<Token label="Omit" color="gray" size="sm" />}
              />
            ))}
          </List>
        </VStack>
      )}

      {provenance && (
        <VStack gap={2}>
          <Heading level={4}>Submission provenance</Heading>
          <MetadataList columns="multi">
            <MetadataListItem label="Snapshot">{provenance.sourceSnapshotId}</MetadataListItem>
            <MetadataListItem label="Snapshot digest">
              {provenance.sourceSnapshotDigest}
            </MetadataListItem>
            <MetadataListItem label="Executable digest">
              {provenance.initialExecutableDigest}
            </MetadataListItem>
            <MetadataListItem label="Created by">
              {`${provenance.createdBy.kind}:${provenance.createdBy.id}`}
            </MetadataListItem>
            <MetadataListItem label="Provenance state">
              {provenance.provenanceState}
            </MetadataListItem>
            <MetadataListItem label="Created">{provenance.createdAt}</MetadataListItem>
          </MetadataList>
          <Text type="supporting" color="secondary">
            {provenance.rationale}
          </Text>
          <Heading level={4}>Evaluation case references</Heading>
          {provenance.evaluationCases.length ? (
            <List hasDividers density="compact">
              {provenance.evaluationCases.map((evaluationCase) => (
                <ListItem
                  key={`${evaluationCase.id}:${evaluationCase.revision}`}
                  label={evaluationCase.id}
                  description={`Revision ${evaluationCase.revision}`}
                  endContent={<Token label="Case reference" color="blue" size="sm" />}
                />
              ))}
            </List>
          ) : (
            <Banner
              status="warning"
              title="No evaluation case references"
              description="The submitted provenance did not expose any public case references."
            />
          )}
        </VStack>
      )}

      <HStack gap={2} wrap="wrap">
        {job.state === "reserved" && !sessionId && !launch && (
          <Button
            label="Start authoring"
            variant="primary"
            isLoading={isStarting}
            isDisabled={!canStart || isStarting}
            onClick={onStart}
          />
        )}
        {sessionId && onOpenSession && (
          <Button
            label="Open executor session"
            variant="secondary"
            onClick={() => onOpenSession(sessionId)}
          />
        )}
        {job.state === "submitted" && onOpenWorkflow && (
          <Button
            label="Review inactive draft"
            variant="primary"
            onClick={() => onOpenWorkflow(job.targetWorkflowId)}
          />
        )}
      </HStack>
    </VStack>
  );
}

export function WorkflowExtractionPanel({
  sessions,
  contexts,
  authoringTarget,
  authoringTargetError,
  initialResult,
  selectedExtractionId,
  onSelectExtraction,
  refreshIntervalMs = 3_000,
  createIdempotencyKey = defaultIdempotencyKey,
  reserveExtraction,
  startAuthoring,
  readExtraction,
  listExtractions,
  onOpenSession,
  onOpenWorkflow,
}: WorkflowExtractionPanelProps) {
  const sources = useMemo(
    () => workflowExtractionSessionSources(sessions, contexts),
    [contexts, sessions],
  );
  const [targetWorkflowId, setTargetWorkflowId] = useState("");
  const [sourcePlan, setSourcePlan] = useState<WorkflowExtractionSourcePlan>({
    included: [],
    excluded: [],
  });
  const [retainText, setRetainText] = useState("");
  const [omitText, setOmitText] = useState("");
  const [idempotencyKey, setIdempotencyKey] = useState(createIdempotencyKey);
  const [validationErrors, setValidationErrors] = useState<readonly string[]>([]);
  const [selectionError, setSelectionError] = useState<string>();
  const [requestError, setRequestError] = useState<string>();
  const [startError, setStartError] = useState<string>();
  const [refreshError, setRefreshError] = useState<string>();
  const [isReserving, setIsReserving] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [isLoadingJobs, setIsLoadingJobs] = useState(false);
  const [listError, setListError] = useState<string>();
  const [jobs, setJobs] = useState<readonly WorkflowExtractionJob[]>(
    initialResult ? [initialResult.extraction] : [],
  );
  const [fallbackExtractionId, setFallbackExtractionId] = useState(initialResult?.extraction.id);
  const [isCreatingNew, setIsCreatingNew] = useState(false);
  const [job, setJob] = useState<WorkflowExtractionJob | undefined>(initialResult?.extraction);
  const [launch, setLaunch] = useState<SessionLaunchOperation | undefined>(initialResult?.launch);
  const [provenance, setProvenance] = useState<WorkflowExtractionProvenance | undefined>(
    initialResult?.provenance,
  );
  const [authoringStarted, setAuthoringStarted] = useState(
    Boolean(initialResult?.launch || initialResult?.extraction.authoringSessionId),
  );
  const startRequestInFlight = useRef(false);
  const readExtractionRef = useRef(readExtraction);
  const listExtractionsRef = useRef(listExtractions);
  const effectiveExtractionId = isCreatingNew
    ? undefined
    : (selectedExtractionId ?? fallbackExtractionId);
  const canListExtractions = listExtractions !== undefined;
  const isLocked = Boolean(job);
  const extractionId = job?.id;
  const extractionState = job?.state;

  const selectedExtractionIdRef = useRef(selectedExtractionId);
  const onSelectExtractionRef = useRef(onSelectExtraction);
  const isCreatingNewRef = useRef(isCreatingNew);
  readExtractionRef.current = readExtraction;
  listExtractionsRef.current = listExtractions;
  selectedExtractionIdRef.current = selectedExtractionId;
  onSelectExtractionRef.current = onSelectExtraction;
  isCreatingNewRef.current = isCreatingNew;

  useEffect(() => {
    if (!selectedExtractionId) return;
    setIsCreatingNew(false);
    setFallbackExtractionId(selectedExtractionId);
    setJob((current) => (current?.id === selectedExtractionId ? current : undefined));
    setLaunch(undefined);
    setProvenance(undefined);
    setAuthoringStarted(false);
  }, [selectedExtractionId]);

  useEffect(() => {
    const authoringContextId = authoringTarget?.contextId;
    const listJobs = listExtractionsRef.current;
    if (!authoringContextId || !listJobs) return;
    let disposed = false;
    setIsLoadingJobs(true);
    setListError(undefined);
    setJob((current) => (current?.authoringContextId === authoringContextId ? current : undefined));
    setLaunch(undefined);
    setProvenance(undefined);
    setAuthoringStarted(false);
    void listJobs({ authoringContextId, limit: 20 })
      .then((response) => {
        if (disposed) return;
        const contextJobs = sortWorkflowExtractionJobs(
          response.extractions.filter(
            (candidate) => candidate.authoringContextId === authoringContextId,
          ),
        );
        setJobs(contextJobs);
        if (isCreatingNewRef.current) return;
        const nextId = selectWorkflowExtractionJobId({
          jobs: contextJobs,
          authoringContextId,
          selectedExtractionId: selectedExtractionIdRef.current,
        });
        setFallbackExtractionId(nextId);
        if (nextId && nextId !== selectedExtractionIdRef.current) {
          onSelectExtractionRef.current?.(nextId);
        }
        if (!nextId) {
          setJob(undefined);
          setLaunch(undefined);
          setProvenance(undefined);
          setAuthoringStarted(false);
        }
      })
      .catch((reason: unknown) => {
        if (!disposed) setListError(errorText(reason));
      })
      .finally(() => {
        if (!disposed) setIsLoadingJobs(false);
      });
    return () => {
      disposed = true;
    };
  }, [authoringTarget?.contextId, canListExtractions]);

  useEffect(() => {
    if (!effectiveExtractionId) return;
    let disposed = false;
    setRefreshError(undefined);
    setJob((current) => (current?.id === effectiveExtractionId ? current : undefined));
    setLaunch(undefined);
    setProvenance(undefined);
    setAuthoringStarted(false);
    void readExtractionRef
      .current(effectiveExtractionId)
      .then((result) => {
        if (disposed) return;
        setJob(result.extraction);
        setJobs((current) => upsertWorkflowExtractionJob(current, result.extraction));
        setProvenance(result.provenance);
        setAuthoringStarted(Boolean(result.extraction.authoringSessionId));
        if (result.extraction.state !== "reserved") setLaunch(undefined);
      })
      .catch((reason: unknown) => {
        if (!disposed) setRefreshError(errorText(reason));
      });
    return () => {
      disposed = true;
    };
  }, [effectiveExtractionId]);

  const selectJob = useCallback(
    (nextExtractionId: string) => {
      setIsCreatingNew(false);
      setFallbackExtractionId(nextExtractionId);
      setJob(jobs.find((candidate) => candidate.id === nextExtractionId));
      setLaunch(undefined);
      setProvenance(undefined);
      setStartError(undefined);
      setRefreshError(undefined);
      setAuthoringStarted(false);
      onSelectExtraction?.(nextExtractionId);
    },
    [jobs, onSelectExtraction],
  );

  const createNew = useCallback(() => {
    setIsCreatingNew(true);
    setFallbackExtractionId(undefined);
    setJob(undefined);
    setLaunch(undefined);
    setProvenance(undefined);
    setStartError(undefined);
    setRefreshError(undefined);
    setAuthoringStarted(false);
    onSelectExtraction?.(undefined);
  }, [onSelectExtraction]);

  const assignSource = useCallback(
    (selection: WorkflowImprovementSourceSelection, role: "unused" | "included" | "excluded") => {
      const result = assignWorkflowExtractionSource(sourcePlan, selection, role);
      setSelectionError(result.error);
      setSourcePlan(result.plan);
      setValidationErrors([]);
    },
    [sourcePlan],
  );

  const reserve = useCallback(async () => {
    setRequestError(undefined);
    const result = buildWorkflowExtractionReservation({
      idempotencyKey,
      targetWorkflowId,
      authoringContextId: authoringTarget?.contextId,
      sourcePlan,
      retainText,
      omitText,
    });
    if (!result.ok) {
      setValidationErrors(result.errors);
      return;
    }
    setValidationErrors([]);
    setIsReserving(true);
    try {
      const response = await reserveExtraction(result.request);
      setJob(response.extraction);
      setJobs((current) => upsertWorkflowExtractionJob(current, response.extraction));
      setFallbackExtractionId(response.extraction.id);
      setIsCreatingNew(false);
      onSelectExtraction?.(response.extraction.id);
      setIdempotencyKey(createIdempotencyKey());
    } catch (reason) {
      setRequestError(errorText(reason));
    } finally {
      setIsReserving(false);
    }
  }, [
    authoringTarget?.contextId,
    createIdempotencyKey,
    idempotencyKey,
    omitText,
    onSelectExtraction,
    reserveExtraction,
    retainText,
    sourcePlan,
    targetWorkflowId,
  ]);

  const start = useCallback(async () => {
    if (!job || !authoringTarget || startRequestInFlight.current) return;
    startRequestInFlight.current = true;
    setStartError(undefined);
    setIsStarting(true);
    try {
      const response = await startAuthoring(job.id, {
        expectedGeneration: job.generation,
        runtimeAdapter: authoringTarget.runtimeAdapter,
        providerInstanceId: authoringTarget.providerInstanceId,
      });
      setJob(response.extraction);
      setJobs((current) => upsertWorkflowExtractionJob(current, response.extraction));
      setLaunch(response.launch);
      setAuthoringStarted(true);
    } catch (reason) {
      setStartError(errorText(reason));
    } finally {
      startRequestInFlight.current = false;
      setIsStarting(false);
    }
  }, [authoringTarget, job, startAuthoring]);

  useEffect(() => {
    if (!job || !extractionId || !authoringStarted || extractionState !== "reserved") return;
    let disposed = false;
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    const refresh = async () => {
      try {
        const result = await refreshWorkflowExtractionAuthoring({
          job,
          launch,
          readExtraction: readExtractionRef.current,
        });
        if (disposed) return;
        setJob(result.extraction);
        setJobs((current) => upsertWorkflowExtractionJob(current, result.extraction));
        setLaunch(result.extraction.state === "reserved" ? result.launch : undefined);
        setProvenance(result.provenance);
        setRefreshError(undefined);
      } catch (reason) {
        if (!disposed) setRefreshError(errorText(reason));
      } finally {
        if (!disposed) timer = globalThis.setTimeout(refresh, refreshIntervalMs);
      }
    };
    timer = globalThis.setTimeout(refresh, refreshIntervalMs);
    return () => {
      disposed = true;
      if (timer !== undefined) globalThis.clearTimeout(timer);
    };
  }, [authoringStarted, extractionId, extractionState, job, launch, refreshIntervalMs]);

  const targetError = validationErrors.find((error) => error.includes("workflow ID"));
  const allErrors = [...validationErrors, ...(selectionError ? [selectionError] : [])];
  const startDisabledReason = authoringTarget
    ? undefined
    : (authoringTargetError ?? "Choose an available authoring provider and context.");

  return (
    <VStack gap={4}>
      <VStack gap={0.5}>
        <HStack gap={2} vAlign="center" wrap="wrap">
          <Heading level={2}>Extract workflow from sessions</Heading>
          <Token label="Creates inactive draft" color="blue" size="sm" />
        </HStack>
        <Text type="supporting" color="secondary">
          Select a bounded set of prior sessions, state what to retain or omit, then launch an
          authoring agent. Submission creates a reviewable draft and never activates it.
        </Text>
      </VStack>

      {authoringTarget ? (
        <MetadataList columns="multi" title="Authoring target">
          <MetadataListItem label="Provider">{authoringTarget.providerLabel}</MetadataListItem>
          <MetadataListItem label="Context">{authoringTarget.contextLabel}</MetadataListItem>
          <MetadataListItem label="Runtime">{authoringTarget.runtimeAdapter}</MetadataListItem>
        </MetadataList>
      ) : (
        <Banner
          status="warning"
          title="Authoring target unavailable"
          description={startDisabledReason}
        />
      )}

      {canListExtractions && authoringTarget && (
        <WorkflowExtractionRecentJobs
          jobs={jobs}
          selectedExtractionId={effectiveExtractionId}
          isLoading={isLoadingJobs}
          error={listError}
          onSelect={selectJob}
          onNew={createNew}
        />
      )}

      <TextInput
        label="New workflow ID"
        description="Enter an ID that does not already belong to a workflow. The authoring agent derives the title and executable."
        value={targetWorkflowId}
        onChange={setTargetWorkflowId}
        isRequired
        isDisabled={isLocked}
        disabledMessage="The extraction request has already been reserved."
        status={targetError ? { type: "error", message: targetError } : undefined}
        width="100%"
      />

      <VStack gap={2}>
        <HStack gap={2} vAlign="center" wrap="wrap">
          <Heading level={3}>Session sources</Heading>
          <Token label={`${sourcePlan.included.length} included`} color="green" size="sm" />
          <Token label={`${sourcePlan.excluded.length} excluded`} color="gray" size="sm" />
        </HStack>
        <Text type="supporting" color="secondary">
          Include 1–5 accessible sessions. Excluded sessions are recorded explicitly and cannot
          enter the extraction context.
        </Text>
        {sources.length ? (
          <List hasDividers density="compact">
            {sources.map((source) => {
              const role = workflowExtractionSourceRole(sourcePlan, source.selection);
              return (
                <ListItem
                  key={source.selection.sessionId}
                  label={source.label}
                  description={source.description}
                  endContent={
                    <HStack gap={3} vAlign="center" wrap="wrap">
                      <CheckboxInput
                        label="Include"
                        value={role === "included"}
                        isDisabled={isLocked}
                        disabledMessage="The extraction request has already been reserved."
                        onChange={(checked) =>
                          assignSource(source.selection, checked ? "included" : "unused")
                        }
                      />
                      <CheckboxInput
                        label="Exclude"
                        value={role === "excluded"}
                        isDisabled={isLocked}
                        disabledMessage="The extraction request has already been reserved."
                        onChange={(checked) =>
                          assignSource(source.selection, checked ? "excluded" : "unused")
                        }
                      />
                    </HStack>
                  }
                />
              );
            })}
          </List>
        ) : (
          <EmptyState
            isCompact
            title="No accessible session sources"
            description="Sessions appear here only when their filesystem context is available on the same host."
          />
        )}
      </VStack>

      <HStack gap={3} align="stretch" wrap="wrap">
        <StackItem size="fill">
          <TextArea
            label="Retain guidance"
            description="One instruction per line, up to 20 lines."
            value={retainText}
            onChange={setRetainText}
            isDisabled={isLocked}
            disabledMessage="The extraction request has already been reserved."
            rows={5}
            width="100%"
          />
        </StackItem>
        <StackItem size="fill">
          <TextArea
            label="Omit guidance"
            description="One instruction per line, up to 20 lines."
            value={omitText}
            onChange={setOmitText}
            isDisabled={isLocked}
            disabledMessage="The extraction request has already been reserved."
            rows={5}
            width="100%"
          />
        </StackItem>
      </HStack>

      {allErrors.length > 0 && (
        <Banner
          status="error"
          title="Review the extraction request"
          description={allErrors.join(" ")}
        />
      )}
      {requestError && (
        <StatusNotice
          source="Workflow extraction"
          status="error"
          title="Reservation failed"
          description={requestError}
        />
      )}

      {!job && (
        <HStack gap={2} vAlign="center">
          <Text type="supporting" color="secondary">
            Reservation records intent only; authoring starts as a separate action.
          </Text>
          <StackItem size="fill" />
          <Button
            label="Reserve extraction"
            variant="primary"
            isLoading={isReserving}
            isDisabled={isReserving}
            onClick={reserve}
          />
        </HStack>
      )}

      {job && (
        <WorkflowExtractionJobSummary
          job={job}
          launch={launch}
          provenance={provenance}
          isStarting={isStarting}
          startError={startError}
          refreshError={refreshError}
          canStart={Boolean(authoringTarget)}
          startDisabledReason={startDisabledReason}
          onStart={start}
          onOpenSession={onOpenSession}
          onOpenWorkflow={onOpenWorkflow}
        />
      )}
    </VStack>
  );
}
