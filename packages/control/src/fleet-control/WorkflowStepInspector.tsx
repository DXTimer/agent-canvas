import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import type {
  WorkflowAuthoringStep,
  WorkflowDecisionOutcome,
  WorkflowExecutionProfile,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";

export type WorkflowStepInspectorProps = {
  step: WorkflowAuthoringStep;
  executionProfiles: readonly WorkflowExecutionProfile[];
  disabled?: boolean;
  onReplaceStep: (next: WorkflowAuthoringStep) => void;
};

type OutcomeDraft = Omit<WorkflowDecisionOutcome, "value"> & { valueText: string };

function prettyJson(value: unknown) {
  return JSON.stringify(value, null, 2);
}

function outcomeDraft(outcome: WorkflowDecisionOutcome): OutcomeDraft {
  return {
    ...outcome,
    valueText: outcome.value === undefined ? "" : prettyJson(outcome.value),
  };
}

function parseSchema(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function parseOutcomes(drafts: readonly OutcomeDraft[]): WorkflowDecisionOutcome[] | undefined {
  const outcomes: WorkflowDecisionOutcome[] = [];
  for (const draft of drafts) {
    if (!draft.id.trim() || !draft.label.trim()) return undefined;
    if (!draft.valueText.trim()) {
      outcomes.push({
        id: draft.id.trim(),
        label: draft.label.trim(),
        response: draft.response,
        runOutcome: draft.runOutcome,
      });
      continue;
    }
    try {
      outcomes.push({
        id: draft.id.trim(),
        label: draft.label.trim(),
        response: draft.response,
        runOutcome: draft.runOutcome,
        value: JSON.parse(draft.valueText),
      });
    } catch {
      return undefined;
    }
  }
  const ids = new Set(outcomes.map((outcome) => outcome.id));
  const responses = new Set(outcomes.map((outcome) => outcome.response));
  return outcomes.length === ids.size &&
    ["approve", "deny", "cancel"].every((response) =>
      responses.has(response as OutcomeDraft["response"]),
    )
    ? outcomes
    : undefined;
}

function replacementError(step: WorkflowAuthoringStep) {
  if (!step.title.trim()) return "A step title is required before this replacement can be applied.";
  if (step.kind === "agent" && !step.objective.trim()) {
    return "An agent objective is required before this replacement can be applied.";
  }
  if (step.kind === "agent" && !step.execution.profileId.trim()) {
    return "Select a provider profile before this replacement can be applied.";
  }
  return "";
}

function stepKindLabel(step: WorkflowAuthoringStep) {
  switch (step.kind) {
    case "agent":
      return "Agent step";
    case "decision":
      return "Decision step";
    case "action":
      return "Action step";
    default:
      return "Unsupported control step";
  }
}

/**
 * Controlled inspector for schema-v1 steps. It only emits complete replacement
 * steps, retaining invalid JSON and incomplete outcome rows in local form state
 * until an adapter can safely accept a legal replacement.
 */
export function WorkflowStepInspector({
  step,
  executionProfiles,
  disabled = false,
  onReplaceStep,
}: WorkflowStepInspectorProps) {
  const [editable, setEditable] = useState(step);
  const [inputSchemaText, setInputSchemaText] = useState(
    step.kind === "decision" ? prettyJson(step.inputSchema) : "{}",
  );
  const [inputSchemaError, setInputSchemaError] = useState("");
  const [outcomes, setOutcomes] = useState<OutcomeDraft[]>(
    step.kind === "decision" ? step.outcomes.map(outcomeDraft) : [],
  );
  const [outcomeError, setOutcomeError] = useState("");
  const [replacementIssue, setReplacementIssue] = useState("");
  const isDirty = JSON.stringify(editable) !== JSON.stringify(step);
  const isEditable = step.kind === "agent" || step.kind === "decision" || step.kind === "action";
  const selectedProfileValue =
    editable.kind === "agent" && editable.execution.profile
      ? `${editable.execution.profile.id}@${editable.execution.profile.version}`
      : "";

  useEffect(() => {
    setEditable(step);
    setInputSchemaText(step.kind === "decision" ? prettyJson(step.inputSchema) : "{}");
    setInputSchemaError("");
    setOutcomes(step.kind === "decision" ? step.outcomes.map(outcomeDraft) : []);
    setOutcomeError("");
    setReplacementIssue("");
  }, [step]);

  const replace = (next: WorkflowAuthoringStep) => {
    setEditable(next);
    const issue = replacementError(next);
    setReplacementIssue(issue);
  };

  const changeTitle = (title: string) => replace({ ...editable, title });

  const changeSchema = (value: string) => {
    setInputSchemaText(value);
    const inputSchema = parseSchema(value);
    if (!inputSchema) {
      setInputSchemaError("Input schema must be a JSON object.");
      return;
    }
    setInputSchemaError("");
    if (editable.kind === "decision") replace({ ...editable, inputSchema });
  };

  const changeOutcome = (index: number, patch: Partial<OutcomeDraft>) => {
    setOutcomes((current) => {
      const next = current.map((outcome, candidateIndex) =>
        candidateIndex === index ? { ...outcome, ...patch } : outcome,
      );
      const parsed = parseOutcomes(next);
      if (!parsed) {
        setOutcomeError(
          "Each outcome needs a unique id, label, valid optional JSON value, and approve/deny/cancel coverage.",
        );
        return next;
      }
      setOutcomeError("");
      if (editable.kind === "decision") replace({ ...editable, outcomes: parsed });
      return next;
    });
  };

  const addOutcome = () => {
    const next = [
      ...outcomes,
      {
        id: `outcome-${globalThis.crypto.randomUUID()}`,
        label: "New outcome",
        response: "approve" as const,
        runOutcome: "continue" as const,
        valueText: "",
      },
    ];
    setOutcomes(next);
    const parsed = parseOutcomes(next);
    if (editable.kind === "decision" && parsed) replace({ ...editable, outcomes: parsed });
  };

  const removeOutcome = (index: number) => {
    const next = outcomes.filter((_, candidateIndex) => candidateIndex !== index);
    const parsed = parseOutcomes(next);
    if (!parsed || editable.kind !== "decision") return;
    setOutcomes(next);
    setOutcomeError("");
    replace({ ...editable, outcomes: parsed });
  };

  return (
    <VStack gap={4}>
      <VStack gap={1}>
        <Heading level={3}>{stepKindLabel(step)}</Heading>
        <Text type="supporting" color="secondary">
          {step.kind === "agent" || step.kind === "decision" || step.kind === "action"
            ? "Applying settings keeps this step's identity and connections intact."
            : "This control step is shown honestly but cannot be edited until its runtime support is enabled."}
        </Text>
      </VStack>
      <TextInput
        label="Title"
        value={editable.title}
        onChange={changeTitle}
        isDisabled={disabled || !isEditable}
        isRequired
      />
      {replacementIssue && (
        <Banner status="error" title="Replacement is incomplete" description={replacementIssue} />
      )}
      {editable.kind === "action" && (
        <VStack gap={2}>
          <Heading level={4}>Capability</Heading>
          <Text type="supporting" color="secondary">
            {editable.capability.capabilityId} · v{editable.capability.version}
          </Text>
        </VStack>
      )}
      {editable.kind === "agent" && (
        <VStack gap={3}>
          <TextArea
            label="Objective"
            value={editable.objective}
            onChange={(objective) => replace({ ...editable, objective })}
            isDisabled={disabled}
            rows={4}
            isRequired
          />
          <Selector
            label="Provider profile"
            value={selectedProfileValue}
            options={executionProfiles.map((profile) => ({
              value: `${profile.id}@${profile.version}`,
              label: `${profile.title} · ${profile.id}@${profile.version}`,
              description: `${profile.model} · ${profile.runtimeMode}`,
            }))}
            placeholder="Choose an immutable execution profile"
            isDisabled={disabled || executionProfiles.length === 0}
            disabledMessage={
              executionProfiles.length
                ? undefined
                : "No immutable execution profiles are available for this workflow."
            }
            onChange={(value) => {
              const profile = executionProfiles.find(
                (candidate) => `${candidate.id}@${candidate.version}` === value,
              );
              if (!profile || editable.kind !== "agent") return;
              replace({
                ...editable,
                execution: {
                  ...editable.execution,
                  profileId: profile.id,
                  profile: { id: profile.id, version: profile.version },
                },
              });
            }}
          />
          <Selector
            label="Authority"
            value={editable.execution.authority.mode}
            options={[
              { value: "read_only", label: "Read only" },
              { value: "workspace_write", label: "Workspace write" },
              { value: "external_write", label: "External write" },
            ]}
            isDisabled={disabled}
            onChange={(mode) =>
              replace({
                ...editable,
                execution: {
                  ...editable.execution,
                  authority: {
                    ...editable.execution.authority,
                    mode: mode as typeof editable.execution.authority.mode,
                  },
                },
              })
            }
          />
          <Selector
            label="Acceptance"
            value={editable.execution.resultContract.acceptance}
            options={[
              { value: "capture_only", label: "Capture report" },
              { value: "accept_valid_report", label: "Accept valid report" },
            ]}
            isDisabled={disabled}
            onChange={(acceptance) =>
              replace({
                ...editable,
                execution: {
                  ...editable.execution,
                  resultContract: {
                    ...editable.execution.resultContract,
                    acceptance: acceptance as typeof editable.execution.resultContract.acceptance,
                  },
                },
              })
            }
          />
        </VStack>
      )}
      {editable.kind === "decision" && (
        <VStack gap={3}>
          <TextArea
            label="Question"
            value={editable.question}
            onChange={(question) => replace({ ...editable, question })}
            isDisabled={disabled}
            rows={3}
            isRequired
          />
          <TextArea
            label="Input schema (JSON)"
            description="Provide a JSON object. Invalid JSON stays local until it becomes a valid replacement."
            value={inputSchemaText}
            onChange={changeSchema}
            isDisabled={disabled}
            rows={5}
            status={inputSchemaError ? { type: "error", message: inputSchemaError } : undefined}
          />
          <Divider />
          <HStack gap={2} vAlign="center">
            <Heading level={4}>Outcomes</Heading>
            <StackItem size="fill" />
            <Button
              label="Add outcome"
              size="sm"
              variant="secondary"
              icon={<Icon icon={Plus} size="sm" />}
              isDisabled={disabled}
              onClick={addOutcome}
            />
          </HStack>
          {outcomeError && (
            <Banner status="error" title="Outcome is incomplete" description={outcomeError} />
          )}
          {outcomes.map((outcome, index) => (
            <VStack key={`${outcome.id}-${index}`} gap={2}>
              <HStack gap={2} vAlign="center">
                <Heading level={4}>Outcome {index + 1}</Heading>
                <StackItem size="fill" />
                <IconButton
                  label={`Remove outcome ${index + 1}`}
                  tooltip="Remove outcome"
                  variant="ghost"
                  size="sm"
                  icon={<Icon icon={Trash2} size="sm" />}
                  isDisabled={disabled || outcomes.length <= 1}
                  onClick={() => removeOutcome(index)}
                />
              </HStack>
              <TextInput
                label="Outcome id"
                value={outcome.id}
                onChange={(id) => changeOutcome(index, { id })}
                isDisabled={disabled}
                isRequired
              />
              <TextInput
                label="Outcome label"
                value={outcome.label}
                onChange={(label) => changeOutcome(index, { label })}
                isDisabled={disabled}
                isRequired
              />
              <HStack gap={2} wrap="wrap">
                <StackItem size="fill">
                  <Selector
                    label="Response"
                    value={outcome.response}
                    options={[
                      { value: "approve", label: "Approve" },
                      { value: "deny", label: "Deny" },
                      { value: "cancel", label: "Cancel" },
                    ]}
                    isDisabled={disabled}
                    onChange={(response) =>
                      changeOutcome(index, { response: response as OutcomeDraft["response"] })
                    }
                  />
                </StackItem>
                <StackItem size="fill">
                  <Selector
                    label="Run outcome"
                    value={outcome.runOutcome}
                    options={[
                      { value: "continue", label: "Continue" },
                      { value: "fail", label: "Fail" },
                      { value: "cancel", label: "Cancel" },
                    ]}
                    isDisabled={disabled}
                    onChange={(runOutcome) =>
                      changeOutcome(index, { runOutcome: runOutcome as OutcomeDraft["runOutcome"] })
                    }
                  />
                </StackItem>
              </HStack>
              <TextArea
                label="Outcome value (optional JSON)"
                value={outcome.valueText}
                onChange={(valueText) => changeOutcome(index, { valueText })}
                isDisabled={disabled}
                rows={2}
              />
              <Divider />
            </VStack>
          ))}
        </VStack>
      )}
      <Divider />
      <Button
        label="Apply step changes"
        isDisabled={
          disabled ||
          !isEditable ||
          !isDirty ||
          Boolean(replacementIssue || inputSchemaError || outcomeError)
        }
        onClick={() => onReplaceStep(editable)}
      />
    </VStack>
  );
}
