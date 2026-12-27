import { useEffect, useRef, useState } from "react";
import type {
  WorkflowDocumentSchemaVersion,
  WorkflowDraft,
  WorkflowExternalEventCatalogResponse,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { Selector } from "@astryxdesign/core/Selector";
import { VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { workflowExternalEventApi } from "../data/client-workflow-external-events";
import {
  createExternalWaitControlStep,
  createWorkflowControlTargetReadFence,
  currentWorkflowControlSelectionValue,
  currentWorkflowControlTargetUniverse,
  externalEventCatalogApplicabilityValue,
  externalEventCatalogCorrelationValue,
  externalEventCatalogOptionValue,
  savedExternalEventCatalogOption,
  savedExternalEventCatalogStatus,
  workflowExternalEventCatalogRequestKey,
} from "./workflow-control-authoring-model";
import {
  workflowControlStepCanApply,
  workflowControlStepCandidateIssues,
  workflowControlStepKindLabel,
  workflowControlStepRuntimeStatus,
  type WorkflowControlStep,
} from "./workflow-control-step-presentation";

export type WorkflowControlStepInspectorProps = {
  workflowId: string;
  step: WorkflowControlStep;
  draft: Pick<WorkflowDraft, "executable" | "layout">;
  documentSchemaVersion: WorkflowDocumentSchemaVersion;
  disabled?: boolean;
  onReplaceStep: (next: WorkflowControlStep) => void;
};

type LoadedExternalEventCatalog = {
  key: string;
  response?: WorkflowExternalEventCatalogResponse;
  loadIssue: string;
};

type JsonField =
  | "inputBindings"
  | "outputBindings"
  | "predicates"
  | "correlation"
  | "causality"
  | "applicability";
type FieldKey =
  | JsonField
  | "targetVersion"
  | "maxIterations"
  | "timeoutMs"
  | "untilValue"
  | "eventVersion";

function prettyJson(value: unknown) {
  return JSON.stringify(value, null, 2);
}

function parseJson(value: string) {
  try {
    return { value: JSON.parse(value) as unknown };
  } catch {
    return { issue: "Enter valid JSON before applying this replacement." };
  }
}

function positiveInteger(value: string, label: string) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? { value: parsed }
    : { issue: `${label} must be a positive integer.` };
}

function scalar(value: string) {
  const parsed = parseJson(value);
  if (parsed.issue) return parsed;
  return parsed.value === null || ["string", "number", "boolean"].includes(typeof parsed.value)
    ? parsed
    : { issue: "Until value must be a JSON string, number, boolean, or null." };
}

function initialJsonFields(step: WorkflowControlStep): Partial<Record<JsonField, string>> {
  switch (step.kind) {
    case "invoke":
    case "repeat":
      return {
        inputBindings: prettyJson(step.inputBindings),
        outputBindings: prettyJson(step.outputBindings),
      };
    case "external_wait":
      return {
        predicates: prettyJson(step.predicates),
        correlation: prettyJson(step.correlation),
        causality: prettyJson(step.causality),
        applicability: prettyJson(step.applicability),
        outputBindings: prettyJson(step.outputBindings),
      };
  }
}

/**
 * Editor surface for already-authored v3 nodes. It sends one complete typed
 * replacement; validation and durable schema admission remain daemon-owned.
 */
export function WorkflowControlStepInspector({
  workflowId,
  step,
  draft,
  documentSchemaVersion,
  disabled = false,
  onReplaceStep,
}: WorkflowControlStepInspectorProps) {
  const [editable, setEditable] = useState(step);
  const [jsonFields, setJsonFields] = useState(() => initialJsonFields(step));
  const [untilValue, setUntilValue] = useState(
    step.kind === "repeat" ? prettyJson(step.until.value) : "",
  );
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<FieldKey, string>>>({});
  const [loadedExternalEventCatalog, setLoadedExternalEventCatalog] =
    useState<LoadedExternalEventCatalog>();
  const [externalOptionValue, setExternalOptionValue] = useState("");
  const [externalCorrelationValue, setExternalCorrelationValue] = useState("");
  const [externalApplicabilityValue, setExternalApplicabilityValue] = useState("");
  const [externalSelectionKey, setExternalSelectionKey] = useState("");
  const externalEventCatalogReadFence = useRef(createWorkflowControlTargetReadFence());
  const externalEventCatalogRequestKey = workflowExternalEventCatalogRequestKey(
    workflowId,
    documentSchemaVersion,
  );
  const currentExternalSelectionKey = JSON.stringify([workflowId, step.id]);
  const [editableIdentityKey, setEditableIdentityKey] = useState(currentExternalSelectionKey);
  const isCurrentEditor = editableIdentityKey === currentExternalSelectionKey;
  const isDirty = JSON.stringify(editable) !== JSON.stringify(step);
  const candidateIssues = isCurrentEditor
    ? workflowControlStepCandidateIssues(draft, editable)
    : [];
  const canApply = workflowControlStepCanApply({
    isCurrent: isCurrentEditor,
    isDirty,
    fieldErrors,
    candidateIssues,
  });

  useEffect(() => {
    setEditable(step);
    setJsonFields(initialJsonFields(step));
    setUntilValue(step.kind === "repeat" ? prettyJson(step.until.value) : "");
    setFieldErrors({});
    setExternalOptionValue("");
    setExternalCorrelationValue("");
    setExternalApplicabilityValue("");
    setExternalSelectionKey("");
    setEditableIdentityKey(currentExternalSelectionKey);
  }, [currentExternalSelectionKey, step, workflowId]);

  useEffect(() => {
    if (step.kind !== "external_wait") return;
    let current = true;
    const token = externalEventCatalogReadFence.current.begin(externalEventCatalogRequestKey);
    setExternalOptionValue("");
    setExternalCorrelationValue("");
    setExternalApplicabilityValue("");
    setExternalSelectionKey("");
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
  }, [externalEventCatalogRequestKey, step.id, step.kind]);

  const activeExternalEventCatalog = currentWorkflowControlTargetUniverse(
    externalEventCatalogRequestKey,
    loadedExternalEventCatalog,
  );
  const externalEventCatalog = activeExternalEventCatalog?.response;
  const externalEventLoadIssue = activeExternalEventCatalog?.loadIssue ?? "";
  const selectedExternalOptionValue = currentWorkflowControlSelectionValue(
    currentExternalSelectionKey,
    externalSelectionKey,
    externalOptionValue,
  );
  const selectedExternalCorrelationValue = currentWorkflowControlSelectionValue(
    currentExternalSelectionKey,
    externalSelectionKey,
    externalCorrelationValue,
  );
  const selectedExternalApplicabilityValue = currentWorkflowControlSelectionValue(
    currentExternalSelectionKey,
    externalSelectionKey,
    externalApplicabilityValue,
  );
  const externalOption = externalEventCatalog?.options.find(
    (option) => externalEventCatalogOptionValue(option) === selectedExternalOptionValue,
  );
  const externalCorrelation = externalOption?.correlationOptions.find(
    (correlation) =>
      externalEventCatalogCorrelationValue(correlation) === selectedExternalCorrelationValue,
  );
  const externalApplicability = externalOption?.applicabilityOptions.find(
    (applicability) =>
      applicability.availability.state === "available" &&
      externalEventCatalogApplicabilityValue(applicability) === selectedExternalApplicabilityValue,
  );
  const savedExternalOption =
    editable.kind === "external_wait"
      ? savedExternalEventCatalogOption(externalEventCatalog, editable)
      : undefined;
  const savedExternalStatus = savedExternalEventCatalogStatus(savedExternalOption);

  const replace = (next: WorkflowControlStep) => {
    if (!isCurrentEditor) return;
    setEditable(next);
  };

  const setFieldError = (field: FieldKey, nextIssue: string | undefined) => {
    setFieldErrors((current) => {
      const next = { ...current };
      if (nextIssue) next[field] = nextIssue;
      else delete next[field];
      return next;
    });
  };

  const changeJson = (field: JsonField, text: string) => {
    setJsonFields((current) => ({ ...current, [field]: text }));
    const parsed = parseJson(text);
    if (parsed.issue) {
      setFieldError(field, parsed.issue);
      return;
    }
    setFieldError(field, undefined);
    if (editable.kind === "invoke" || editable.kind === "repeat") {
      if (field === "inputBindings" || field === "outputBindings") {
        replace({ ...editable, [field]: parsed.value } as WorkflowControlStep);
      }
      return;
    }
    if (
      field === "predicates" ||
      field === "correlation" ||
      field === "causality" ||
      field === "applicability" ||
      field === "outputBindings"
    ) {
      replace({ ...editable, [field]: parsed.value } as WorkflowControlStep);
    }
  };

  const changePositiveInteger = (
    value: string,
    field: Extract<FieldKey, "targetVersion" | "maxIterations" | "timeoutMs" | "eventVersion">,
    label: string,
    apply: (next: number) => WorkflowControlStep,
  ) => {
    const parsed = positiveInteger(value, label);
    if (typeof parsed.value !== "number") {
      setFieldError(field, parsed.issue ?? `${label} must be a positive integer.`);
      return;
    }
    setFieldError(field, undefined);
    replace(apply(parsed.value));
  };

  const replaceFromExternalEventCatalog = () => {
    if (
      editable.kind !== "external_wait" ||
      !externalEventCatalog ||
      !externalOption ||
      !externalCorrelation ||
      !externalApplicability
    ) {
      return;
    }
    const candidate = createExternalWaitControlStep({
      id: editable.id,
      title: editable.title,
      option: externalOption,
      contracts: externalEventCatalog.contracts,
      correlation: externalCorrelation,
      applicability: externalApplicability,
      timeoutMs: editable.timeoutMs,
      onTimeout: editable.onTimeout,
    });
    replace({
      ...candidate,
      dependsOn: editable.dependsOn,
      dependencyJoin: editable.dependencyJoin,
    });
  };

  return (
    <VStack gap={4}>
      <VStack gap={1}>
        <Heading level={3}>{workflowControlStepKindLabel(step)}</Heading>
        <Text type="supporting" color="secondary">
          This inspector preserves the selected node identity and its graph connections.
        </Text>
      </VStack>
      <Banner
        status="warning"
        title="Execution unavailable"
        description={workflowControlStepRuntimeStatus(documentSchemaVersion)}
      />
      <TextInput
        label="Title"
        value={editable.title}
        onChange={(title) => replace({ ...editable, title })}
        isDisabled={disabled}
        isRequired
      />
      {(editable.kind === "invoke" || editable.kind === "repeat") && (
        <VStack gap={3}>
          <Heading level={4}>Immutable child workflow</Heading>
          <MetadataList label={{ position: "start" }}>
            <MetadataListItem label="Execution">Inherited from root run</MetadataListItem>
          </MetadataList>
          <TextInput
            label="Target workflow id"
            value={editable.target.workflowId}
            onChange={(workflowId) =>
              replace({ ...editable, target: { ...editable.target, workflowId } })
            }
            isDisabled={disabled}
            isRequired
          />
          <TextInput
            label="Target version"
            value={String(editable.target.version)}
            onChange={(value) =>
              changePositiveInteger(
                value,
                "targetVersion",
                "Target workflow version",
                (version) => ({
                  ...editable,
                  target: { ...editable.target, version },
                }),
              )
            }
            isDisabled={disabled}
            isRequired
          />
          <TextInput
            label="Target digest"
            value={editable.target.digest}
            onChange={(digest) => replace({ ...editable, target: { ...editable.target, digest } })}
            isDisabled={disabled}
            isRequired
          />
          <TextArea
            label="Input bindings (JSON)"
            description="Map this step’s inputs to the selected child workflow. Changes are checked before the draft is saved."
            value={jsonFields.inputBindings ?? "[]"}
            onChange={(value) => changeJson("inputBindings", value)}
            isDisabled={disabled}
            rows={4}
            status={
              fieldErrors.inputBindings
                ? { type: "error", message: fieldErrors.inputBindings }
                : undefined
            }
          />
          <TextArea
            label="Output bindings (JSON)"
            description="Choose which child outputs this step makes available to the rest of the workflow."
            value={jsonFields.outputBindings ?? "[]"}
            onChange={(value) => changeJson("outputBindings", value)}
            isDisabled={disabled}
            rows={4}
            status={
              fieldErrors.outputBindings
                ? { type: "error", message: fieldErrors.outputBindings }
                : undefined
            }
          />
        </VStack>
      )}
      {editable.kind === "repeat" && (
        <VStack gap={3}>
          <Divider />
          <Heading level={4}>Repeat bounds</Heading>
          <TextInput
            label="Maximum iterations"
            value={String(editable.maxIterations)}
            onChange={(value) =>
              changePositiveInteger(
                value,
                "maxIterations",
                "Maximum iterations",
                (maxIterations) => ({
                  ...editable,
                  maxIterations,
                }),
              )
            }
            isDisabled={disabled}
            isRequired
          />
          <TextInput
            label="Timeout (ms)"
            value={String(editable.timeoutMs)}
            onChange={(value) =>
              changePositiveInteger(value, "timeoutMs", "Repeat timeout", (timeoutMs) => ({
                ...editable,
                timeoutMs,
              }))
            }
            isDisabled={disabled}
            isRequired
          />
          <TextInput
            label="Until child output id"
            value={editable.until.outputId}
            onChange={(outputId) =>
              replace({ ...editable, until: { ...editable.until, outputId } })
            }
            isDisabled={disabled}
            isRequired
          />
          <TextArea
            label="Until equals (JSON scalar)"
            value={untilValue}
            onChange={(value) => {
              setUntilValue(value);
              const parsed = scalar(value);
              if (parsed.issue) {
                setFieldError("untilValue", parsed.issue);
                return;
              }
              setFieldError("untilValue", undefined);
              replace({
                ...editable,
                until: {
                  ...editable.until,
                  value: parsed.value as null | string | number | boolean,
                },
              });
            }}
            isDisabled={disabled}
            rows={2}
            status={
              fieldErrors.untilValue
                ? { type: "error", message: fieldErrors.untilValue }
                : undefined
            }
          />
          <Selector
            label="On exhaustion"
            value={editable.onExhausted}
            options={[
              { value: "fail", label: "Fail" },
              { value: "needs_attention", label: "Needs attention" },
            ]}
            isDisabled={disabled}
            onChange={(onExhausted) =>
              replace({ ...editable, onExhausted: onExhausted as typeof editable.onExhausted })
            }
          />
          <Selector
            label="On timeout"
            value={editable.onTimeout}
            options={[
              { value: "fail", label: "Fail" },
              { value: "needs_attention", label: "Needs attention" },
            ]}
            isDisabled={disabled}
            onChange={(onTimeout) =>
              replace({ ...editable, onTimeout: onTimeout as typeof editable.onTimeout })
            }
          />
        </VStack>
      )}
      {editable.kind === "external_wait" && (
        <VStack gap={3}>
          <Heading level={4}>External event connection</Heading>
          <MetadataList label={{ position: "start" }}>
            <MetadataListItem label="Saved contract">
              {editable.eventContract.capabilityId}@{editable.eventContract.version}
            </MetadataListItem>
            <MetadataListItem label="Saved integration">{editable.integrationId}</MetadataListItem>
          </MetadataList>
          {externalEventLoadIssue && (
            <Banner
              status="warning"
              title="External event connections are unavailable"
              description={externalEventLoadIssue}
            />
          )}
          {!externalEventLoadIssue && externalEventCatalog && (
            <Banner
              status="warning"
              title={
                savedExternalStatus === "not_advertised"
                  ? "Saved connection is no longer advertised"
                  : savedExternalOption?.availability.state === "unavailable"
                    ? "Saved connection is unavailable"
                    : "Saved connection remains unchanged"
              }
              description={
                savedExternalStatus === "not_advertised"
                  ? "The daemon no longer advertises this saved identity. It remains unchanged until you explicitly choose a replacement."
                  : savedExternalOption?.availability.state === "unavailable"
                    ? savedExternalOption.availability.detail
                    : "Choose an advertised connection explicitly to replace this saved identity. Unavailable connections cannot be rebound automatically."
              }
            />
          )}
          <Selector
            label="Replace with advertised connection"
            value={selectedExternalOptionValue}
            options={(externalEventCatalog?.options ?? []).map((option) => ({
              value: externalEventCatalogOptionValue(option),
              label: `${option.integration.label} · ${option.eventContract.capabilityId}@${option.eventContract.version}`,
              description: option.host.label,
            }))}
            placeholder="Choose an available connection"
            isDisabled={disabled || !(externalEventCatalog?.options.length ?? 0)}
            disabledMessage={
              externalEventLoadIssue || "No available external event connections are advertised."
            }
            onChange={(value) => {
              setExternalSelectionKey(currentExternalSelectionKey);
              setExternalOptionValue(value);
              setExternalCorrelationValue("");
              setExternalApplicabilityValue("");
            }}
          />
          <Selector
            label="Correlation"
            value={selectedExternalCorrelationValue}
            options={(externalOption?.correlationOptions ?? []).map((correlation) => ({
              value: externalEventCatalogCorrelationValue(correlation),
              label:
                correlation.kind === "fact" ? "Fact id" : `Subject · ${correlation.eventFieldId}`,
            }))}
            placeholder="Choose an advertised correlation mode"
            isDisabled={disabled || !externalOption}
            disabledMessage="Choose an external event connection first."
            onChange={(value) => {
              setExternalSelectionKey(currentExternalSelectionKey);
              setExternalCorrelationValue(value);
            }}
          />
          <Selector
            label="Applicability"
            value={selectedExternalApplicabilityValue}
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
              setExternalSelectionKey(currentExternalSelectionKey);
              setExternalApplicabilityValue(value);
            }}
          />
          <Button
            label="Use selected external event connection"
            variant="secondary"
            isDisabled={
              disabled || !externalOption || !externalCorrelation || !externalApplicability
            }
            onClick={replaceFromExternalEventCatalog}
          />
          <TextInput
            label="Timeout (ms)"
            value={String(editable.timeoutMs)}
            onChange={(value) =>
              changePositiveInteger(value, "timeoutMs", "Wait timeout", (timeoutMs) => ({
                ...editable,
                timeoutMs,
              }))
            }
            isDisabled={disabled}
            isRequired
          />
          <Selector
            label="On timeout"
            value={editable.onTimeout}
            options={[
              { value: "fail", label: "Fail" },
              { value: "needs_attention", label: "Needs attention" },
            ]}
            isDisabled={disabled}
            onChange={(onTimeout) =>
              replace({ ...editable, onTimeout: onTimeout as typeof editable.onTimeout })
            }
          />
        </VStack>
      )}
      {candidateIssues.length > 0 && (
        <Banner status="error" title="Replacement is incomplete" description={candidateIssues[0]} />
      )}
      <Divider />
      <Button
        label="Apply control-step changes"
        isDisabled={disabled || !canApply}
        onClick={() => {
          if (
            workflowControlStepCanApply({
              isCurrent: isCurrentEditor,
              isDirty,
              fieldErrors,
              candidateIssues,
            })
          ) {
            onReplaceStep(editable);
          }
        }}
      />
    </VStack>
  );
}
