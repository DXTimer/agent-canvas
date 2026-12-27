import {
  type WorkflowActor,
  type WorkflowAuthoringStep,
  type WorkflowBindingTarget,
  type WorkflowExecutableDocument,
  type WorkflowPortDefinition,
} from "./workflow-authoring";
import { canonicalWorkflowJson } from "./workflow-domain";
import {
  validateWorkflowJsonSchemaDefinition,
  validateWorkflowJsonValue,
} from "./workflow-json-schema";

export const WORKFLOW_BRANCH_JOIN_DOCUMENT_SCHEMA_VERSION = 4 as const;
export const WORKFLOW_BRANCH_JOIN_PUBLIC_ACTIVATION_SUPPORTED = false as const;
export const DEFAULT_WORKFLOW_BRANCH_JOIN_PATH_LIMIT = 4_096;

export type WorkflowBranchScalar = string | number | boolean | null;

export type WorkflowBranchSource =
  | { kind: "workflow_input"; inputId: string }
  | { kind: "step_output"; stepId: string; outputId: string };

export type WorkflowBranchOutcome = {
  id: string;
  label: string;
  match: { kind: "equals"; value: WorkflowBranchScalar } | { kind: "default" };
};

export type WorkflowAvailabilityGuard =
  | { kind: "always" }
  | { kind: "branch_outcome_selected"; stepId: string; outcomeId: string }
  | { kind: "join_predecessor_selected"; stepId: string; predecessorStepId: string };

export type WorkflowDependencyEdgeV4 = {
  stepId: string;
  availability: WorkflowAvailabilityGuard;
};

export type WorkflowJoinTerminalPolicy = "skip" | "fail" | "needs_attention";

export type WorkflowJoinSelector = {
  kind: "branch_outcome" | "decision_outcome";
  stepId: string;
};

export type WorkflowSelectedJoinRoute = {
  outcomeId: string;
  predecessorStepIds: readonly string[];
};

export type WorkflowDependencyJoinV4 =
  | { kind: "all" }
  | { kind: "any"; onExhausted: WorkflowJoinTerminalPolicy }
  | {
      kind: "selected";
      selector: WorkflowJoinSelector;
      routes: readonly WorkflowSelectedJoinRoute[];
      onSelectedNonSuccess: WorkflowJoinTerminalPolicy;
    };

type WorkflowStepV4<T extends WorkflowAuthoringStep> = T extends WorkflowAuthoringStep
  ? Omit<T, "condition" | "dependencyJoin" | "dependsOn"> & {
      condition?: never;
      dependsOn: readonly WorkflowDependencyEdgeV4[];
      dependencyJoin: WorkflowDependencyJoinV4;
    }
  : never;

export type WorkflowBranchStepV4 = {
  id: string;
  kind: "branch";
  title: string;
  dependsOn: readonly WorkflowDependencyEdgeV4[];
  dependencyJoin: WorkflowDependencyJoinV4;
  inputPorts: readonly [];
  outputPorts: readonly [];
  source: WorkflowBranchSource;
  outcomes: readonly WorkflowBranchOutcome[];
};

export type WorkflowExecutableStepV4 = WorkflowStepV4<WorkflowAuthoringStep> | WorkflowBranchStepV4;

export type WorkflowInputDataBindingV4 = {
  id: string;
  source: { kind: "workflow_input"; inputId: string };
  target: WorkflowBindingTarget;
};

export type WorkflowStepOutputDataBindingV4 = {
  id: string;
  source: { kind: "step_output"; stepId: string; outputId: string };
  availability: WorkflowAvailabilityGuard;
  target: WorkflowBindingTarget;
};

export type WorkflowDataBindingV4 = WorkflowInputDataBindingV4 | WorkflowStepOutputDataBindingV4;

export type WorkflowExecutableDocumentV4 = Omit<
  WorkflowExecutableDocument,
  "dataBindings" | "documentSchemaVersion" | "steps"
> & {
  documentSchemaVersion: typeof WORKFLOW_BRANCH_JOIN_DOCUMENT_SCHEMA_VERSION;
  steps: readonly WorkflowExecutableStepV4[];
  dataBindings: readonly WorkflowDataBindingV4[];
};

export type WorkflowBranchJoinContractIssue = {
  code: string;
  message: string;
  path: string;
};

export type WorkflowV3ToV4UpgradeAudit = {
  kind: "workflow_document_schema_upgrade";
  fromVersion: 3;
  toVersion: 4;
  sourceDigest: string;
  targetDigest: string;
  upgradedBy: WorkflowActor;
  upgradedAt: string;
};

export type WorkflowV3ToV4Upgrade = {
  document: WorkflowExecutableDocumentV4;
  audit: WorkflowV3ToV4UpgradeAudit;
};

export class WorkflowBranchJoinContractError extends Error {
  constructor(
    message: string,
    readonly issues: readonly WorkflowBranchJoinContractIssue[] = [],
  ) {
    super(message);
    this.name = "WorkflowBranchJoinContractError";
  }
}

export function workflowBranchJoinCanonicalDigest(value: unknown): string {
  const text = canonicalWorkflowJson(value);
  const mask = 0xffffffffffffffffn;
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash ^ BigInt(text.charCodeAt(index))) * 0x100000001b3n) & mask;
  }
  return `fnv1a64:${hash.toString(16).padStart(16, "0")}`;
}

export function upgradeWorkflowDocumentV3ToV4(input: {
  executable: WorkflowExecutableDocument;
  upgradedBy: WorkflowActor;
  upgradedAt: string;
}): WorkflowV3ToV4Upgrade {
  if (input.executable.documentSchemaVersion !== 3) {
    throw new WorkflowBranchJoinContractError(
      `Only schema-v3 workflows can explicitly upgrade to schema v4; received v${input.executable.documentSchemaVersion}.`,
    );
  }
  const legacyCondition = input.executable.steps.find((step) => step.condition !== undefined);
  if (legacyCondition) {
    throw new WorkflowBranchJoinContractError(
      `Step ${legacyCondition.id} uses a legacy condition and must be converted to an explicit branch before v4 upgrade.`,
    );
  }

  const sourceDigest = workflowBranchJoinCanonicalDigest(input.executable);
  const document: WorkflowExecutableDocumentV4 = {
    ...structuredClone(input.executable),
    documentSchemaVersion: WORKFLOW_BRANCH_JOIN_DOCUMENT_SCHEMA_VERSION,
    steps: input.executable.steps.map(({ condition: _condition, ...step }) => ({
      ...structuredClone(step),
      dependsOn: step.dependsOn.map((stepId) => ({
        stepId,
        availability: { kind: "always" as const },
      })),
      dependencyJoin: { kind: "all" as const },
    })) as WorkflowExecutableStepV4[],
    dataBindings: input.executable.dataBindings.map((binding): WorkflowDataBindingV4 => {
      if (binding.source.kind === "workflow_input") {
        return {
          id: binding.id,
          source: structuredClone(binding.source),
          target: structuredClone(binding.target),
        };
      }
      return {
        id: binding.id,
        source: structuredClone(binding.source),
        availability: { kind: "always" },
        target: structuredClone(binding.target),
      };
    }),
  };
  const issues = validateWorkflowBranchJoinContract(document);
  if (issues.length > 0) {
    throw new WorkflowBranchJoinContractError(
      "The schema-v3 workflow cannot upgrade to v4.",
      issues,
    );
  }
  return {
    document,
    audit: {
      kind: "workflow_document_schema_upgrade",
      fromVersion: 3,
      toVersion: 4,
      sourceDigest,
      targetDigest: workflowBranchJoinCanonicalDigest(document),
      upgradedBy: structuredClone(input.upgradedBy),
      upgradedAt: input.upgradedAt,
    },
  };
}

export function workflowV4PublicActivationDecision(
  executable: Pick<WorkflowExecutableDocumentV4, "documentSchemaVersion">,
  runtimeSupported = WORKFLOW_BRANCH_JOIN_PUBLIC_ACTIVATION_SUPPORTED as boolean,
):
  | { allowed: true }
  | { allowed: false; code: "workflow_schema_v4_runtime_unavailable"; message: string } {
  if (runtimeSupported) return { allowed: true };
  return {
    allowed: false,
    code: "workflow_schema_v4_runtime_unavailable",
    message: `Workflow schema v${executable.documentSchemaVersion} cannot be publicly activated because this daemon has not enabled the complete branch/join and control runtime.`,
  };
}

type StepMap = ReadonlyMap<string, WorkflowExecutableStepV4>;

type PathSelection = {
  branchOutcomes: ReadonlyMap<string, string>;
  decisionOutcomes: ReadonlyMap<string, string>;
  anyWinners: ReadonlyMap<string, string>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalKey(value: unknown): string {
  return canonicalWorkflowJson(value);
}

function stepInputPort(step: WorkflowExecutableStepV4 | undefined, inputId: string) {
  return step?.inputPorts.find((port) => port.id === inputId);
}

function stepOutputPort(step: WorkflowExecutableStepV4 | undefined, outputId: string) {
  return step?.outputPorts.find((port) => port.id === outputId);
}

function branchSourcePort(
  document: WorkflowExecutableDocumentV4,
  steps: StepMap,
  source: WorkflowBranchSource,
) {
  return source.kind === "workflow_input"
    ? document.inputs.find((port) => port.id === source.inputId)
    : stepOutputPort(steps.get(source.stepId), source.outputId);
}

function sourcePort(
  document: WorkflowExecutableDocumentV4,
  steps: StepMap,
  binding: WorkflowDataBindingV4,
) {
  return isStepOutputBinding(binding)
    ? stepOutputPort(steps.get(binding.source.stepId), binding.source.outputId)
    : document.inputs.find((port) => port.id === binding.source.inputId);
}

function isStepOutputBinding(
  binding: WorkflowDataBindingV4,
): binding is WorkflowStepOutputDataBindingV4 {
  return "availability" in binding;
}

function targetPort(
  document: WorkflowExecutableDocumentV4,
  steps: StepMap,
  target: WorkflowBindingTarget,
) {
  return target.kind === "workflow_output"
    ? document.outputs.find((port) => port.id === target.outputId)
    : stepInputPort(steps.get(target.stepId), target.inputId);
}

function targetKey(target: WorkflowBindingTarget): string {
  return target.kind === "workflow_output"
    ? `workflow_output:${target.outputId}`
    : `step_input:${target.stepId}:${target.inputId}`;
}

function selectorOutcomeIds(selector: WorkflowJoinSelector, steps: StepMap): readonly string[] {
  const step = steps.get(selector.stepId);
  if (!step) return [];
  if (selector.kind === "branch_outcome" && step.kind === "branch") {
    return step.outcomes.map((outcome) => outcome.id);
  }
  if (selector.kind === "decision_outcome" && step.kind === "decision") {
    return step.outcomes.map((outcome) => outcome.id);
  }
  return [];
}

function addEffectiveEdge(
  graph: Map<string, Set<string>>,
  from: string | undefined,
  to: string | undefined,
) {
  if (!from || !to || !graph.has(from) || !graph.has(to)) return;
  graph.get(from)?.add(to);
}

function guardReference(
  guard: WorkflowAvailabilityGuard,
  steps: StepMap,
): { valid: boolean; message?: string } {
  if (guard.kind === "always") return { valid: true };
  const step = steps.get(guard.stepId);
  if (!step) return { valid: false, message: `Guard references unknown step ${guard.stepId}.` };
  if (guard.kind === "branch_outcome_selected") {
    if (step.kind !== "branch") {
      return { valid: false, message: `Guard step ${guard.stepId} is not a branch.` };
    }
    if (!step.outcomes.some((outcome) => outcome.id === guard.outcomeId)) {
      return {
        valid: false,
        message: `Guard references unknown branch outcome ${guard.stepId}.${guard.outcomeId}.`,
      };
    }
    return { valid: true };
  }
  if (step.dependencyJoin.kind !== "any" && step.dependencyJoin.kind !== "selected") {
    return { valid: false, message: `Guard step ${guard.stepId} is not an ANY/SELECTED join.` };
  }
  if (!step.dependsOn.some((edge) => edge.stepId === guard.predecessorStepId)) {
    return {
      valid: false,
      message: `Guard predecessor ${guard.predecessorStepId} is not a dependency of ${guard.stepId}.`,
    };
  }
  return { valid: true };
}

function guardActive(
  guard: WorkflowAvailabilityGuard,
  selection: PathSelection,
  reachable: ReadonlySet<string>,
  steps: StepMap,
): boolean {
  if (guard.kind === "always") return true;
  if (!reachable.has(guard.stepId)) return false;
  if (guard.kind === "branch_outcome_selected") {
    return selection.branchOutcomes.get(guard.stepId) === guard.outcomeId;
  }
  const selected = selection.anyWinners.get(guard.stepId);
  if (selected !== undefined) return selected === guard.predecessorStepId;
  const join = steps.get(guard.stepId);
  return Boolean(
    join &&
    join.dependencyJoin.kind === "selected" &&
    selectedRoutePredecessors(join, selection)?.includes(guard.predecessorStepId),
  );
}

function selectedRoutePredecessors(
  step: WorkflowExecutableStepV4,
  selection: PathSelection,
): readonly string[] | undefined {
  if (step.dependencyJoin.kind !== "selected") return undefined;
  const selector = step.dependencyJoin.selector;
  const outcome =
    selector.kind === "branch_outcome"
      ? selection.branchOutcomes.get(selector.stepId)
      : selection.decisionOutcomes.get(selector.stepId);
  return step.dependencyJoin.routes.find((route) => route.outcomeId === outcome)
    ?.predecessorStepIds;
}

function reachableSteps(
  order: readonly string[],
  steps: StepMap,
  selection: PathSelection,
): Set<string> | undefined {
  const reachable = new Set<string>();
  for (const stepId of order) {
    const step = steps.get(stepId);
    if (!step) continue;
    if (
      step.kind === "branch" &&
      step.source.kind === "step_output" &&
      !reachable.has(step.source.stepId)
    ) {
      continue;
    }
    const activeDependencies = step.dependsOn.filter((edge) =>
      guardActive(edge.availability, selection, reachable, steps),
    );
    if (step.dependsOn.length === 0) {
      reachable.add(stepId);
      continue;
    }
    if (step.dependencyJoin.kind === "all") {
      if (
        activeDependencies.length > 0 &&
        activeDependencies.every((edge) => reachable.has(edge.stepId))
      ) {
        reachable.add(stepId);
      }
      continue;
    }
    if (step.dependencyJoin.kind === "any") {
      const winner = selection.anyWinners.get(stepId);
      if (!winner) return undefined;
      const winnerEdge = activeDependencies.find((edge) => edge.stepId === winner);
      if (!winnerEdge || !reachable.has(winner)) return undefined;
      reachable.add(stepId);
      continue;
    }
    if (!reachable.has(step.dependencyJoin.selector.stepId)) continue;
    const selected = selectedRoutePredecessors(step, selection);
    if (!selected || selected.length === 0) return undefined;
    if (
      selected.every(
        (predecessor) =>
          reachable.has(predecessor) &&
          activeDependencies.some((edge) => edge.stepId === predecessor),
      )
    ) {
      reachable.add(stepId);
    }
  }
  return reachable;
}

function topologicalOrder(
  graph: ReadonlyMap<string, ReadonlySet<string>>,
): readonly string[] | undefined {
  const indegree = new Map<string, number>([...graph.keys()].map((key) => [key, 0]));
  for (const targets of graph.values()) {
    for (const target of targets) indegree.set(target, (indegree.get(target) ?? 0) + 1);
  }
  const ready = [...indegree.entries()]
    .filter(([, count]) => count === 0)
    .map(([key]) => key)
    .sort();
  const result: string[] = [];
  while (ready.length > 0) {
    const current = ready.shift();
    if (!current) break;
    result.push(current);
    for (const target of graph.get(current) ?? []) {
      const next = (indegree.get(target) ?? 0) - 1;
      indegree.set(target, next);
      if (next === 0) {
        ready.push(target);
        ready.sort();
      }
    }
  }
  return result.length === graph.size ? result : undefined;
}

type ChoiceDimension = { kind: "branch" | "decision" | "any"; stepId: string; values: string[] };

function enumerateSelections(
  dimensions: readonly ChoiceDimension[],
  limit: number,
): readonly PathSelection[] | undefined {
  let selections: PathSelection[] = [
    { branchOutcomes: new Map(), decisionOutcomes: new Map(), anyWinners: new Map() },
  ];
  for (const dimension of dimensions) {
    if (dimension.values.length === 0 || selections.length * dimension.values.length > limit) {
      return undefined;
    }
    const next: PathSelection[] = [];
    for (const selection of selections) {
      for (const value of dimension.values) {
        const branchOutcomes = new Map(selection.branchOutcomes);
        const decisionOutcomes = new Map(selection.decisionOutcomes);
        const anyWinners = new Map(selection.anyWinners);
        if (dimension.kind === "branch") branchOutcomes.set(dimension.stepId, value);
        if (dimension.kind === "decision") decisionOutcomes.set(dimension.stepId, value);
        if (dimension.kind === "any") anyWinners.set(dimension.stepId, value);
        next.push({ branchOutcomes, decisionOutcomes, anyWinners });
      }
    }
    selections = next;
  }
  return selections;
}

function selectionLabel(selection: PathSelection): string {
  const items = [
    ...[...selection.branchOutcomes].map(([stepId, outcome]) => `branch:${stepId}=${outcome}`),
    ...[...selection.decisionOutcomes].map(([stepId, outcome]) => `decision:${stepId}=${outcome}`),
    ...[...selection.anyWinners].map(([stepId, winner]) => `any:${stepId}=${winner}`),
  ].sort();
  return items.join(",") || "default";
}

export function validateWorkflowBranchJoinContract(
  document: WorkflowExecutableDocumentV4,
  options: { pathLimit?: number } = {},
): WorkflowBranchJoinContractIssue[] {
  const issues: WorkflowBranchJoinContractIssue[] = [];
  const seenIssues = new Set<string>();
  const add = (code: string, message: string, path: string) => {
    const key = `${code}:${path}:${message}`;
    if (seenIssues.has(key)) return;
    seenIssues.add(key);
    issues.push({ code, message, path });
  };
  if (document.documentSchemaVersion !== WORKFLOW_BRANCH_JOIN_DOCUMENT_SCHEMA_VERSION) {
    add(
      "branch_join_requires_schema_v4",
      "Branch/join contracts require documentSchemaVersion 4.",
      "documentSchemaVersion",
    );
  }

  const steps = new Map<string, WorkflowExecutableStepV4>();
  for (const [index, step] of document.steps.entries()) {
    if (steps.has(step.id))
      add("duplicate_step_id", `Duplicate step id ${step.id}.`, `steps.${index}.id`);
    else steps.set(step.id, step);
  }
  const graph = new Map<string, Set<string>>(
    [...steps.keys()].map((stepId) => [stepId, new Set<string>()]),
  );

  const portGroups: Array<[string, readonly WorkflowPortDefinition[]]> = [
    ["inputs", document.inputs],
    ["outputs", document.outputs],
  ];
  for (const [path, ports] of portGroups) {
    const ids = new Set<string>();
    for (const [index, port] of ports.entries()) {
      if (ids.has(port.id))
        add("duplicate_port_id", `Duplicate port id ${port.id}.`, `${path}.${index}.id`);
      ids.add(port.id);
      for (const issue of validateWorkflowJsonSchemaDefinition(
        port.schema,
        `${path}.${index}.schema`,
      )) {
        add("unsupported_json_schema", issue.message, issue.path);
      }
    }
  }

  const decisionDimensions = new Map<string, string[]>();
  const dimensions: ChoiceDimension[] = [];
  for (const [index, step] of document.steps.entries()) {
    const path = `steps.${index}`;
    const inputIds = new Set<string>();
    const outputIds = new Set<string>();
    for (const [portIndex, port] of step.inputPorts.entries()) {
      if (inputIds.has(port.id)) {
        add(
          "duplicate_step_input",
          `Duplicate input ${step.id}.${port.id}.`,
          `${path}.inputPorts.${portIndex}.id`,
        );
      }
      inputIds.add(port.id);
      for (const issue of validateWorkflowJsonSchemaDefinition(
        port.schema,
        `${path}.inputPorts.${portIndex}.schema`,
      )) {
        add("unsupported_json_schema", issue.message, issue.path);
      }
    }
    for (const [portIndex, port] of step.outputPorts.entries()) {
      if (outputIds.has(port.id)) {
        add(
          "duplicate_step_output",
          `Duplicate output ${step.id}.${port.id}.`,
          `${path}.outputPorts.${portIndex}.id`,
        );
      }
      outputIds.add(port.id);
      for (const issue of validateWorkflowJsonSchemaDefinition(
        port.schema,
        `${path}.outputPorts.${portIndex}.schema`,
      )) {
        add("unsupported_json_schema", issue.message, issue.path);
      }
    }
    if ("condition" in step && step.condition !== undefined) {
      add(
        "implicit_condition_forbidden_v4",
        "Schema-v4 steps must use explicit branch outcomes instead of legacy conditions.",
        `${path}.condition`,
      );
    }

    const dependencyIds = new Set<string>();
    for (const [edgeIndex, edge] of step.dependsOn.entries()) {
      if (dependencyIds.has(edge.stepId)) {
        add(
          "duplicate_dependency",
          `Step ${step.id} repeats dependency ${edge.stepId}.`,
          `${path}.dependsOn.${edgeIndex}.stepId`,
        );
      }
      dependencyIds.add(edge.stepId);
      if (!steps.has(edge.stepId)) {
        add(
          "unknown_dependency",
          `Step ${step.id} depends on unknown step ${edge.stepId}.`,
          `${path}.dependsOn.${edgeIndex}.stepId`,
        );
      }
      if (edge.stepId === step.id) {
        add(
          "self_dependency",
          `Step ${step.id} cannot depend on itself.`,
          `${path}.dependsOn.${edgeIndex}`,
        );
      }
      const guard = guardReference(edge.availability, steps);
      if (!guard.valid)
        add(
          "invalid_dependency_guard",
          guard.message ?? "Invalid guard.",
          `${path}.dependsOn.${edgeIndex}.availability`,
        );
      addEffectiveEdge(graph, edge.stepId, step.id);
      if (edge.availability.kind !== "always") {
        addEffectiveEdge(graph, edge.availability.stepId, step.id);
      }
    }

    if (step.kind === "branch") {
      dimensions.push({
        kind: "branch",
        stepId: step.id,
        values: step.outcomes.map((item) => item.id),
      });
      if (step.inputPorts.length > 0 || step.outputPorts.length > 0) {
        add(
          "branch_ports_forbidden",
          "Branch steps select a control outcome and cannot declare data ports.",
          path,
        );
      }
      const source = branchSourcePort(document, steps, step.source);
      if (!source)
        add(
          "unknown_branch_source",
          `Branch ${step.id} references an unknown source.`,
          `${path}.source`,
        );
      else {
        const schemaType = source.schema.type;
        const scalarType = ["string", "number", "integer", "boolean", "null"].includes(
          String(schemaType),
        );
        const scalarEnum =
          Array.isArray(source.schema.enum) && source.schema.enum.every(isBranchScalar);
        if (!scalarType && !scalarEnum) {
          add(
            "branch_source_not_closed_scalar",
            "Branch sources must use a scalar type or finite scalar enum.",
            `${path}.source`,
          );
        }
        if (Array.isArray(source.schema.enum) && !scalarEnum) {
          add(
            "branch_enum_not_scalar",
            "Branch enums may contain only finite scalar values.",
            `${path}.source`,
          );
        }
      }
      if (step.source.kind === "step_output") addEffectiveEdge(graph, step.source.stepId, step.id);
      const outcomeIds = new Set<string>();
      const matchValues = new Set<string>();
      let defaultCount = 0;
      for (const [outcomeIndex, outcome] of step.outcomes.entries()) {
        if (outcomeIds.has(outcome.id)) {
          add(
            "duplicate_branch_outcome",
            `Duplicate branch outcome ${outcome.id}.`,
            `${path}.outcomes.${outcomeIndex}.id`,
          );
        }
        outcomeIds.add(outcome.id);
        if (outcome.match.kind === "default") {
          defaultCount += 1;
          continue;
        }
        const key = canonicalKey(outcome.match.value);
        if (matchValues.has(key)) {
          add(
            "duplicate_branch_value",
            "Branch equality values must be canonically unique.",
            `${path}.outcomes.${outcomeIndex}.match.value`,
          );
        }
        matchValues.add(key);
        if (source) {
          for (const issue of validateWorkflowJsonValue(
            source.schema,
            outcome.match.value,
            `${path}.outcomes.${outcomeIndex}.match.value`,
          )) {
            add("branch_value_schema_mismatch", issue.message, issue.path);
          }
        }
      }
      if (step.outcomes.length < 2)
        add(
          "branch_outcomes_required",
          "A branch requires at least two outcomes.",
          `${path}.outcomes`,
        );
      if (defaultCount > 1)
        add(
          "multiple_branch_defaults",
          "A branch may declare at most one default outcome.",
          `${path}.outcomes`,
        );
      if (defaultCount === 0 && source) {
        const enumValues = Array.isArray(source.schema.enum)
          ? source.schema.enum.filter(isBranchScalar)
          : [];
        const enumKeys = new Set(enumValues.map(canonicalKey));
        if (
          enumKeys.size === 0 ||
          enumKeys.size !== matchValues.size ||
          [...enumKeys].some((key) => !matchValues.has(key))
        ) {
          add(
            "branch_not_exhaustive",
            "A branch without a default must exactly cover a finite scalar enum.",
            `${path}.outcomes`,
          );
        }
      }
    }

    if (step.kind === "decision") {
      decisionDimensions.set(
        step.id,
        step.outcomes.map((outcome) => outcome.id),
      );
    }
    if (step.dependencyJoin.kind === "any") {
      if (step.dependsOn.length === 0)
        add(
          "any_join_requires_dependencies",
          "An ANY join requires at least one predecessor.",
          `${path}.dependsOn`,
        );
      dimensions.push({
        kind: "any",
        stepId: step.id,
        values: step.dependsOn.map((edge) => edge.stepId),
      });
    }
    if (step.dependencyJoin.kind === "selected") {
      const join = step.dependencyJoin;
      const selectorStep = steps.get(join.selector.stepId);
      const expectedKind = join.selector.kind === "branch_outcome" ? "branch" : "decision";
      if (!selectorStep || selectorStep.kind !== expectedKind) {
        add(
          "invalid_selected_join_selector",
          `SELECTED join ${step.id} requires a ${expectedKind} selector.`,
          `${path}.dependencyJoin.selector`,
        );
      }
      addEffectiveEdge(graph, join.selector.stepId, step.id);
      const outcomeIds = selectorOutcomeIds(join.selector, steps);
      if (
        join.selector.kind === "decision_outcome" &&
        outcomeIds.length > 0 &&
        !decisionDimensions.has(join.selector.stepId)
      ) {
        decisionDimensions.set(join.selector.stepId, [...outcomeIds]);
      }
      const routes = new Map<string, WorkflowSelectedJoinRoute>();
      const routedPredecessors = new Set<string>();
      for (const [routeIndex, route] of join.routes.entries()) {
        if (routes.has(route.outcomeId)) {
          add(
            "duplicate_selected_route",
            `Duplicate route for outcome ${route.outcomeId}.`,
            `${path}.dependencyJoin.routes.${routeIndex}.outcomeId`,
          );
        }
        routes.set(route.outcomeId, route);
        if (route.predecessorStepIds.length === 0) {
          add(
            "empty_selected_route",
            "Every SELECTED outcome route requires at least one predecessor.",
            `${path}.dependencyJoin.routes.${routeIndex}.predecessorStepIds`,
          );
        }
        const routeIds = new Set<string>();
        for (const predecessor of route.predecessorStepIds) {
          if (routeIds.has(predecessor)) {
            add(
              "duplicate_selected_predecessor",
              `Route ${route.outcomeId} repeats predecessor ${predecessor}.`,
              `${path}.dependencyJoin.routes.${routeIndex}.predecessorStepIds`,
            );
          }
          routeIds.add(predecessor);
          routedPredecessors.add(predecessor);
          if (!dependencyIds.has(predecessor)) {
            add(
              "selected_route_not_dependency",
              `Route predecessor ${predecessor} is not declared in dependsOn.`,
              `${path}.dependencyJoin.routes.${routeIndex}.predecessorStepIds`,
            );
          }
        }
      }
      for (const outcomeId of outcomeIds) {
        if (!routes.has(outcomeId))
          add(
            "missing_selected_route",
            `SELECTED join ${step.id} has no route for outcome ${outcomeId}.`,
            `${path}.dependencyJoin.routes`,
          );
      }
      for (const route of join.routes) {
        if (!outcomeIds.includes(route.outcomeId))
          add(
            "unknown_selected_outcome",
            `SELECTED join ${step.id} references unknown outcome ${route.outcomeId}.`,
            `${path}.dependencyJoin.routes`,
          );
      }
      for (const dependencyId of dependencyIds) {
        if (!routedPredecessors.has(dependencyId))
          add(
            "unrouted_selected_dependency",
            `Dependency ${dependencyId} is absent from all SELECTED routes.`,
            `${path}.dependsOn`,
          );
      }
    }
  }
  for (const [stepId, outcomes] of decisionDimensions) {
    dimensions.push({ kind: "decision", stepId, values: outcomes });
  }

  const bindingIds = new Set<string>();
  for (const [index, binding] of document.dataBindings.entries()) {
    const path = `dataBindings.${index}`;
    if (bindingIds.has(binding.id))
      add("duplicate_binding_id", `Duplicate binding id ${binding.id}.`, `${path}.id`);
    bindingIds.add(binding.id);
    const source = sourcePort(document, steps, binding);
    const target = targetPort(document, steps, binding.target);
    if (!source)
      add(
        "unknown_binding_source",
        `Binding ${binding.id} references an unknown source port.`,
        `${path}.source`,
      );
    if (!target)
      add(
        "unknown_binding_target",
        `Binding ${binding.id} references an unknown target port.`,
        `${path}.target`,
      );
    if (source && target && canonicalKey(source.schema) !== canonicalKey(target.schema)) {
      add(
        "binding_schema_mismatch",
        `Binding ${binding.id} source and target schemas are not canonically equal.`,
        path,
      );
    }
    if (isStepOutputBinding(binding)) {
      const guard = guardReference(binding.availability, steps);
      if (!guard.valid)
        add("invalid_binding_guard", guard.message ?? "Invalid guard.", `${path}.availability`);
      if (binding.target.kind === "step_input") {
        const targetStep = steps.get(binding.target.stepId);
        if (
          targetStep?.dependencyJoin.kind === "any" &&
          targetStep.dependsOn.some((edge) => edge.stepId === binding.source.stepId) &&
          (binding.availability.kind !== "join_predecessor_selected" ||
            binding.availability.stepId !== targetStep.id ||
            binding.availability.predecessorStepId !== binding.source.stepId)
        ) {
          add(
            "any_join_binding_must_select_winner",
            "Bindings from ANY predecessors must be guarded by that join's selected winner.",
            `${path}.availability`,
          );
        }
        if (
          targetStep?.dependencyJoin.kind === "selected" &&
          targetStep.dependsOn.some((edge) => edge.stepId === binding.source.stepId) &&
          (binding.availability.kind !== "join_predecessor_selected" ||
            binding.availability.stepId !== targetStep.id ||
            binding.availability.predecessorStepId !== binding.source.stepId)
        ) {
          add(
            "selected_join_binding_must_select_predecessor",
            "Bindings from SELECTED predecessors must be guarded by that join's selected predecessor set.",
            `${path}.availability`,
          );
        }
      }
      if (binding.target.kind === "step_input")
        addEffectiveEdge(graph, binding.source.stepId, binding.target.stepId);
      if (
        binding.target.kind === "step_input" &&
        binding.availability.kind !== "always" &&
        binding.availability.stepId !== binding.target.stepId
      ) {
        addEffectiveEdge(graph, binding.availability.stepId, binding.target.stepId);
      }
    }
  }

  const order = topologicalOrder(graph);
  if (!order) {
    add(
      "effective_graph_cycle",
      "Dependencies, selectors, conditions, and bindings must form one acyclic effective graph.",
      "steps",
    );
    return issues;
  }
  const selections = enumerateSelections(
    dimensions,
    options.pathLimit ?? DEFAULT_WORKFLOW_BRANCH_JOIN_PATH_LIMIT,
  );
  if (!selections) {
    add(
      "path_validation_limit_exceeded",
      "Reachable branch/join paths exceed the configured validation limit.",
      "steps",
    );
    return issues;
  }

  let reachablePathCount = 0;
  for (const selection of selections) {
    const reachable = reachableSteps(order, steps, selection);
    if (!reachable) continue;
    reachablePathCount += 1;
    const activeByTarget = new Map<string, WorkflowDataBindingV4[]>();
    for (const binding of document.dataBindings) {
      const active = isStepOutputBinding(binding)
        ? reachable.has(binding.source.stepId) &&
          guardActive(binding.availability, selection, reachable, steps)
        : true;
      if (!active) continue;
      const key = targetKey(binding.target);
      activeByTarget.set(key, [...(activeByTarget.get(key) ?? []), binding]);
    }
    const label = selectionLabel(selection);
    for (const step of document.steps) {
      if (!reachable.has(step.id)) continue;
      if (
        step.kind === "external_wait" &&
        step.causality.kind === "dependency_completed" &&
        !reachable.has(step.causality.stepId)
      ) {
        add(
          "wait_anchor_unreachable",
          `Reachable path ${label} cannot complete wait anchor ${step.causality.stepId}.`,
          `steps.${step.id}.causality.stepId`,
        );
      }
      for (const port of step.inputPorts) {
        const count = activeByTarget.get(`step_input:${step.id}:${port.id}`)?.length ?? 0;
        if (port.required && count !== 1) {
          add(
            "required_target_cardinality",
            `Reachable path ${label} supplies ${count} bindings to required input ${step.id}.${port.id}; expected exactly one.`,
            `steps.${step.id}.inputPorts.${port.id}`,
          );
        } else if (!port.required && count > 1) {
          add(
            "optional_target_cardinality",
            `Reachable path ${label} supplies ${count} bindings to optional input ${step.id}.${port.id}; expected at most one.`,
            `steps.${step.id}.inputPorts.${port.id}`,
          );
        }
      }
    }
    for (const port of document.outputs) {
      const count = activeByTarget.get(`workflow_output:${port.id}`)?.length ?? 0;
      if (port.required && count !== 1) {
        add(
          "required_target_cardinality",
          `Reachable path ${label} supplies ${count} bindings to required workflow output ${port.id}; expected exactly one.`,
          `outputs.${port.id}`,
        );
      } else if (!port.required && count > 1) {
        add(
          "optional_target_cardinality",
          `Reachable path ${label} supplies ${count} bindings to optional workflow output ${port.id}; expected at most one.`,
          `outputs.${port.id}`,
        );
      }
    }
  }
  if (reachablePathCount === 0)
    add("no_reachable_path", "The v4 contract has no reachable branch/join path.", "steps");
  return issues;
}

function isBranchScalar(value: unknown): value is WorkflowBranchScalar {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

export type WorkflowJoinCandidateStatus =
  | "pending"
  | "succeeded"
  | "failed"
  | "skipped"
  | "cancelled"
  | "unknown_completion";

export type WorkflowAnyJoinCandidate = {
  stepId: string;
  status: WorkflowJoinCandidateStatus;
  /** Monotonic durable commit order; authored array order is intentionally irrelevant. */
  durableOrder?: number;
  selectedBindingIds: readonly string[];
};

export type WorkflowAnyJoinResolution =
  | { state: "cancelled" }
  | {
      state: "invalid";
      reason: "duplicate_candidate" | "invalid_durable_order" | "candidate_membership_mismatch";
    }
  | { state: "waiting" }
  | { state: "needs_attention"; reason: "unknown_completion" }
  | { state: "exhausted"; outcome: WorkflowJoinTerminalPolicy }
  | {
      state: "ready";
      winnerStepId: string;
      selectedBindingIds: readonly string[];
      durableOrder: number;
    };

/** Pure reference semantics; the daemon must commit the returned winner atomically before eligibility. */
export function resolveWorkflowAnyJoin(input: {
  predecessorStepIds: readonly string[];
  candidates: readonly WorkflowAnyJoinCandidate[];
  onExhausted: WorkflowJoinTerminalPolicy;
  cancellationFenced: boolean;
}): WorkflowAnyJoinResolution {
  if (input.cancellationFenced) return { state: "cancelled" };
  const expected = new Set(input.predecessorStepIds);
  const actual = new Set(input.candidates.map((candidate) => candidate.stepId));
  if (
    expected.size !== input.predecessorStepIds.length ||
    actual.size !== input.candidates.length
  ) {
    return { state: "invalid", reason: "duplicate_candidate" };
  }
  if (expected.size !== actual.size || [...expected].some((stepId) => !actual.has(stepId))) {
    return { state: "invalid", reason: "candidate_membership_mismatch" };
  }
  const successfulOrders = input.candidates
    .filter((candidate) => candidate.status === "succeeded")
    .map((candidate) => candidate.durableOrder);
  if (
    successfulOrders.some(
      (order) => order === undefined || !Number.isSafeInteger(order) || order < 0,
    ) ||
    new Set(successfulOrders).size !== successfulOrders.length
  ) {
    return { state: "invalid", reason: "invalid_durable_order" };
  }
  const successes = input.candidates
    .filter(
      (candidate): candidate is WorkflowAnyJoinCandidate & { durableOrder: number } =>
        candidate.status === "succeeded" && Number.isSafeInteger(candidate.durableOrder),
    )
    .sort(
      (left, right) =>
        left.durableOrder - right.durableOrder || left.stepId.localeCompare(right.stepId),
    );
  const winner = successes[0];
  if (winner) {
    return {
      state: "ready",
      winnerStepId: winner.stepId,
      selectedBindingIds: [...winner.selectedBindingIds],
      durableOrder: winner.durableOrder,
    };
  }
  if (input.candidates.some((candidate) => candidate.status === "unknown_completion")) {
    return { state: "needs_attention", reason: "unknown_completion" };
  }
  if (input.candidates.some((candidate) => candidate.status === "pending"))
    return { state: "waiting" };
  return { state: "exhausted", outcome: input.onExhausted };
}

type WorkflowJoinSelectionRecordCommon = {
  joinStepId: string;
  selectedBindingIds: readonly string[];
  selectionFence: string;
  selectedAt: string;
};

export type WorkflowJoinSelectionRecord =
  | (WorkflowJoinSelectionRecordCommon & {
      joinKind: "any";
      winnerStepId: string;
      durableOrder: number;
    })
  | (WorkflowJoinSelectionRecordCommon & {
      joinKind: "selected";
      selectedOutcomeId: string;
      selectedPredecessorStepIds: readonly string[];
    });

export type WorkflowSelectedJoinCandidate = {
  stepId: string;
  status: WorkflowJoinCandidateStatus;
  selectedBindingIds: readonly string[];
};

export type WorkflowSelectedJoinResolution =
  | { state: "cancelled" }
  | {
      state: "invalid";
      reason:
        | "unknown_outcome"
        | "missing_candidate"
        | "duplicate_candidate"
        | "duplicate_route"
        | "duplicate_route_predecessor";
    }
  | { state: "waiting" }
  | { state: "needs_attention"; reason: "unknown_completion" }
  | { state: "exhausted"; outcome: WorkflowJoinTerminalPolicy }
  | {
      state: "ready";
      selectedPredecessorStepIds: readonly string[];
      selectedBindingIds: readonly string[];
    };

/** Pure reference semantics; only the selected route participates in readiness and data flow. */
export function resolveWorkflowSelectedJoin(input: {
  selectedOutcomeId: string;
  routes: readonly WorkflowSelectedJoinRoute[];
  candidates: readonly WorkflowSelectedJoinCandidate[];
  onSelectedNonSuccess: WorkflowJoinTerminalPolicy;
  cancellationFenced: boolean;
}): WorkflowSelectedJoinResolution {
  if (input.cancellationFenced) return { state: "cancelled" };
  if (new Set(input.routes.map((route) => route.outcomeId)).size !== input.routes.length) {
    return { state: "invalid", reason: "duplicate_route" };
  }
  const route = input.routes.find((item) => item.outcomeId === input.selectedOutcomeId);
  if (!route) return { state: "invalid", reason: "unknown_outcome" };
  if (new Set(route.predecessorStepIds).size !== route.predecessorStepIds.length) {
    return { state: "invalid", reason: "duplicate_route_predecessor" };
  }
  if (
    new Set(input.candidates.map((candidate) => candidate.stepId)).size !== input.candidates.length
  ) {
    return { state: "invalid", reason: "duplicate_candidate" };
  }
  const candidates = new Map(input.candidates.map((candidate) => [candidate.stepId, candidate]));
  const selected = route.predecessorStepIds.map((stepId) => candidates.get(stepId));
  if (selected.some((candidate) => candidate === undefined)) {
    return { state: "invalid", reason: "missing_candidate" };
  }
  const present = selected.filter(
    (candidate): candidate is WorkflowSelectedJoinCandidate => candidate !== undefined,
  );
  if (present.some((candidate) => candidate.status === "unknown_completion")) {
    return { state: "needs_attention", reason: "unknown_completion" };
  }
  if (present.some((candidate) => candidate.status === "pending")) return { state: "waiting" };
  if (present.some((candidate) => candidate.status !== "succeeded")) {
    return { state: "exhausted", outcome: input.onSelectedNonSuccess };
  }
  return {
    state: "ready",
    selectedPredecessorStepIds: [...route.predecessorStepIds],
    selectedBindingIds: present.flatMap((candidate) => candidate.selectedBindingIds),
  };
}

export type WorkflowBranchSelection =
  | { state: "selected"; outcomeId: string }
  | { state: "invalid"; reason: "no_matching_outcome" | "multiple_matching_outcomes" };

/** Equality uses canonical workflow values so selection agrees with authored digest semantics. */
export function selectWorkflowBranchOutcome(
  step: WorkflowBranchStepV4,
  value: WorkflowBranchScalar,
): WorkflowBranchSelection {
  const key = canonicalKey(value);
  const matching = step.outcomes.filter(
    (outcome) => outcome.match.kind === "equals" && canonicalKey(outcome.match.value) === key,
  );
  if (matching.length > 1) return { state: "invalid", reason: "multiple_matching_outcomes" };
  if (matching[0]) return { state: "selected", outcomeId: matching[0].id };
  const fallback = step.outcomes.find((outcome) => outcome.match.kind === "default");
  return fallback
    ? { state: "selected", outcomeId: fallback.id }
    : { state: "invalid", reason: "no_matching_outcome" };
}

export type WorkflowBranchJoinCanvasSemantics = {
  branchShape: "diamond";
  joinChip: "ALL" | "ANY" | "SELECTED";
  selectedEdge: "solid";
  unselectedEdge: "muted";
  pendingEdge: "dashed";
  preserveLosingHistory: true;
};

export function workflowBranchJoinCanvasSemantics(
  join: WorkflowDependencyJoinV4,
): WorkflowBranchJoinCanvasSemantics {
  return {
    branchShape: "diamond",
    joinChip: join.kind.toUpperCase() as WorkflowBranchJoinCanvasSemantics["joinChip"],
    selectedEdge: "solid",
    unselectedEdge: "muted",
    pendingEdge: "dashed",
    preserveLosingHistory: true,
  };
}

export function isWorkflowSchemaV4Marker(
  value: unknown,
): value is { documentSchemaVersion: typeof WORKFLOW_BRANCH_JOIN_DOCUMENT_SCHEMA_VERSION } {
  return (
    isRecord(value) && value.documentSchemaVersion === WORKFLOW_BRANCH_JOIN_DOCUMENT_SCHEMA_VERSION
  );
}
