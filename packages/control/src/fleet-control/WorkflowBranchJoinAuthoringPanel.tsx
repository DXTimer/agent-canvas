import { useMemo, useState } from "react";
import type { WorkflowAuthoredDraft, WorkflowDraftMutation } from "@agent-canvas/shared";
import { workflowV5GraphProjection } from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { MultiSelector } from "@astryxdesign/core/MultiSelector";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import type {
  WorkflowExecutableDocumentV4,
  WorkflowExecutableStepV4,
} from "../../../shared/src/workflow-branch-join-contract";
import {
  buildConnectWorkflowBindingBatch,
  buildConnectWorkflowDependencyBatch,
  buildDisconnectWorkflowBindingBatch,
  buildDisconnectWorkflowDependencyBatch,
  buildRemoveWorkflowBranchBatch,
  buildWorkflowBranchBatch,
  buildWorkflowJoinBatch,
  changeWorkflowBindingSource,
  changeWorkflowBranchSource,
  changeWorkflowDependencyPredecessor,
  changeWorkflowJoinKind,
  emptyWorkflowBindingDraft,
  emptyWorkflowDependencyDraft,
  gateWorkflowBranchJoinSubmission,
  isWorkflowBranchStep,
  isWorkflowTerminalPolicy,
  workflowBindingSourceOptions,
  workflowBindingTargetOptions,
  workflowBranchDraftFromStep,
  workflowBranchJoinAuthoringScope,
  workflowBranchSourceOptions,
  workflowGuardOptions,
  workflowJoinDraftFromStep,
  workflowJoinSelectorOptions,
  workflowPredecessorOptions,
  workflowSelectedRouteOutcomes,
  workflowV4UpgradeBatch,
  workflowV4UpgradeIssue,
  type WorkflowBindingDraft,
  type WorkflowBranchDraft,
  type WorkflowDependencyDraft,
  type WorkflowEqualityOutcomeDraft,
  type WorkflowJoinDraft,
  type WorkflowBranchJoinBatchResult,
} from "./workflow-branch-join-authoring-model";

export type WorkflowBranchJoinAuthoringPanelProps = {
  draft: WorkflowAuthoredDraft;
  selectedStep?: WorkflowExecutableStepV4;
  disabled?: boolean;
  onMutate: (mutations: readonly WorkflowDraftMutation[], stepId?: string, isNew?: boolean) => void;
};

export type ScopedPanelState = {
  scope: string;
  branch: WorkflowBranchDraft;
  dependency: WorkflowDependencyDraft;
  join: WorkflowJoinDraft;
  binding: WorkflowBindingDraft;
  issue: string;
};

const EMPTY_V4_DOCUMENT = {
  documentSchemaVersion: 4,
  title: "Unavailable",
  triggers: [],
  inputs: [],
  outputs: [],
  steps: [],
  dataBindings: [],
  policies: { failureMode: "fail_fast" },
} as const satisfies WorkflowExecutableDocumentV4;

function scopedPanelState(
  scope: string,
  document: WorkflowExecutableDocumentV4,
  selectedStep: WorkflowExecutableStepV4 | undefined,
): ScopedPanelState {
  return {
    scope,
    branch: workflowBranchDraftFromStep(
      document,
      isWorkflowBranchStep(selectedStep) ? selectedStep : undefined,
    ),
    dependency: emptyWorkflowDependencyDraft(),
    join: workflowJoinDraftFromStep(document, selectedStep),
    binding: emptyWorkflowBindingDraft(),
    issue: "",
  };
}

function selectorOptions<T extends { value: string; label: string; description?: string }>(
  options: readonly T[],
) {
  return options.map(({ value, label, description }) => ({ value, label, description }));
}

function equalityOutcomeLabel(index: number) {
  return `Equality outcome ${index + 1}`;
}

export function currentWorkflowBranchJoinPanelState(
  scope: string,
  state: ScopedPanelState,
  fallback: ScopedPanelState,
) {
  return state.scope === scope ? state : fallback;
}

/**
 * Mount-ready schema-v4 branch/join authoring inspector. It emits only typed
 * mutation batches; the parent remains responsible for the shared serialized
 * draft mutation queue and optional layout placement for a newly added branch.
 */
export function WorkflowBranchJoinAuthoringPanel({
  draft,
  selectedStep: selectedStepProp,
  disabled = false,
  onMutate,
}: WorkflowBranchJoinAuthoringPanelProps) {
  const document =
    draft.executable.documentSchemaVersion === 5
      ? workflowV5GraphProjection(draft.executable)
      : draft.executable.documentSchemaVersion === 4
        ? (draft.executable as WorkflowExecutableDocumentV4)
        : EMPTY_V4_DOCUMENT;
  const selectedStep = document.steps.find((step) => step.id === selectedStepProp?.id);
  const scope = workflowBranchJoinAuthoringScope(draft, selectedStep);
  const fallbackState = useMemo(
    () => scopedPanelState(scope, document, selectedStep),
    [document, scope, selectedStep],
  );
  const [storedState, setStoredState] = useState<ScopedPanelState>(fallbackState);
  const state = currentWorkflowBranchJoinPanelState(scope, storedState, fallbackState);

  const update = (change: Partial<Omit<ScopedPanelState, "scope">>) => {
    setStoredState((current) => ({
      ...currentWorkflowBranchJoinPanelState(scope, current, fallbackState),
      ...change,
      scope,
    }));
  };
  const emit = (candidate: WorkflowBranchJoinBatchResult) => {
    const result = gateWorkflowBranchJoinSubmission(scope, state.scope, candidate);
    if (!result.ok) {
      update({ issue: result.issue });
      return;
    }
    update({ issue: "" });
    onMutate(result.mutations, result.stepId, result.isNew);
  };

  if (
    draft.executable.documentSchemaVersion !== 4 &&
    draft.executable.documentSchemaVersion !== 5
  ) {
    const upgradeIssue = workflowV4UpgradeIssue(draft);
    return (
      <VStack gap={3}>
        <Heading level={3}>Branch and join authoring</Heading>
        <Text type="supporting" color="secondary">
          Explicit branch outcomes and guarded joins require workflow schema v4.
        </Text>
        {upgradeIssue && (
          <Banner status="warning" title="Upgrade is not ready" description={upgradeIssue} />
        )}
        <Button
          label="Enable branch and join authoring"
          variant="secondary"
          isDisabled={disabled || Boolean(upgradeIssue)}
          tooltip={upgradeIssue || undefined}
          onClick={() => emit(workflowV4UpgradeBatch(draft))}
        />
      </VStack>
    );
  }

  const branch = isWorkflowBranchStep(selectedStep) ? selectedStep : undefined;
  const branchSources = workflowBranchSourceOptions(document, branch?.id);
  const predecessors = selectedStep ? workflowPredecessorOptions(document, selectedStep) : [];
  const guards = workflowGuardOptions(document);
  const joinSelectors = workflowJoinSelectorOptions(document);
  const selectedJoinOutcomes = workflowSelectedRouteOutcomes(document, state.join.selectorValue);
  const bindingSources = workflowBindingSourceOptions(document);
  const bindingTargets = workflowBindingTargetOptions(document, state.binding.sourceValue);
  const selectedBindingSource = bindingSources.find(
    (option) => option.value === state.binding.sourceValue,
  );
  const relevantBindings = selectedStep
    ? document.dataBindings.filter(
        (binding) =>
          binding.target.kind === "step_input" && binding.target.stepId === selectedStep.id,
      )
    : [];

  const updateEqualityOutcome = (index: number, change: Partial<WorkflowEqualityOutcomeDraft>) => {
    update({
      branch: {
        ...state.branch,
        equalityOutcomes: state.branch.equalityOutcomes.map((outcome, outcomeIndex) =>
          outcomeIndex === index ? { ...outcome, ...change } : outcome,
        ),
      },
    });
  };

  return (
    <VStack gap={5}>
      <VStack gap={2}>
        <Heading level={3}>Branch and join authoring</Heading>
        {draft.executable.documentSchemaVersion === 4 && (
          <Banner
            status="warning"
            title="Schema v4 requires manual root admission"
            description="Activation validates the full branch, join and control graph against the daemon’s installed capabilities. Nonmanual root triggers are not yet supported."
          />
        )}
        {state.issue && (
          <Banner
            status="error"
            title="Branch or join configuration is incomplete"
            description={state.issue}
          />
        )}
      </VStack>

      <VStack gap={3}>
        <VStack gap={0.5}>
          <Heading level={4}>{branch ? "Branch settings" : "Add branch"}</Heading>
          <Text type="supporting" color="secondary">
            Route a finite scalar input through explicit typed equality outcomes and an optional
            default outcome.
          </Text>
        </VStack>
        <TextInput
          label="Branch step id"
          value={state.branch.id}
          isDisabled={disabled || Boolean(branch)}
          disabledMessage={branch ? "A persisted step id cannot change." : undefined}
          onChange={(value) => update({ branch: { ...state.branch, id: value } })}
        />
        <TextInput
          label="Branch title"
          value={state.branch.title}
          isDisabled={disabled}
          onChange={(value) => update({ branch: { ...state.branch, title: value } })}
        />
        <Selector
          label="Finite scalar source"
          value={state.branch.sourceValue}
          options={selectorOptions(branchSources)}
          placeholder="Choose a workflow input or step output"
          isDisabled={disabled || branchSources.length === 0}
          disabledMessage="This workflow has no finite scalar source."
          onChange={(value) => update({ branch: changeWorkflowBranchSource(state.branch, value) })}
        />
        {state.branch.equalityOutcomes.map((outcome, index) => (
          <VStack gap={2} key={`${index}:${outcome.id}`}>
            <Heading level={5}>{equalityOutcomeLabel(index)}</Heading>
            <HStack gap={2} align="start">
              <TextInput
                label={`${equalityOutcomeLabel(index)} id`}
                value={outcome.id}
                isDisabled={disabled}
                onChange={(value) => updateEqualityOutcome(index, { id: value })}
              />
              <TextInput
                label={`${equalityOutcomeLabel(index)} label`}
                value={outcome.label}
                isDisabled={disabled}
                onChange={(value) => updateEqualityOutcome(index, { label: value })}
              />
            </HStack>
            <Selector
              label={`${equalityOutcomeLabel(index)} scalar type`}
              value={outcome.scalarKind}
              options={[
                { value: "string", label: "String" },
                { value: "number", label: "Number" },
                { value: "boolean", label: "Boolean" },
                { value: "null", label: "Null" },
              ]}
              isDisabled={disabled}
              onChange={(value) =>
                updateEqualityOutcome(index, {
                  scalarKind: value as WorkflowEqualityOutcomeDraft["scalarKind"],
                  value: value === "boolean" ? "true" : "",
                })
              }
            />
            {outcome.scalarKind === "boolean" ? (
              <Selector
                label={`${equalityOutcomeLabel(index)} value`}
                value={outcome.value}
                options={[
                  { value: "true", label: "True" },
                  { value: "false", label: "False" },
                ]}
                isDisabled={disabled}
                onChange={(value) => updateEqualityOutcome(index, { value })}
              />
            ) : outcome.scalarKind === "null" ? (
              <Text type="supporting" color="secondary">
                This equality outcome matches the null value.
              </Text>
            ) : (
              <TextInput
                label={`${equalityOutcomeLabel(index)} value`}
                value={outcome.value}
                isDisabled={disabled}
                onChange={(value) => updateEqualityOutcome(index, { value })}
              />
            )}
            {state.branch.equalityOutcomes.length > 1 && (
              <Button
                label={`Remove ${equalityOutcomeLabel(index).toLowerCase()}`}
                variant="ghost"
                isDisabled={disabled}
                onClick={() =>
                  update({
                    branch: {
                      ...state.branch,
                      equalityOutcomes: state.branch.equalityOutcomes.filter(
                        (_candidate, candidateIndex) => candidateIndex !== index,
                      ),
                    },
                  })
                }
              />
            )}
          </VStack>
        ))}
        <Button
          label="Add equality outcome"
          variant="ghost"
          isDisabled={disabled || state.branch.equalityOutcomes.length >= 20}
          onClick={() =>
            update({
              branch: {
                ...state.branch,
                equalityOutcomes: [
                  ...state.branch.equalityOutcomes,
                  { id: "", label: "", scalarKind: "string", value: "" },
                ],
              },
            })
          }
        />
        <Selector
          label="Fallback route"
          value={state.branch.fallback}
          options={[
            { value: "default", label: "Default unmatched values" },
            { value: "none", label: "No default — equality routes are exhaustive" },
          ]}
          isDisabled={disabled}
          onChange={(value) =>
            update({
              branch: {
                ...state.branch,
                fallback: value === "none" ? "none" : "default",
              },
            })
          }
        />
        {state.branch.fallback === "default" && (
          <HStack gap={2} align="start">
            <TextInput
              label="Default outcome id"
              value={state.branch.defaultOutcomeId}
              isDisabled={disabled}
              onChange={(value) => update({ branch: { ...state.branch, defaultOutcomeId: value } })}
            />
            <TextInput
              label="Default outcome label"
              value={state.branch.defaultOutcomeLabel}
              isDisabled={disabled}
              onChange={(value) =>
                update({ branch: { ...state.branch, defaultOutcomeLabel: value } })
              }
            />
          </HStack>
        )}
        <HStack gap={2}>
          <Button
            label={branch ? "Save branch" : "Add branch"}
            isDisabled={disabled}
            onClick={() =>
              emit(buildWorkflowBranchBatch({ draft, form: state.branch, existing: branch }))
            }
          />
          {branch && (
            <Button
              label="Remove branch"
              variant="destructive"
              isDisabled={disabled}
              onClick={() =>
                emit(buildRemoveWorkflowBranchBatch({ draft, branchStepId: branch.id }))
              }
            />
          )}
        </HStack>
      </VStack>

      {selectedStep && (
        <VStack gap={4}>
          <VStack gap={3}>
            <VStack gap={0.5}>
              <Heading level={4}>Predecessors for {selectedStep.title}</Heading>
              <Text type="supporting" color="secondary">
                Connect an explicit dependency and guard. SELECTED joins also require route
                membership in the same atomic batch.
              </Text>
            </VStack>
            <Selector
              label="New predecessor"
              value={state.dependency.predecessorStepId}
              options={selectorOptions(predecessors)}
              placeholder="Choose a step"
              isDisabled={disabled || predecessors.length === 0}
              disabledMessage="Every available step is already connected."
              onChange={(value) =>
                update({
                  dependency: changeWorkflowDependencyPredecessor(state.dependency, value),
                })
              }
            />
            <Selector
              label="Predecessor availability"
              value={state.dependency.guardValue}
              options={selectorOptions(guards)}
              isDisabled={disabled}
              onChange={(value) =>
                update({ dependency: { ...state.dependency, guardValue: value } })
              }
            />
            {selectedStep.dependencyJoin.kind === "selected" && (
              <MultiSelector
                label="SELECTED route membership"
                value={[...state.dependency.selectedRouteOutcomeIds]}
                options={selectedStep.dependencyJoin.routes.map((route) => ({
                  value: route.outcomeId,
                  label: route.outcomeId,
                }))}
                placeholder="Choose one or more outcomes"
                triggerDisplay="labels"
                isDisabled={disabled}
                onChange={(value) =>
                  update({
                    dependency: { ...state.dependency, selectedRouteOutcomeIds: value },
                  })
                }
              />
            )}
            <Button
              label="Connect predecessor"
              variant="secondary"
              isDisabled={disabled || !state.dependency.predecessorStepId}
              onClick={() =>
                emit(
                  buildConnectWorkflowDependencyBatch({
                    draft,
                    targetStepId: selectedStep.id,
                    form: state.dependency,
                  }),
                )
              }
            />
            {selectedStep.dependsOn.map((dependency) => (
              <HStack gap={2} key={dependency.stepId} justify="between">
                <Text>
                  {dependency.stepId} · {dependency.availability.kind}
                </Text>
                <Button
                  label={`Disconnect ${dependency.stepId}`}
                  variant="ghost"
                  isDisabled={disabled}
                  onClick={() =>
                    emit(
                      buildDisconnectWorkflowDependencyBatch({
                        draft,
                        targetStepId: selectedStep.id,
                        predecessorStepId: dependency.stepId,
                      }),
                    )
                  }
                />
              </HStack>
            ))}
          </VStack>

          <VStack gap={3}>
            <VStack gap={0.5}>
              <Heading level={4}>Join policy</Heading>
              <Text type="supporting" color="secondary">
                ALL waits for every predecessor, ANY selects one durable success, and SELECTED maps
                every selector outcome to explicit predecessor membership.
              </Text>
            </VStack>
            <Selector
              label="Join type"
              value={state.join.kind}
              options={[
                { value: "all", label: "ALL predecessors" },
                { value: "any", label: "ANY successful predecessor" },
                { value: "selected", label: "SELECTED route predecessors" },
              ]}
              isDisabled={disabled}
              onChange={(value) =>
                update({
                  join: changeWorkflowJoinKind(
                    state.join,
                    value === "any" || value === "selected" ? value : "all",
                  ),
                })
              }
            />
            {state.join.kind !== "all" && (
              <Selector
                label={
                  state.join.kind === "any"
                    ? "When no predecessor succeeds"
                    : "When a selected predecessor does not succeed"
                }
                value={state.join.terminalPolicy}
                options={[
                  { value: "skip", label: "Skip this step" },
                  { value: "fail", label: "Fail the workflow" },
                  { value: "needs_attention", label: "Require operator attention" },
                ]}
                isDisabled={disabled}
                onChange={(value) => {
                  if (isWorkflowTerminalPolicy(value)) {
                    update({ join: { ...state.join, terminalPolicy: value } });
                  }
                }}
              />
            )}
            {state.join.kind === "selected" && (
              <VStack gap={2}>
                <Selector
                  label="Outcome selector"
                  value={state.join.selectorValue}
                  options={selectorOptions(joinSelectors)}
                  placeholder="Choose a branch or decision"
                  isDisabled={disabled || joinSelectors.length === 0}
                  disabledMessage="Add a branch or decision step first."
                  onChange={(value) =>
                    update({
                      join: {
                        ...state.join,
                        selectorValue: value,
                        routes: Object.fromEntries(
                          workflowSelectedRouteOutcomes(document, value).map((outcome) => [
                            outcome.id,
                            [],
                          ]),
                        ),
                      },
                    })
                  }
                />
                {selectedJoinOutcomes.map((outcome) => (
                  <MultiSelector
                    key={outcome.id}
                    label={`${outcome.label} predecessors`}
                    description={`Route outcome · ${outcome.id}`}
                    value={[...(state.join.routes[outcome.id] ?? [])]}
                    options={selectedStep.dependsOn.map((dependency) => ({
                      value: dependency.stepId,
                      label:
                        document.steps.find((step) => step.id === dependency.stepId)?.title ??
                        dependency.stepId,
                    }))}
                    placeholder="Choose route predecessors"
                    triggerDisplay="labels"
                    isDisabled={disabled}
                    onChange={(value) =>
                      update({
                        join: {
                          ...state.join,
                          routes: { ...state.join.routes, [outcome.id]: value },
                        },
                      })
                    }
                  />
                ))}
              </VStack>
            )}
            <Button
              label="Save join policy"
              variant="secondary"
              isDisabled={disabled}
              onClick={() =>
                emit(
                  buildWorkflowJoinBatch({
                    draft,
                    targetStepId: selectedStep.id,
                    form: state.join,
                  }),
                )
              }
            />
          </VStack>

          <VStack gap={3}>
            <VStack gap={0.5}>
              <Heading level={4}>Typed data binding</Heading>
              <Text type="supporting" color="secondary">
                Required step inputs are satisfied only by global typed bindings. Step-output
                bindings declare their availability guard explicitly.
              </Text>
            </VStack>
            <TextInput
              label="Binding id"
              value={state.binding.id}
              isDisabled={disabled}
              onChange={(value) => update({ binding: { ...state.binding, id: value } })}
            />
            <Selector
              label="Binding source"
              value={state.binding.sourceValue}
              options={selectorOptions(bindingSources)}
              placeholder="Choose a workflow input or step output"
              isDisabled={disabled || bindingSources.length === 0}
              onChange={(value) =>
                update({
                  binding: changeWorkflowBindingSource(state.binding, value),
                })
              }
            />
            <Selector
              label="Schema-compatible target"
              value={state.binding.targetValue}
              options={selectorOptions(bindingTargets)}
              placeholder="Choose a step input or workflow output"
              isDisabled={disabled || bindingTargets.length === 0}
              disabledMessage="Choose a source with a compatible target."
              onChange={(value) => update({ binding: { ...state.binding, targetValue: value } })}
            />
            {selectedBindingSource?.data.source.kind === "step_output" && (
              <Selector
                label="Binding availability"
                value={state.binding.guardValue}
                options={selectorOptions(guards)}
                isDisabled={disabled}
                onChange={(value) => update({ binding: { ...state.binding, guardValue: value } })}
              />
            )}
            <Button
              label="Connect typed binding"
              variant="secondary"
              isDisabled={disabled || !state.binding.sourceValue || !state.binding.targetValue}
              onClick={() => emit(buildConnectWorkflowBindingBatch({ draft, form: state.binding }))}
            />
            {relevantBindings.map((binding) => (
              <HStack gap={2} key={binding.id} justify="between">
                <Text>{binding.id}</Text>
                <Button
                  label={`Disconnect binding ${binding.id}`}
                  variant="ghost"
                  isDisabled={disabled}
                  onClick={() =>
                    emit(buildDisconnectWorkflowBindingBatch({ draft, bindingId: binding.id }))
                  }
                />
              </HStack>
            ))}
          </VStack>
        </VStack>
      )}
    </VStack>
  );
}
