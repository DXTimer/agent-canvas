import {
  applyWorkflowDraftMutations,
  canonicalWorkflowJson,
  validateWorkflowDraft,
  workflowDraftMutationSchema,
  workflowV5GraphProjection,
  type WorkflowAuthoredDraft,
  type WorkflowDraftMutation,
} from "@agent-canvas/shared";
import type {
  WorkflowAvailabilityGuard,
  WorkflowBranchOutcome,
  WorkflowBranchScalar,
  WorkflowBranchSource,
  WorkflowBranchStepV4,
  WorkflowDataBindingV4,
  WorkflowDependencyJoinV4,
  WorkflowExecutableDocumentV4,
  WorkflowExecutableStepV4,
  WorkflowJoinSelector,
  WorkflowJoinTerminalPolicy,
  WorkflowStepOutputDataBindingV4,
} from "../../../shared/src/workflow-branch-join-contract";

export const workflowBranchJoinUpgradeMutation = {
  type: "upgrade_document_schema",
  targetVersion: 4,
} as const satisfies WorkflowDraftMutation;

export type WorkflowScalarInputKind = "string" | "number" | "boolean" | "null";

export type WorkflowEqualityOutcomeDraft = {
  id: string;
  label: string;
  scalarKind: WorkflowScalarInputKind;
  value: string;
};

export type WorkflowBranchDraft = {
  id: string;
  title: string;
  sourceValue: string;
  equalityOutcomes: readonly WorkflowEqualityOutcomeDraft[];
  fallback: "default" | "none";
  defaultOutcomeId: string;
  defaultOutcomeLabel: string;
};

export type WorkflowJoinDraft = {
  kind: "all" | "any" | "selected";
  terminalPolicy: WorkflowJoinTerminalPolicy;
  selectorValue: string;
  routes: Readonly<Record<string, readonly string[]>>;
};

export type WorkflowDependencyDraft = {
  predecessorStepId: string;
  guardValue: string;
  selectedRouteOutcomeIds: readonly string[];
};

export type WorkflowBindingDraft = {
  id: string;
  sourceValue: string;
  targetValue: string;
  guardValue: string;
};

export function emptyWorkflowDependencyDraft(): WorkflowDependencyDraft {
  return { predecessorStepId: "", guardValue: "always", selectedRouteOutcomeIds: [] };
}

export function emptyWorkflowBindingDraft(): WorkflowBindingDraft {
  return { id: "", sourceValue: "", targetValue: "", guardValue: "always" };
}

export function changeWorkflowBranchSource(
  form: WorkflowBranchDraft,
  sourceValue: string,
): WorkflowBranchDraft {
  return {
    ...form,
    sourceValue,
    equalityOutcomes: form.equalityOutcomes.map((outcome) => ({
      ...outcome,
      scalarKind: "string",
      value: "",
    })),
  };
}

export function changeWorkflowDependencyPredecessor(
  form: WorkflowDependencyDraft,
  predecessorStepId: string,
): WorkflowDependencyDraft {
  return {
    ...form,
    predecessorStepId,
    guardValue: "always",
    selectedRouteOutcomeIds: [],
  };
}

export function changeWorkflowJoinKind(
  form: WorkflowJoinDraft,
  kind: WorkflowJoinDraft["kind"],
): WorkflowJoinDraft {
  return { ...form, kind, selectorValue: "", routes: {} };
}

export function changeWorkflowBindingSource(
  form: WorkflowBindingDraft,
  sourceValue: string,
): WorkflowBindingDraft {
  return { ...form, sourceValue, targetValue: "", guardValue: "always" };
}

export type WorkflowAuthoringOption<T> = {
  value: string;
  label: string;
  description?: string;
  data: T;
};

export type WorkflowBranchJoinBatchResult =
  | {
      ok: true;
      mutations: readonly WorkflowDraftMutation[];
      stepId?: string;
      isNew?: boolean;
    }
  | { ok: false; issue: string };

const terminalPolicies: readonly WorkflowJoinTerminalPolicy[] = ["skip", "fail", "needs_attention"];

function encodeChoice(prefix: string, ...parts: readonly string[]) {
  return `${prefix}:${parts.map(encodeURIComponent).join(":")}`;
}

function isBranchScalar(value: unknown): value is WorkflowBranchScalar {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function isClosedScalarSchema(schema: Record<string, unknown>) {
  if (["string", "number", "integer", "boolean", "null"].includes(String(schema.type ?? ""))) {
    return true;
  }
  return Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.every(isBranchScalar);
}

function schemaEquals(left: unknown, right: unknown) {
  return canonicalWorkflowJson(left) === canonicalWorkflowJson(right);
}

function scalarKind(value: WorkflowBranchScalar): WorkflowScalarInputKind {
  if (value === null) return "null";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  return "string";
}

function scalarText(value: WorkflowBranchScalar) {
  if (value === null) return "";
  return String(value);
}

function parseScalar(kind: WorkflowScalarInputKind, raw: string): WorkflowBranchScalar {
  if (kind === "null") return null;
  if (kind === "boolean") {
    if (raw === "true") return true;
    if (raw === "false") return false;
    throw new Error("Choose true or false for each boolean equality outcome.");
  }
  if (kind === "number") {
    const value = Number(raw);
    if (!raw.trim() || !Number.isFinite(value)) {
      throw new Error("Enter a finite number for each numeric equality outcome.");
    }
    return value;
  }
  return raw;
}

function issueText(reason: unknown) {
  if (
    reason &&
    typeof reason === "object" &&
    "issues" in reason &&
    Array.isArray((reason as { issues?: unknown }).issues)
  ) {
    const first = (reason as { issues: Array<{ message?: unknown }> }).issues[0];
    if (typeof first?.message === "string") return first.message;
  }
  return reason instanceof Error ? reason.message : String(reason);
}

function requireV4(draft: WorkflowAuthoredDraft): WorkflowExecutableDocumentV4 {
  if (draft.executable.documentSchemaVersion === 5)
    return workflowV5GraphProjection(draft.executable);
  if (draft.executable.documentSchemaVersion !== 4) {
    throw new Error("Enable branch and join authoring for this draft before changing v4 steps.");
  }
  return draft.executable as WorkflowExecutableDocumentV4;
}

function validateBatch(
  draft: WorkflowAuthoredDraft,
  mutations: readonly WorkflowDraftMutation[],
): WorkflowBranchJoinBatchResult {
  try {
    for (const mutation of mutations) {
      const parsed = workflowDraftMutationSchema.safeParse(mutation);
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Invalid mutation.");
    }
    const applied = applyWorkflowDraftMutations(
      { executable: draft.executable, layout: draft.layout },
      mutations,
    );
    const issue = validateWorkflowDraft(applied).find(
      (candidate) =>
        candidate.severity === "error" &&
        candidate.code !== "workflow_schema_v4_runtime_unavailable" &&
        candidate.code !== "workflow_schema_v5_runtime_unavailable",
    );
    if (issue) throw new Error(issue.message);
    return { ok: true, mutations };
  } catch (reason) {
    return { ok: false, issue: issueText(reason) };
  }
}

export function workflowBranchJoinAuthoringScope(
  draft: Pick<WorkflowAuthoredDraft, "workflowId" | "revision" | "layoutRevision" | "executable">,
  selectedStep: WorkflowExecutableStepV4 | undefined,
) {
  return canonicalWorkflowJson([
    draft.workflowId,
    draft.revision,
    draft.layoutRevision,
    draft.executable.documentSchemaVersion,
    selectedStep?.id ?? null,
    selectedStep?.kind ?? null,
    selectedStep ?? null,
  ]);
}

export function gateWorkflowBranchJoinSubmission(
  currentScope: string,
  formScope: string,
  result: WorkflowBranchJoinBatchResult,
): WorkflowBranchJoinBatchResult {
  return currentScope === formScope
    ? result
    : {
        ok: false,
        issue:
          "The workflow or selected step changed. Review the current controls before applying.",
      };
}

export function workflowV4UpgradeIssue(draft: WorkflowAuthoredDraft) {
  if (draft.executable.documentSchemaVersion === 4) return "";
  if (draft.executable.documentSchemaVersion !== 3) {
    return "Workflow controls must first be enabled as schema v3 before branch and join authoring can be enabled.";
  }
  const legacy = draft.executable.steps.find((step) => step.condition !== undefined);
  return legacy
    ? `Step ${legacy.title || legacy.id} still uses a legacy condition. Convert it to an explicit branch before upgrading.`
    : "";
}

export function workflowV4UpgradeBatch(
  draft: WorkflowAuthoredDraft,
): WorkflowBranchJoinBatchResult {
  const issue = workflowV4UpgradeIssue(draft);
  if (issue) return { ok: false, issue };
  if (draft.executable.documentSchemaVersion === 4) {
    return { ok: false, issue: "This workflow already uses schema v4." };
  }
  return { ok: true, mutations: [workflowBranchJoinUpgradeMutation] };
}

export function workflowBranchSourceOptions(
  document: WorkflowExecutableDocumentV4,
  editingStepId?: string,
): readonly WorkflowAuthoringOption<{
  source: WorkflowBranchSource;
  schema: Record<string, unknown>;
}>[] {
  const workflowInputs = document.inputs
    .filter((port) => isClosedScalarSchema(port.schema))
    .map((port) => ({
      value: encodeChoice("workflow_input", port.id),
      label: port.title || port.id,
      description: `Workflow input · ${port.id}`,
      data: { source: { kind: "workflow_input" as const, inputId: port.id }, schema: port.schema },
    }));
  const stepOutputs = document.steps.flatMap((step) =>
    step.id === editingStepId
      ? []
      : step.outputPorts
          .filter((port) => isClosedScalarSchema(port.schema))
          .map((port) => ({
            value: encodeChoice("step_output", step.id, port.id),
            label: `${step.title} · ${port.title || port.id}`,
            description: `Step output · ${step.id}.${port.id}`,
            data: {
              source: { kind: "step_output" as const, stepId: step.id, outputId: port.id },
              schema: port.schema,
            },
          })),
  );
  return [...workflowInputs, ...stepOutputs];
}

export function workflowBranchDraftFromStep(
  document: WorkflowExecutableDocumentV4,
  step: WorkflowBranchStepV4 | undefined,
): WorkflowBranchDraft {
  const sourceValue = step
    ? (workflowBranchSourceOptions(document, step.id).find(
        (option) =>
          canonicalWorkflowJson(option.data.source) === canonicalWorkflowJson(step.source),
      )?.value ?? "")
    : "";
  const equalityOutcomes = (step?.outcomes ?? [])
    .filter(
      (
        outcome,
      ): outcome is WorkflowBranchOutcome & {
        match: { kind: "equals"; value: WorkflowBranchScalar };
      } => outcome.match.kind === "equals",
    )
    .map((outcome) => ({
      id: outcome.id,
      label: outcome.label,
      scalarKind: scalarKind(outcome.match.value),
      value: scalarText(outcome.match.value),
    }));
  const fallback = step?.outcomes.find((outcome) => outcome.match.kind === "default");
  return {
    id: step?.id ?? "",
    title: step?.title ?? "",
    sourceValue,
    equalityOutcomes:
      equalityOutcomes.length > 0
        ? equalityOutcomes
        : [{ id: "matched", label: "Matched", scalarKind: "string", value: "" }],
    fallback: fallback ? "default" : "none",
    defaultOutcomeId: fallback?.id ?? "otherwise",
    defaultOutcomeLabel: fallback?.label ?? "Otherwise",
  };
}

export function buildWorkflowBranchBatch(input: {
  draft: WorkflowAuthoredDraft;
  form: WorkflowBranchDraft;
  existing?: WorkflowBranchStepV4;
}): WorkflowBranchJoinBatchResult {
  try {
    const document = requireV4(input.draft);
    const id = input.existing?.id ?? input.form.id.trim();
    if (!id) throw new Error("Enter a stable branch step id.");
    const title = input.form.title.trim();
    if (!title) throw new Error("Enter a branch title.");
    const sourceOption = workflowBranchSourceOptions(document, input.existing?.id).find(
      (option) => option.value === input.form.sourceValue,
    );
    if (!sourceOption) throw new Error("Choose a finite scalar workflow input or step output.");
    if (input.form.equalityOutcomes.length === 0) {
      throw new Error("Add at least one equality outcome.");
    }
    const outcomes: WorkflowBranchOutcome[] = input.form.equalityOutcomes.map((draft, index) => {
      const outcomeId = draft.id.trim();
      const label = draft.label.trim();
      if (!outcomeId) throw new Error(`Enter an id for equality outcome ${index + 1}.`);
      if (!label) throw new Error(`Enter a label for equality outcome ${index + 1}.`);
      return {
        id: outcomeId,
        label,
        match: { kind: "equals", value: parseScalar(draft.scalarKind, draft.value) },
      };
    });
    if (input.form.fallback === "default") {
      const outcomeId = input.form.defaultOutcomeId.trim();
      const label = input.form.defaultOutcomeLabel.trim();
      if (!outcomeId || !label) throw new Error("Enter an id and label for the default outcome.");
      outcomes.push({ id: outcomeId, label, match: { kind: "default" } });
    }
    if (new Set(outcomes.map((outcome) => outcome.id)).size !== outcomes.length) {
      throw new Error("Every branch outcome needs a unique id.");
    }
    const equalityKeys = outcomes
      .filter((outcome) => outcome.match.kind === "equals")
      .map((outcome) =>
        canonicalWorkflowJson(outcome.match.kind === "equals" ? outcome.match.value : null),
      );
    if (new Set(equalityKeys).size !== equalityKeys.length) {
      throw new Error("Every equality outcome needs a distinct typed value.");
    }
    const sourceDependency =
      sourceOption.data.source.kind === "step_output"
        ? {
            stepId: sourceOption.data.source.stepId,
            availability: { kind: "always" as const },
          }
        : undefined;
    const step: WorkflowBranchStepV4 = {
      id,
      kind: "branch",
      title,
      dependsOn: input.existing?.dependsOn ?? (sourceDependency ? [sourceDependency] : []),
      dependencyJoin: input.existing?.dependencyJoin ?? { kind: "all" },
      inputPorts: [],
      outputPorts: [],
      source: sourceOption.data.source,
      outcomes,
    };
    const mutation: WorkflowDraftMutation = input.existing
      ? { type: "replace_step_v4", stepId: input.existing.id, step }
      : { type: "add_step_v4", step };
    const result = validateBatch(input.draft, [mutation]);
    return result.ok ? { ...result, stepId: id, isNew: !input.existing } : result;
  } catch (reason) {
    return { ok: false, issue: issueText(reason) };
  }
}

export function buildRemoveWorkflowBranchBatch(input: {
  draft: WorkflowAuthoredDraft;
  branchStepId: string;
}): WorkflowBranchJoinBatchResult {
  const document = requireV4(input.draft);
  const branch = document.steps.find(
    (step): step is WorkflowBranchStepV4 =>
      step.id === input.branchStepId && step.kind === "branch",
  );
  if (!branch) return { ok: false, issue: "Select an existing branch step to remove." };
  return validateBatch(input.draft, [{ type: "remove_step", stepId: branch.id }]);
}

export function workflowGuardOptions(
  document: WorkflowExecutableDocumentV4,
): readonly WorkflowAuthoringOption<WorkflowAvailabilityGuard>[] {
  const options: WorkflowAuthoringOption<WorkflowAvailabilityGuard>[] = [
    { value: "always", label: "Always available", data: { kind: "always" } },
  ];
  for (const step of document.steps) {
    if (step.kind === "branch") {
      for (const outcome of step.outcomes) {
        options.push({
          value: encodeChoice("branch", step.id, outcome.id),
          label: `${step.title} selects ${outcome.label}`,
          description: `${step.id}.${outcome.id}`,
          data: { kind: "branch_outcome_selected", stepId: step.id, outcomeId: outcome.id },
        });
      }
    }
    if (step.dependencyJoin.kind === "any" || step.dependencyJoin.kind === "selected") {
      for (const dependency of step.dependsOn) {
        options.push({
          value: encodeChoice("join", step.id, dependency.stepId),
          label: `${step.title} selects ${dependency.stepId}`,
          description: `${step.id} winner membership`,
          data: {
            kind: "join_predecessor_selected",
            stepId: step.id,
            predecessorStepId: dependency.stepId,
          },
        });
      }
    }
  }
  return options;
}

export function workflowPredecessorOptions(
  document: WorkflowExecutableDocumentV4,
  targetStep: WorkflowExecutableStepV4,
) {
  const existing = new Set(targetStep.dependsOn.map((dependency) => dependency.stepId));
  return document.steps
    .filter((step) => step.id !== targetStep.id && !existing.has(step.id))
    .map((step) => ({ value: step.id, label: step.title, description: step.id, data: step }));
}

function selectorOutcomes(document: WorkflowExecutableDocumentV4, selector: WorkflowJoinSelector) {
  const step = document.steps.find((candidate) => candidate.id === selector.stepId);
  if (selector.kind === "branch_outcome" && step?.kind === "branch") return step.outcomes;
  if (selector.kind === "decision_outcome" && step?.kind === "decision") return step.outcomes;
  return [];
}

export function workflowJoinSelectorOptions(document: WorkflowExecutableDocumentV4) {
  const options: WorkflowAuthoringOption<WorkflowJoinSelector>[] = [];
  for (const step of document.steps) {
    if (step.kind === "branch") {
      options.push({
        value: encodeChoice("branch_selector", step.id),
        label: `${step.title} branch outcomes`,
        description: step.id,
        data: { kind: "branch_outcome", stepId: step.id },
      });
    }
    if (step.kind === "decision") {
      options.push({
        value: encodeChoice("decision_selector", step.id),
        label: `${step.title} decision outcomes`,
        description: step.id,
        data: { kind: "decision_outcome", stepId: step.id },
      });
    }
  }
  return options;
}

export function workflowJoinDraftFromStep(
  document: WorkflowExecutableDocumentV4,
  step: WorkflowExecutableStepV4 | undefined,
): WorkflowJoinDraft {
  const join = step?.dependencyJoin;
  if (join?.kind === "selected") {
    const selectorValue =
      workflowJoinSelectorOptions(document).find(
        (option) => canonicalWorkflowJson(option.data) === canonicalWorkflowJson(join.selector),
      )?.value ?? "";
    return {
      kind: "selected",
      terminalPolicy: join.onSelectedNonSuccess,
      selectorValue,
      routes: Object.fromEntries(
        join.routes.map((route) => [route.outcomeId, [...route.predecessorStepIds]]),
      ),
    };
  }
  return {
    kind: join?.kind ?? "all",
    terminalPolicy: join?.kind === "any" ? join.onExhausted : "fail",
    selectorValue: "",
    routes: {},
  };
}

export function workflowSelectedRouteOutcomes(
  document: WorkflowExecutableDocumentV4,
  selectorValue: string,
) {
  const selector = workflowJoinSelectorOptions(document).find(
    (option) => option.value === selectorValue,
  )?.data;
  return selector ? selectorOutcomes(document, selector) : [];
}

function sameGuard(left: WorkflowAvailabilityGuard, right: WorkflowAvailabilityGuard) {
  return canonicalWorkflowJson(left) === canonicalWorkflowJson(right);
}

function isStepOutputBinding(
  binding: WorkflowDataBindingV4,
): binding is WorkflowStepOutputDataBindingV4 {
  return binding.source.kind === "step_output";
}

function bindingRewritesForJoin(
  document: WorkflowExecutableDocumentV4,
  target: WorkflowExecutableStepV4,
  join: WorkflowDependencyJoinV4,
) {
  const predecessorIds = new Set(target.dependsOn.map((dependency) => dependency.stepId));
  const mutations: WorkflowDraftMutation[] = [];
  for (const binding of document.dataBindings) {
    if (
      !isStepOutputBinding(binding) ||
      binding.target.kind !== "step_input" ||
      binding.target.stepId !== target.id ||
      !predecessorIds.has(binding.source.stepId)
    ) {
      continue;
    }
    const desired: WorkflowAvailabilityGuard =
      join.kind === "all"
        ? binding.availability.kind === "join_predecessor_selected" &&
          binding.availability.stepId === target.id
          ? { kind: "always" }
          : binding.availability
        : {
            kind: "join_predecessor_selected",
            stepId: target.id,
            predecessorStepId: binding.source.stepId,
          };
    if (sameGuard(binding.availability, desired)) continue;
    mutations.push(
      { type: "disconnect_binding", bindingId: binding.id },
      { type: "connect_binding_v4", binding: { ...binding, availability: desired } },
    );
  }
  return mutations;
}

export function buildWorkflowJoinBatch(input: {
  draft: WorkflowAuthoredDraft;
  targetStepId: string;
  form: WorkflowJoinDraft;
}): WorkflowBranchJoinBatchResult {
  try {
    const document = requireV4(input.draft);
    const target = document.steps.find((step) => step.id === input.targetStepId);
    if (!target) throw new Error("Select a step whose predecessor join should change.");
    let join: WorkflowDependencyJoinV4;
    if (input.form.kind === "all") {
      join = { kind: "all" };
    } else if (input.form.kind === "any") {
      if (target.dependsOn.length === 0) throw new Error("ANY needs at least one predecessor.");
      join = { kind: "any", onExhausted: input.form.terminalPolicy };
    } else {
      const selector = workflowJoinSelectorOptions(document).find(
        (option) => option.value === input.form.selectorValue,
      )?.data;
      if (!selector)
        throw new Error("Choose the branch or decision whose outcome selects a route.");
      const outcomes = selectorOutcomes(document, selector);
      const dependencyIds = new Set(target.dependsOn.map((dependency) => dependency.stepId));
      const routes = outcomes.map((outcome) => {
        const predecessorStepIds = [...(input.form.routes[outcome.id] ?? [])];
        if (predecessorStepIds.length === 0) {
          throw new Error(`Choose at least one predecessor for ${outcome.label}.`);
        }
        if (predecessorStepIds.some((stepId) => !dependencyIds.has(stepId))) {
          throw new Error(`Route ${outcome.label} contains a step that is not a predecessor.`);
        }
        return { outcomeId: outcome.id, predecessorStepIds };
      });
      const routed = new Set(routes.flatMap((route) => route.predecessorStepIds));
      const unrouted = [...dependencyIds].filter((stepId) => !routed.has(stepId));
      if (unrouted.length > 0) {
        throw new Error(`Assign every predecessor to a route: ${unrouted.join(", ")}.`);
      }
      join = {
        kind: "selected",
        selector,
        routes,
        onSelectedNonSuccess: input.form.terminalPolicy,
      };
    }
    const mutations: WorkflowDraftMutation[] = [
      { type: "set_dependency_join_v4", stepId: target.id, join },
      ...bindingRewritesForJoin(document, target, join),
    ];
    return validateBatch(input.draft, mutations);
  } catch (reason) {
    return { ok: false, issue: issueText(reason) };
  }
}

export function buildConnectWorkflowDependencyBatch(input: {
  draft: WorkflowAuthoredDraft;
  targetStepId: string;
  form: WorkflowDependencyDraft;
}): WorkflowBranchJoinBatchResult {
  try {
    const document = requireV4(input.draft);
    const target = document.steps.find((step) => step.id === input.targetStepId);
    if (!target) throw new Error("Select a target step before adding a predecessor.");
    if (
      !workflowPredecessorOptions(document, target).some(
        (option) => option.value === input.form.predecessorStepId,
      )
    ) {
      throw new Error("Choose a step that is not already a predecessor.");
    }
    const guard = workflowGuardOptions(document).find(
      (option) => option.value === input.form.guardValue,
    )?.data;
    if (!guard) throw new Error("Choose when this predecessor is available.");
    const mutations: WorkflowDraftMutation[] = [
      {
        type: "connect_dependency_v4",
        stepId: target.id,
        dependency: { stepId: input.form.predecessorStepId, availability: guard },
      },
    ];
    if (target.dependencyJoin.kind === "selected") {
      if (input.form.selectedRouteOutcomeIds.length === 0) {
        throw new Error("Assign the new predecessor to at least one SELECTED route.");
      }
      const knownOutcomes = new Set(target.dependencyJoin.routes.map((route) => route.outcomeId));
      if (input.form.selectedRouteOutcomeIds.some((outcomeId) => !knownOutcomes.has(outcomeId))) {
        throw new Error("The selected route membership is stale. Reselect the target step.");
      }
      mutations.push({
        type: "set_dependency_join_v4",
        stepId: target.id,
        join: {
          ...target.dependencyJoin,
          routes: target.dependencyJoin.routes.map((route) => ({
            ...route,
            predecessorStepIds: input.form.selectedRouteOutcomeIds.includes(route.outcomeId)
              ? [...route.predecessorStepIds, input.form.predecessorStepId]
              : route.predecessorStepIds,
          })),
        },
      });
    }
    return validateBatch(input.draft, mutations);
  } catch (reason) {
    return { ok: false, issue: issueText(reason) };
  }
}

export function buildDisconnectWorkflowDependencyBatch(input: {
  draft: WorkflowAuthoredDraft;
  targetStepId: string;
  predecessorStepId: string;
}): WorkflowBranchJoinBatchResult {
  try {
    const document = requireV4(input.draft);
    const target = document.steps.find((step) => step.id === input.targetStepId);
    if (!target?.dependsOn.some((dependency) => dependency.stepId === input.predecessorStepId)) {
      throw new Error("The selected predecessor is no longer connected.");
    }
    if (target.dependencyJoin.kind === "any" && target.dependsOn.length === 1) {
      throw new Error("Change this ANY join to ALL before removing its last predecessor.");
    }
    const mutations: WorkflowDraftMutation[] = [
      {
        type: "disconnect_dependency",
        stepId: target.id,
        dependsOnStepId: input.predecessorStepId,
      },
    ];
    if (target.dependencyJoin.kind === "selected") {
      const routes = target.dependencyJoin.routes.map((route) => ({
        ...route,
        predecessorStepIds: route.predecessorStepIds.filter(
          (stepId) => stepId !== input.predecessorStepId,
        ),
      }));
      const empty = routes.find((route) => route.predecessorStepIds.length === 0);
      if (empty) {
        throw new Error(
          `Route ${empty.outcomeId} would have no predecessor. Reassign it before disconnecting ${input.predecessorStepId}.`,
        );
      }
      mutations.push({
        type: "set_dependency_join_v4",
        stepId: target.id,
        join: { ...target.dependencyJoin, routes },
      });
    }
    for (const binding of document.dataBindings) {
      if (
        (isStepOutputBinding(binding) &&
          binding.source.stepId === input.predecessorStepId &&
          binding.target.kind === "step_input" &&
          binding.target.stepId === target.id) ||
        (isStepOutputBinding(binding) &&
          binding.availability.kind === "join_predecessor_selected" &&
          binding.availability.stepId === target.id &&
          binding.availability.predecessorStepId === input.predecessorStepId)
      ) {
        mutations.push({ type: "disconnect_binding", bindingId: binding.id });
      }
    }
    return validateBatch(input.draft, mutations);
  } catch (reason) {
    return { ok: false, issue: issueText(reason) };
  }
}

export function workflowBindingSourceOptions(document: WorkflowExecutableDocumentV4) {
  return [
    ...document.inputs.map((port) => ({
      value: encodeChoice("workflow_input", port.id),
      label: port.title || port.id,
      description: `Workflow input · ${port.id}`,
      data: { source: { kind: "workflow_input" as const, inputId: port.id }, schema: port.schema },
    })),
    ...document.steps.flatMap((step) =>
      step.outputPorts.map((port) => ({
        value: encodeChoice("step_output", step.id, port.id),
        label: `${step.title} · ${port.title || port.id}`,
        description: `Step output · ${step.id}.${port.id}`,
        data: {
          source: { kind: "step_output" as const, stepId: step.id, outputId: port.id },
          schema: port.schema,
        },
      })),
    ),
  ];
}

export function workflowBindingTargetOptions(
  document: WorkflowExecutableDocumentV4,
  sourceValue: string,
) {
  const source = workflowBindingSourceOptions(document).find(
    (option) => option.value === sourceValue,
  );
  if (!source) return [];
  return [
    ...document.steps.flatMap((step) =>
      step.inputPorts
        .filter((port) => schemaEquals(source.data.schema, port.schema))
        .map((port) => ({
          value: encodeChoice("step_input", step.id, port.id),
          label: `${step.title} · ${port.title || port.id}`,
          description: `Step input · ${step.id}.${port.id}`,
          data: { kind: "step_input" as const, stepId: step.id, inputId: port.id },
        })),
    ),
    ...document.outputs
      .filter((port) => schemaEquals(source.data.schema, port.schema))
      .map((port) => ({
        value: encodeChoice("workflow_output", port.id),
        label: port.title || port.id,
        description: `Workflow output · ${port.id}`,
        data: { kind: "workflow_output" as const, outputId: port.id },
      })),
  ];
}

export function buildConnectWorkflowBindingBatch(input: {
  draft: WorkflowAuthoredDraft;
  form: WorkflowBindingDraft;
}): WorkflowBranchJoinBatchResult {
  try {
    const document = requireV4(input.draft);
    const id = input.form.id.trim();
    if (!id) throw new Error("Enter a stable binding id.");
    if (document.dataBindings.some((binding) => binding.id === id)) {
      throw new Error(`Binding ${id} already exists.`);
    }
    const source = workflowBindingSourceOptions(document).find(
      (option) => option.value === input.form.sourceValue,
    )?.data.source;
    if (!source) throw new Error("Choose a binding source.");
    const target = workflowBindingTargetOptions(document, input.form.sourceValue).find(
      (option) => option.value === input.form.targetValue,
    )?.data;
    if (!target) throw new Error("Choose a schema-compatible binding target.");
    let binding: WorkflowDataBindingV4;
    if (source.kind === "workflow_input") {
      binding = { id, source, target };
    } else {
      const availability = workflowGuardOptions(document).find(
        (option) => option.value === input.form.guardValue,
      )?.data;
      if (!availability) throw new Error("Choose when the step output is available.");
      if (target.kind === "step_input") {
        const targetStep = document.steps.find((step) => step.id === target.stepId);
        const isPredecessor = targetStep?.dependsOn.some(
          (dependency) => dependency.stepId === source.stepId,
        );
        if (
          isPredecessor &&
          (targetStep?.dependencyJoin.kind === "any" ||
            targetStep?.dependencyJoin.kind === "selected") &&
          (availability.kind !== "join_predecessor_selected" ||
            availability.stepId !== targetStep.id ||
            availability.predecessorStepId !== source.stepId)
        ) {
          throw new Error(
            `Choose the ${targetStep.title} winner-membership guard for data from ${source.stepId}.`,
          );
        }
      }
      binding = { id, source, availability, target };
    }
    return validateBatch(input.draft, [{ type: "connect_binding_v4", binding }]);
  } catch (reason) {
    return { ok: false, issue: issueText(reason) };
  }
}

export function buildDisconnectWorkflowBindingBatch(input: {
  draft: WorkflowAuthoredDraft;
  bindingId: string;
}): WorkflowBranchJoinBatchResult {
  try {
    const document = requireV4(input.draft);
    const binding = document.dataBindings.find((candidate) => candidate.id === input.bindingId);
    if (!binding) throw new Error("The selected binding is no longer connected.");
    return validateBatch(input.draft, [{ type: "disconnect_binding", bindingId: binding.id }]);
  } catch (reason) {
    return { ok: false, issue: issueText(reason) };
  }
}

export function isWorkflowBranchStep(
  step: WorkflowExecutableStepV4 | undefined,
): step is WorkflowBranchStepV4 {
  return step?.kind === "branch";
}

export function isWorkflowTerminalPolicy(value: string): value is WorkflowJoinTerminalPolicy {
  return terminalPolicies.includes(value as WorkflowJoinTerminalPolicy);
}
