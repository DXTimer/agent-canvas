import { useEffect, useMemo, useRef, useState } from "react";
import type {
  WorkflowDocumentSchemaVersion,
  WorkflowExecutableDocument,
  WorkflowExternalEventCatalogResponse,
  WorkflowRecord,
  WorkflowScalar,
  WorkflowVersion,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { Selector } from "@astryxdesign/core/Selector";
import { VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { workflowApi } from "../data/client-workflows";
import { workflowExternalEventApi } from "../data/client-workflow-external-events";
import {
  createInvokeControlStep,
  createRepeatControlStep,
  createWorkflowControlTargetReadFence,
  currentWorkflowControlSelectionMap,
  createExternalWaitControlStep,
  currentWorkflowControlTargetUniverse,
  externalEventCatalogApplicabilityValue,
  externalEventCatalogCorrelationValue,
  externalEventCatalogOptionValue,
  isWorkflowControlStepKind,
  repeatStopOutputs,
  workflowControlAuthoringStatus,
  workflowControlStepInputChoices,
  workflowControlStepInputBindingIssue,
  workflowControlTargetRequestKey,
  workflowExternalEventCatalogRequestKey,
  workflowControlsUpgradeMutation,
  type WorkflowControlAuthoringKind,
  type WorkflowControlInputSource,
} from "./workflow-control-authoring-model";
import type { WorkflowControlStep } from "./workflow-control-step-presentation";

export type WorkflowControlAuthoringPanelProps = {
  workflowId: string;
  workflows: readonly WorkflowRecord[];
  executable: WorkflowExecutableDocument;
  documentSchemaVersion: WorkflowDocumentSchemaVersion;
  disabled?: boolean;
  onUpgrade: (mutation: typeof workflowControlsUpgradeMutation) => void;
  onAddStep: (
    step: WorkflowControlStep,
    inputSources: readonly WorkflowControlInputSource[],
  ) => void;
};

type LoadedTargetUniverse = {
  key: string;
  versions: readonly WorkflowVersion[];
  loadIssue: string;
};

type LoadedExternalEventCatalog = {
  key: string;
  response?: WorkflowExternalEventCatalogResponse;
  loadIssue: string;
};

function optionValue(version: WorkflowVersion) {
  return JSON.stringify([version.workflowId, version.version, version.digest]);
}

function parsePositiveInteger(value: string, label: string) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? { value: parsed }
    : { issue: `${label} must be a positive integer.` };
}

function parseScalar(value: string) {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed === null ||
      typeof parsed === "string" ||
      typeof parsed === "boolean" ||
      (typeof parsed === "number" && Number.isFinite(parsed))
      ? { value: parsed as WorkflowScalar }
      : { issue: "Stop value must be a JSON string, number, boolean, or null." };
  } catch {
    return { issue: "Stop value must be valid JSON." };
  }
}

/**
 * A read-only child-version chooser. It creates only structurally complete
 * invoke/repeat contracts and leaves durable mutation, layout, undo, and
 * conflict handling to the owning standalone editor.
 */
export function WorkflowControlAuthoringPanel({
  workflowId,
  workflows,
  executable,
  documentSchemaVersion,
  disabled = false,
  onUpgrade,
  onAddStep,
}: WorkflowControlAuthoringPanelProps) {
  const [loadedTargetUniverse, setLoadedTargetUniverse] = useState<LoadedTargetUniverse>();
  const [loadedExternalEventCatalog, setLoadedExternalEventCatalog] =
    useState<LoadedExternalEventCatalog>();
  const [kind, setKind] = useState<WorkflowControlAuthoringKind>("invoke");
  const [targetValue, setTargetValue] = useState("");
  const [untilOutputId, setUntilOutputId] = useState("");
  const [untilValueText, setUntilValueText] = useState("");
  const [maxIterationsText, setMaxIterationsText] = useState("");
  const [timeoutMsText, setTimeoutMsText] = useState("");
  const [onExhausted, setOnExhausted] = useState<"fail" | "needs_attention">("needs_attention");
  const [onTimeout, setOnTimeout] = useState<"fail" | "needs_attention">("fail");
  const [externalOptionValue, setExternalOptionValue] = useState("");
  const [externalCorrelationValue, setExternalCorrelationValue] = useState("");
  const [externalApplicabilityValue, setExternalApplicabilityValue] = useState("");
  const [externalTimeoutMsText, setExternalTimeoutMsText] = useState("");
  const [controlInputSelection, setControlInputSelection] = useState<{
    key: string;
    values: Record<string, string>;
  }>({ key: "", values: {} });
  const [configurationIssue, setConfigurationIssue] = useState("");
  const targetReadFence = useRef(createWorkflowControlTargetReadFence());
  const externalEventCatalogReadFence = useRef(createWorkflowControlTargetReadFence());
  const targetRequestKey = workflowControlTargetRequestKey(workflowId, workflows);
  const externalEventCatalogRequestKey = workflowExternalEventCatalogRequestKey(
    workflowId,
    documentSchemaVersion,
  );

  useEffect(() => {
    let current = true;
    const token = targetReadFence.current.begin(targetRequestKey);
    const candidates = workflows.filter((workflow) => workflow.id !== workflowId);
    setTargetValue("");
    setUntilOutputId("");
    setConfigurationIssue("");
    if (!candidates.length) {
      setLoadedTargetUniverse({
        key: token.key,
        versions: [],
        loadIssue:
          "Create and activate another workflow before using it as an invoke or repeat target.",
      });
      return () => {
        current = false;
      };
    }
    void Promise.all(candidates.map((workflow) => workflowApi.standaloneDetail(workflow.id)))
      .then((details) => {
        if (!current || !targetReadFence.current.isCurrent(token)) return;
        setLoadedTargetUniverse({
          key: token.key,
          versions: details.flatMap((detail) => detail.versions),
          loadIssue: "",
        });
      })
      .catch(() => {
        if (!current || !targetReadFence.current.isCurrent(token)) return;
        setLoadedTargetUniverse({
          key: token.key,
          versions: [],
          loadIssue:
            "Available workflow versions could not be read. Try again when the server is reachable.",
        });
      });
    return () => {
      current = false;
    };
  }, [targetRequestKey, workflowId, workflows]);

  useEffect(() => {
    let current = true;
    const token = externalEventCatalogReadFence.current.begin(externalEventCatalogRequestKey);
    setExternalOptionValue("");
    setExternalCorrelationValue("");
    setExternalApplicabilityValue("");
    setConfigurationIssue("");
    void workflowExternalEventApi
      .catalog()
      .then((response) => {
        if (!current || !externalEventCatalogReadFence.current.isCurrent(token)) return;
        setLoadedExternalEventCatalog({ key: token.key, response, loadIssue: "" });
      })
      .catch(() => {
        if (!current || !externalEventCatalogReadFence.current.isCurrent(token)) return;
        setLoadedExternalEventCatalog({
          key: token.key,
          loadIssue:
            "External event connections could not be read. Try again when the server is reachable.",
        });
      });
    return () => {
      current = false;
    };
  }, [externalEventCatalogRequestKey]);

  const activeTargetUniverse = currentWorkflowControlTargetUniverse(
    targetRequestKey,
    loadedTargetUniverse,
  );
  const versions = useMemo(() => activeTargetUniverse?.versions ?? [], [activeTargetUniverse]);
  const loadIssue = activeTargetUniverse?.loadIssue ?? "";
  const activeExternalEventCatalog = currentWorkflowControlTargetUniverse(
    externalEventCatalogRequestKey,
    loadedExternalEventCatalog,
  );
  const externalEventCatalog = activeExternalEventCatalog?.response;
  const externalEventLoadIssue = activeExternalEventCatalog?.loadIssue ?? "";
  const target = useMemo(
    () => versions.find((version) => optionValue(version) === targetValue),
    [targetValue, versions],
  );
  const targetOptions = versions.map((version) => ({
    value: optionValue(version),
    label: `${version.executable.title} · v${version.version}`,
    description: `${version.workflowId} · ${version.digest}`,
  }));
  const repeatOutputOptions = target
    ? repeatStopOutputs(target).map((port) => ({
        value: port.id,
        label: port.title ? `${port.title} · ${port.id}` : port.id,
      }))
    : [];
  const externalOption = externalEventCatalog?.options.find(
    (option) => externalEventCatalogOptionValue(option) === externalOptionValue,
  );
  const externalCorrelation = externalOption?.correlationOptions.find(
    (correlation) => externalEventCatalogCorrelationValue(correlation) === externalCorrelationValue,
  );
  const externalApplicability = externalOption?.applicabilityOptions.find(
    (applicability) =>
      applicability.availability.state === "available" &&
      externalEventCatalogApplicabilityValue(applicability) === externalApplicabilityValue,
  );
  const externalWaitConfigurationIssue = useMemo(() => {
    if (kind !== "external_wait") return "";
    if (externalEventLoadIssue) return externalEventLoadIssue;
    if (!externalEventCatalog) return "Reading external event connections.";
    if (!externalEventCatalog.options.length) {
      return "No available external event connection can be used for this workflow.";
    }
    if (!externalOption) return "Choose an available external event connection.";
    if (!externalCorrelation) return "Choose an advertised correlation mode.";
    if (!externalApplicability) return "Choose an available applicability mode.";
    const timeout = parsePositiveInteger(externalTimeoutMsText, "Wait timeout");
    if (!timeout.value) return timeout.issue ?? "Enter a wait timeout.";
    try {
      createExternalWaitControlStep({
        id: "external-wait-validation",
        option: externalOption,
        contracts: externalEventCatalog.contracts,
        correlation: externalCorrelation,
        applicability: externalApplicability,
        timeoutMs: timeout.value,
        onTimeout,
      });
      return "";
    } catch (reason) {
      return reason instanceof Error ? reason.message : String(reason);
    }
  }, [
    externalApplicability,
    externalCorrelation,
    externalEventCatalog,
    externalEventLoadIssue,
    externalOption,
    externalTimeoutMsText,
    kind,
    onTimeout,
  ]);
  const repeatConfigurationIssue = useMemo(() => {
    if (kind !== "repeat") return "";
    if (!target) return "Choose an immutable workflow version first.";
    if (!repeatOutputOptions.length) {
      return "The selected workflow has no required scalar result that can stop a repeat step.";
    }
    if (!untilOutputId) return "Choose the result that stops the repeat step.";
    const maxIterations = parsePositiveInteger(maxIterationsText, "Maximum iterations");
    const timeoutMs = parsePositiveInteger(timeoutMsText, "Timeout");
    const untilValue = parseScalar(untilValueText);
    if (!maxIterations.value || !timeoutMs.value || untilValue.value === undefined) {
      return (
        maxIterations.issue ??
        timeoutMs.issue ??
        untilValue.issue ??
        "Complete the repeat configuration."
      );
    }
    try {
      createRepeatControlStep({
        id: "repeat-validation",
        target,
        untilOutputId,
        untilValue: untilValue.value,
        maxIterations: maxIterations.value,
        timeoutMs: timeoutMs.value,
        onExhausted,
        onTimeout,
      });
      return "";
    } catch (reason) {
      return reason instanceof Error ? reason.message : String(reason);
    }
  }, [
    kind,
    maxIterationsText,
    onExhausted,
    onTimeout,
    repeatOutputOptions.length,
    target,
    timeoutMsText,
    untilOutputId,
    untilValueText,
  ]);
  const invokeConfigurationIssue = useMemo(() => {
    if (kind !== "invoke") return "";
    if (!target) return "Choose an immutable workflow version first.";
    return "";
  }, [kind, target]);
  const configurationValidationIssue =
    kind === "external_wait"
      ? externalWaitConfigurationIssue
      : kind === "repeat"
        ? repeatConfigurationIssue
        : invokeConfigurationIssue;
  const controlStepForInputMapping = useMemo(() => {
    if (configurationValidationIssue) return undefined;
    try {
      if (kind === "invoke") {
        return target ? createInvokeControlStep({ id: "invoke-validation", target }) : undefined;
      }
      if (kind === "repeat") {
        if (!target) return undefined;
        const maxIterations = parsePositiveInteger(maxIterationsText, "Maximum iterations");
        const timeoutMs = parsePositiveInteger(timeoutMsText, "Timeout");
        const untilValue = parseScalar(untilValueText);
        if (!maxIterations.value || !timeoutMs.value || untilValue.value === undefined)
          return undefined;
        return createRepeatControlStep({
          id: "repeat-validation",
          target,
          untilOutputId,
          untilValue: untilValue.value,
          maxIterations: maxIterations.value,
          timeoutMs: timeoutMs.value,
          onExhausted,
          onTimeout,
        });
      }
      if (
        !externalEventCatalog ||
        !externalOption ||
        !externalCorrelation ||
        !externalApplicability
      )
        return undefined;
      const timeout = parsePositiveInteger(externalTimeoutMsText, "Wait timeout");
      if (!timeout.value) return undefined;
      return createExternalWaitControlStep({
        id: "external-wait-validation",
        option: externalOption,
        contracts: externalEventCatalog.contracts,
        correlation: externalCorrelation,
        applicability: externalApplicability,
        timeoutMs: timeout.value,
        onTimeout,
      });
    } catch {
      return undefined;
    }
  }, [
    configurationValidationIssue,
    externalApplicability,
    externalCorrelation,
    externalEventCatalog,
    externalOption,
    externalTimeoutMsText,
    kind,
    maxIterationsText,
    onExhausted,
    onTimeout,
    target,
    timeoutMsText,
    untilOutputId,
    untilValueText,
  ]);
  const inputSourceSelectionKey = JSON.stringify([
    kind,
    targetValue,
    externalOptionValue,
    externalCorrelationValue,
    externalApplicabilityValue,
  ]);
  const controlInputSources = currentWorkflowControlSelectionMap(
    inputSourceSelectionKey,
    controlInputSelection.key,
    controlInputSelection.values,
  );
  const controlInputChoices = controlStepForInputMapping
    ? workflowControlStepInputChoices(executable, controlStepForInputMapping)
    : [];
  const resolvedControlInputSources = controlInputChoices.map((choice) => ({
    stepInputId: choice.stepInputId,
    workflowInputId: controlInputSources[choice.stepInputId] ?? choice.defaultWorkflowInputId,
  }));
  const controlInputBindingIssue = controlStepForInputMapping
    ? workflowControlStepInputBindingIssue(
        executable,
        controlStepForInputMapping,
        resolvedControlInputSources,
      )
    : "";
  const addIssue = configurationValidationIssue || controlInputBindingIssue;

  const add = () => {
    if (addIssue) {
      setConfigurationIssue(addIssue);
      return;
    }
    if (kind !== "external_wait" && !target) return;
    try {
      const id = `step-${globalThis.crypto.randomUUID()}`;
      if (kind === "external_wait") {
        if (
          !externalEventCatalog ||
          !externalOption ||
          !externalCorrelation ||
          !externalApplicability
        )
          return;
        const timeout = parsePositiveInteger(externalTimeoutMsText, "Wait timeout");
        if (!timeout.value) return;
        onAddStep(
          createExternalWaitControlStep({
            id,
            option: externalOption,
            contracts: externalEventCatalog.contracts,
            correlation: externalCorrelation,
            applicability: externalApplicability,
            timeoutMs: timeout.value,
            onTimeout,
          }),
          resolvedControlInputSources,
        );
        return;
      }
      if (!target) return;
      if (kind === "invoke") {
        onAddStep(createInvokeControlStep({ id, target }), resolvedControlInputSources);
        return;
      }
      const maxIterations = parsePositiveInteger(maxIterationsText, "Maximum iterations");
      const timeoutMs = parsePositiveInteger(timeoutMsText, "Timeout");
      const untilValue = parseScalar(untilValueText);
      if (!maxIterations.value || !timeoutMs.value || untilValue.value === undefined) {
        setConfigurationIssue(
          maxIterations.issue ??
            timeoutMs.issue ??
            untilValue.issue ??
            "Complete the repeat configuration.",
        );
        return;
      }
      onAddStep(
        createRepeatControlStep({
          id,
          target,
          untilOutputId,
          untilValue: untilValue.value,
          maxIterations: maxIterations.value,
          timeoutMs: timeoutMs.value,
          onExhausted,
          onTimeout,
        }),
        resolvedControlInputSources,
      );
    } catch (reason) {
      setConfigurationIssue(reason instanceof Error ? reason.message : String(reason));
    }
  };

  if (documentSchemaVersion !== 3) {
    return (
      <VStack gap={3}>
        <Heading level={4}>Workflow controls</Heading>
        <Text type="supporting" color="secondary">
          {workflowControlAuthoringStatus(documentSchemaVersion)}
        </Text>
        <Button
          label="Enable workflow controls"
          variant="secondary"
          isDisabled={disabled}
          onClick={() => onUpgrade(workflowControlsUpgradeMutation)}
        />
      </VStack>
    );
  }

  return (
    <VStack gap={3}>
      <VStack gap={1}>
        <Heading level={4}>Add workflow control</Heading>
        <Text type="supporting" color="secondary">
          {workflowControlAuthoringStatus(documentSchemaVersion)}
        </Text>
      </VStack>
      {loadIssue && (
        <Banner status="warning" title="No workflow target available" description={loadIssue} />
      )}
      <Selector
        label="Control type"
        value={kind}
        options={[
          { value: "invoke", label: "Invoke once" },
          { value: "repeat", label: "Repeat until a result matches" },
          { value: "external_wait", label: "Wait for an external event" },
        ]}
        isDisabled={disabled}
        onChange={(value) => {
          if (isWorkflowControlStepKind(value)) setKind(value);
        }}
      />
      {kind !== "external_wait" && (
        <Selector
          label="Workflow version"
          value={targetValue}
          options={targetOptions}
          placeholder="Choose an activated workflow version"
          isDisabled={disabled || !targetOptions.length}
          disabledMessage={loadIssue || "No activated workflow versions are available."}
          onChange={(value) => {
            setTargetValue(value);
            setUntilOutputId("");
            setConfigurationIssue("");
          }}
        />
      )}
      {target && kind !== "external_wait" && (
        <MetadataList label={{ position: "start" }}>
          <MetadataListItem label="Selected version">v{target.version}</MetadataListItem>
          <MetadataListItem label="Digest">{target.digest}</MetadataListItem>
          <MetadataListItem label="Inputs">{target.executable.inputs.length}</MetadataListItem>
          <MetadataListItem label="Outputs">{target.executable.outputs.length}</MetadataListItem>
        </MetadataList>
      )}
      {kind === "repeat" && (
        <VStack gap={3}>
          <Selector
            label="Stop when this result equals"
            value={untilOutputId}
            options={repeatOutputOptions}
            placeholder="Choose a result from the selected workflow"
            isDisabled={disabled || !repeatOutputOptions.length}
            disabledMessage="The selected workflow has no required scalar output to use as a repeat stop condition."
            onChange={setUntilOutputId}
          />
          <TextArea
            label="Stop value (JSON scalar)"
            value={untilValueText}
            onChange={setUntilValueText}
            isDisabled={disabled}
            rows={2}
          />
          <TextInput
            label="Maximum iterations"
            value={maxIterationsText}
            onChange={setMaxIterationsText}
            isDisabled={disabled}
            isRequired
          />
          <TextInput
            label="Timeout (ms)"
            value={timeoutMsText}
            onChange={setTimeoutMsText}
            isDisabled={disabled}
            isRequired
          />
          <Selector
            label="If the limit is reached"
            value={onExhausted}
            options={[
              { value: "fail", label: "Fail the workflow" },
              { value: "needs_attention", label: "Request attention" },
            ]}
            isDisabled={disabled}
            onChange={(value) => setOnExhausted(value as typeof onExhausted)}
          />
          <Selector
            label="If the timeout is reached"
            value={onTimeout}
            options={[
              { value: "fail", label: "Fail the workflow" },
              { value: "needs_attention", label: "Request attention" },
            ]}
            isDisabled={disabled}
            onChange={(value) => setOnTimeout(value as typeof onTimeout)}
          />
        </VStack>
      )}
      {kind === "external_wait" && (
        <VStack gap={3}>
          {externalEventLoadIssue && (
            <Banner
              status="warning"
              title="External event connections are unavailable"
              description={externalEventLoadIssue}
            />
          )}
          {!externalEventLoadIssue && externalEventCatalog?.unavailableOptions.length ? (
            <Banner
              status="warning"
              title="Unavailable external connections"
              description={externalEventCatalog.unavailableOptions
                .map((option) =>
                  option.availability.state === "unavailable"
                    ? `${option.integration.label}: ${option.availability.detail}`
                    : option.integration.label,
                )
                .join(" ")}
            />
          ) : null}
          <Selector
            label="External event connection"
            value={externalOptionValue}
            options={(externalEventCatalog?.options ?? []).map((option) => ({
              value: externalEventCatalogOptionValue(option),
              label: `${option.integration.label} · ${option.eventContract.capabilityId}@${option.eventContract.version}`,
              description: option.host.label,
            }))}
            placeholder="Choose an available external event connection"
            isDisabled={disabled || !(externalEventCatalog?.options.length ?? 0)}
            disabledMessage={
              externalEventLoadIssue || "No available external event connections are advertised."
            }
            onChange={(value) => {
              setExternalOptionValue(value);
              setExternalCorrelationValue("");
              setExternalApplicabilityValue("");
              setConfigurationIssue("");
            }}
          />
          <Selector
            label="Correlation"
            value={externalCorrelationValue}
            options={(externalOption?.correlationOptions ?? []).map((correlation) => ({
              value: externalEventCatalogCorrelationValue(correlation),
              label:
                correlation.kind === "fact" ? "Fact id" : `Subject · ${correlation.eventFieldId}`,
            }))}
            placeholder="Choose an advertised correlation mode"
            isDisabled={disabled || !externalOption}
            disabledMessage="Choose an external event connection first."
            onChange={(value) => {
              setExternalCorrelationValue(value);
              setConfigurationIssue("");
            }}
          />
          <Selector
            label="Applicability"
            value={externalApplicabilityValue}
            options={(externalOption?.applicabilityOptions ?? [])
              .filter((applicability) => applicability.availability.state === "available")
              .map((applicability) => ({
                value: externalEventCatalogApplicabilityValue(applicability),
                label:
                  applicability.kind === "immutable_context"
                    ? "Immutable context"
                    : `Context revision · ${applicability.localContextLabel}`,
              }))}
            placeholder="Choose an available applicability mode"
            isDisabled={
              disabled ||
              !externalOption?.applicabilityOptions.some(
                (applicability) => applicability.availability.state === "available",
              )
            }
            disabledMessage="The selected connection has no available applicability mode."
            onChange={(value) => {
              setExternalApplicabilityValue(value);
              setConfigurationIssue("");
            }}
          />
          <TextInput
            label="Wait timeout (ms)"
            value={externalTimeoutMsText}
            onChange={setExternalTimeoutMsText}
            isDisabled={disabled}
            isRequired
          />
          <Selector
            label="On timeout"
            value={onTimeout}
            options={[
              { value: "fail", label: "Fail the workflow" },
              { value: "needs_attention", label: "Request attention" },
            ]}
            isDisabled={disabled}
            onChange={(value) => setOnTimeout(value as typeof onTimeout)}
          />
        </VStack>
      )}
      {controlInputChoices.length ? (
        <VStack gap={2}>
          <Heading level={4}>Control inputs</Heading>
          <Text type="supporting" color="secondary">
            Choose the parent workflow input that supplies each required control port. Exact-name
            matches are selected automatically; every option has the same data schema as its port.
          </Text>
          {controlInputChoices.map((choice) => (
            <Selector
              key={choice.stepInputId}
              label={`Parent input for ${choice.stepInputId}`}
              placeholder="Choose a schema-compatible workflow input"
              value={controlInputSources[choice.stepInputId] ?? choice.defaultWorkflowInputId}
              options={choice.options.map((port) => ({
                value: port.id,
                label: port.title,
                description: port.id,
              }))}
              onChange={(value) =>
                setControlInputSelection((current) => ({
                  key: inputSourceSelectionKey,
                  values: {
                    ...(current.key === inputSourceSelectionKey ? current.values : {}),
                    [choice.stepInputId]: value,
                  },
                }))
              }
              isDisabled={disabled || !choice.options.length}
              disabledMessage="No parent workflow input has the exact schema required by this control port."
            />
          ))}
        </VStack>
      ) : null}
      {configurationIssue && (
        <Banner
          status="error"
          title="Control step is incomplete"
          description={configurationIssue}
        />
      )}
      {addIssue && !configurationIssue && (
        <Banner status="warning" title="Complete the control step" description={addIssue} />
      )}
      <Button
        label={
          kind === "invoke"
            ? "Add invoke step"
            : kind === "repeat"
              ? "Add repeat step"
              : "Add external wait step"
        }
        variant="secondary"
        isDisabled={disabled || Boolean(addIssue)}
        onClick={add}
      />
    </VStack>
  );
}
