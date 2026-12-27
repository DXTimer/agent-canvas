import { canonicalWorkflowJson } from "./workflow-domain";
import {
  workflowV5GraphProjection,
  validateWorkflowPrimitiveDocument,
  type WorkflowExecutableDocumentV5,
  type WorkflowExecutableStepV5,
  type WorkflowLocalHandlerDefinition,
} from "./workflow-primitives-document";
import {
  WORKFLOW_PRIMITIVES_PUBLIC_ACTIVATION_SUPPORTED,
  type WorkflowPrimitiveDeclarations,
} from "./workflow-primitives";

import { validateWorkflowJsonSchemaDefinition } from "./workflow-json-schema";
import type {
  WorkflowActionProfileReference,
  WorkflowExecutionProfileReference,
} from "./workflow-execution-profiles";
import type {
  WorkflowExternalWaitStepDefinition,
  WorkflowInvokeStepDefinition,
  WorkflowRepeatStepDefinition,
} from "./workflow-control";
import {
  upgradeWorkflowDocumentV3ToV4,
  validateWorkflowBranchJoinContract,
  workflowV4PublicActivationDecision,
  WorkflowBranchJoinContractError,
  type WorkflowDataBindingV4,
  type WorkflowDependencyEdgeV4,
  type WorkflowDependencyJoinV4,
  type WorkflowExecutableDocumentV4,
  type WorkflowExecutableStepV4,
  type WorkflowV3ToV4UpgradeAudit,
} from "./workflow-branch-join-contract";

/** Latest document version supported by the currently integrated runtime. */
export const WORKFLOW_DOCUMENT_SCHEMA_VERSION = 2 as const;
/** Authored control contract; activation remains gated until daemon support lands. */
export const WORKFLOW_CONTROL_DOCUMENT_SCHEMA_VERSION = 3 as const;
export const WORKFLOW_DOCUMENT_SCHEMA_VERSIONS = [
  1,
  WORKFLOW_DOCUMENT_SCHEMA_VERSION,
  WORKFLOW_CONTROL_DOCUMENT_SCHEMA_VERSION,
] as const;
/** Authored schemas accepted for durable draft storage; execution support is narrower. */
export const WORKFLOW_AUTHORED_DOCUMENT_SCHEMA_VERSIONS = [
  ...WORKFLOW_DOCUMENT_SCHEMA_VERSIONS,
  4,
  5,
] as const;

export type WorkflowDocumentSchemaVersion = (typeof WORKFLOW_DOCUMENT_SCHEMA_VERSIONS)[number];
export type WorkflowAuthoredDocumentSchemaVersion =
  (typeof WORKFLOW_AUTHORED_DOCUMENT_SCHEMA_VERSIONS)[number];

export type WorkflowActor = {
  kind: "human" | "agent" | "system";
  id: string;
};

export type WorkflowCapabilityReference = {
  capabilityId: string;
  version: number;
};

export type WorkflowAssetReference = {
  id: string;
  version?: string;
};

export type WorkflowPortDefinition = {
  id: string;
  title?: string;
  /** JSON Schema carried as data; daemon capability preflight owns semantic compatibility. */
  schema: Record<string, unknown>;
  required?: boolean;
};

export type WorkflowStepCondition =
  | { kind: "input_equals"; inputId: string; value: unknown }
  | { kind: "step_output_equals"; stepId: string; outputId: string; value: unknown };

export type WorkflowAuthoringStepCommon = {
  id: string;
  title: string;
  /** Current document schemas are DAGs whose ordering dependencies use an all-join. */
  dependsOn: readonly string[];
  dependencyJoin: "all";
  inputPorts: readonly WorkflowPortDefinition[];
  outputPorts: readonly WorkflowPortDefinition[];
  condition?: WorkflowStepCondition;
};

export type WorkflowAgentContextSelection =
  | { kind: "run_default" }
  | { kind: "filesystem_context"; contextId: string; revisionId?: string };

export type WorkflowAgentAuthority = {
  mode: "read_only" | "workspace_write" | "external_write";
  allowedPaths?: readonly string[];
  allowedIntegrationIds?: readonly string[];
};

export type WorkflowAgentLimits = {
  timeoutMs?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxCostUsd?: number;
};

export type WorkflowAgentResultContract = {
  acceptance: "capture_only" | "accept_valid_report";
  outputSchema?: Record<string, unknown>;
};

export type WorkflowAgentExecutionSpec = {
  profileId: string;
  profile?: WorkflowExecutionProfileReference;
  context: WorkflowAgentContextSelection;
  capabilityReferences: readonly WorkflowCapabilityReference[];
  skillReferences: readonly WorkflowAssetReference[];
  mcpReferences: readonly WorkflowAssetReference[];
  authority: WorkflowAgentAuthority;
  limits: WorkflowAgentLimits;
  resultContract: WorkflowAgentResultContract;
};

export type WorkflowDecisionOutcome = {
  id: string;
  label: string;
  response: "approve" | "deny" | "cancel";
  runOutcome: "continue" | "fail" | "cancel";
  value?: unknown;
};

/** Closed schema-v1/v2 milestone vocabulary; legacy PR steps require an explicit compiler. */
export type WorkflowLegacyAuthoringStep =
  | (WorkflowAuthoringStepCommon & {
      kind: "action";
      capability: WorkflowCapabilityReference;
      profile?: WorkflowActionProfileReference;
    })
  | (WorkflowAuthoringStepCommon & {
      kind: "agent";
      objective: string;
      execution: WorkflowAgentExecutionSpec;
    })
  | (WorkflowAuthoringStepCommon & {
      kind: "decision";
      question: string;
      inputSchema: Record<string, unknown>;
      outcomes: readonly WorkflowDecisionOutcome[];
    });

/** Schema-v3 adds explicit control nodes while preserving the v1/v2 vocabulary unchanged. */
export type WorkflowAuthoringStep =
  | WorkflowLegacyAuthoringStep
  | (WorkflowAuthoringStepCommon & WorkflowInvokeStepDefinition)
  | (WorkflowAuthoringStepCommon & WorkflowRepeatStepDefinition)
  | (WorkflowAuthoringStepCommon & WorkflowExternalWaitStepDefinition);

export type WorkflowBindingSource =
  | { kind: "workflow_input"; inputId: string }
  | { kind: "step_output"; stepId: string; outputId: string };

export type WorkflowBindingTarget =
  | { kind: "step_input"; stepId: string; inputId: string }
  | { kind: "workflow_output"; outputId: string };

export type WorkflowDataBinding = {
  id: string;
  source: WorkflowBindingSource;
  target: WorkflowBindingTarget;
};

export type WorkflowManualTriggerDefinition = { id: string; kind: "manual" };

export type WorkflowExternalEventPredicate =
  | { fieldId: string; operator: "equals"; value: unknown }
  | { fieldId: string; operator: "in"; values: readonly unknown[] };

export type WorkflowExternalEventInputBinding = {
  fieldId: string;
  inputId: string;
};

export type WorkflowTriggerRuntimeContextPolicy =
  | { kind: "fixed"; contextId: string }
  | { kind: "subject_repository" };

export type WorkflowTriggerRuntimePolicy = {
  /** Immutable profile revision resolved by a trusted daemon integration. */
  profile: { id: string; version: number };
  context: WorkflowTriggerRuntimeContextPolicy;
};

export type WorkflowExternalEventTriggerDefinition = {
  id: string;
  kind: "external_event";
  eventContract: WorkflowCapabilityReference;
  /** Exact configured integration instance allowed to deliver this event. */
  integrationId: string;
  predicates: readonly WorkflowExternalEventPredicate[];
  inputBindings: readonly WorkflowExternalEventInputBinding[];
  runtimePolicy: WorkflowTriggerRuntimePolicy;
  correlation: { kind: "event" } | { kind: "subject" };
  lateDelivery: { maxAgeMs: number };
};

export type WorkflowTriggerDefinition =
  | WorkflowManualTriggerDefinition
  | WorkflowExternalEventTriggerDefinition;

export type WorkflowPolicies = {
  failureMode: "fail_fast" | "continue_independent";
  maxRunDurationMs?: number;
  defaultRetry?: { maxAttempts: number; backoffMs: number };
};

export type WorkflowExecutableDocument = {
  documentSchemaVersion: WorkflowDocumentSchemaVersion;
  title: string;
  description?: string;
  triggers: readonly WorkflowTriggerDefinition[];
  inputs: readonly WorkflowPortDefinition[];
  outputs: readonly WorkflowPortDefinition[];
  steps: readonly WorkflowAuthoringStep[];
  dataBindings: readonly WorkflowDataBinding[];
  policies: WorkflowPolicies;
};

/** Public authoring boundary. Schema v4 is durable contract data, not yet publicly executable. */
export type WorkflowAuthoredExecutableDocument =
  | WorkflowExecutableDocument
  | WorkflowExecutableDocumentV4
  | WorkflowExecutableDocumentV5;

/** Executable step shapes; schema-v4 keeps its guarded edges and explicit joins. */
export type WorkflowRuntimeStep =
  | WorkflowAuthoringStep
  | WorkflowExecutableStepV4
  | WorkflowExecutableStepV5;

export type WorkflowStepLayout = {
  stepId: string;
  x: number;
  y: number;
  collapsed?: boolean;
};

export type WorkflowLayoutGroup = {
  id: string;
  title: string;
  stepIds: readonly string[];
  collapsed?: boolean;
};

/** Layout is independently revisioned and deliberately excluded from executable versions. */
export type WorkflowLayout = {
  steps: readonly WorkflowStepLayout[];
  groups: readonly WorkflowLayoutGroup[];
};

export type WorkflowRecord = {
  id: string;
  title: string;
  description?: string;
  activeVersion?: number;
  /** Present for persistent workflows; a selected version alone is not running. */
  runtimeEnabled?: boolean;
  /** Immutable provenance for the initial draft creation. */
  createdBy: WorkflowActor;
  createdAt: string;
  updatedAt: string;
};

export type WorkflowDraft<
  TExecutable extends WorkflowAuthoredExecutableDocument = WorkflowExecutableDocument,
> = {
  workflowId: string;
  /** Executable document revision; layout-only batches leave this unchanged. */
  revision: number;
  /** Layout revision; executable-only batches leave this unchanged. */
  layoutRevision: number;
  executable: TExecutable;
  layout: WorkflowLayout;
  createdAt: string;
  updatedAt: string;
};

export type WorkflowAuthoredDraft = WorkflowDraft<WorkflowAuthoredExecutableDocument>;

export function isWorkflowExecutionDocument(
  executable: WorkflowAuthoredExecutableDocument,
): executable is WorkflowExecutableDocument {
  return executable.documentSchemaVersion !== 4 && executable.documentSchemaVersion !== 5;
}

export function isWorkflowExecutionDraft(draft: WorkflowAuthoredDraft): draft is WorkflowDraft {
  return isWorkflowExecutionDocument(draft.executable);
}

export type WorkflowVersion = {
  workflowId: string;
  version: number;
  digest: string;
  sourceDraftRevision: number;
  executable: WorkflowAuthoredExecutableDocument;
  /** Exact canonical executable bytes pinned by runs and verified by `digest`. */
  executableSnapshot: string;
  activatedBy: WorkflowActor;
  activatedAt: string;
};

export type WorkflowVersionSelection = {
  workflowId: string;
  sequence: number;
  version: number;
  reason: "activation" | "rollback";
  actor: WorkflowActor;
  selectedAt: string;
};

export type WorkflowDraftMutation =
  | { type: "upgrade_document_schema"; targetVersion: 3 | 4 | 5 }
  | { type: "upsert_local_handler"; handler: WorkflowLocalHandlerDefinition }
  | { type: "remove_local_handler"; handlerId: string }
  | {
      type: "replace_script_checks";
      checks: readonly import("./workflow-script-check").WorkflowScriptCheck[];
    }
  | { type: "add_step_v5"; step: WorkflowExecutableStepV5 }
  | { type: "replace_step_v5"; stepId: string; step: WorkflowExecutableStepV5 }
  | { type: "replace_primitives"; primitives: WorkflowPrimitiveDeclarations }
  | { type: "add_step"; step: WorkflowAuthoringStep }
  | { type: "add_step_v4"; step: WorkflowExecutableStepV4 }
  | { type: "remove_step"; stepId: string }
  | { type: "replace_step"; stepId: string; step: WorkflowAuthoringStep }
  | { type: "replace_step_v4"; stepId: string; step: WorkflowExecutableStepV4 }
  | { type: "connect_dependency"; stepId: string; dependsOnStepId: string }
  | { type: "connect_dependency_v4"; stepId: string; dependency: WorkflowDependencyEdgeV4 }
  | { type: "disconnect_dependency"; stepId: string; dependsOnStepId: string }
  | { type: "set_dependency_join_v4"; stepId: string; join: WorkflowDependencyJoinV4 }
  | { type: "connect_binding"; binding: WorkflowDataBinding }
  | { type: "connect_binding_v4"; binding: WorkflowDataBindingV4 }
  | { type: "disconnect_binding"; bindingId: string }
  | { type: "replace_triggers"; triggers: readonly WorkflowTriggerDefinition[] }
  | { type: "replace_policies"; policies: WorkflowPolicies }
  | { type: "move_step"; stepId: string; x: number; y: number }
  | { type: "set_step_collapsed"; stepId: string; collapsed: boolean }
  | { type: "upsert_layout_group"; group: WorkflowLayoutGroup }
  | { type: "remove_layout_group"; groupId: string };

export type CreateWorkflowDraftInput = {
  workflowId: string;
  executable: WorkflowAuthoredExecutableDocument;
  layout?: WorkflowLayout;
  actor: WorkflowActor;
};

export type MutateWorkflowDraftInput = {
  workflowId: string;
  expectedRevision: number;
  expectedLayoutRevision: number;
  idempotencyKey: string;
  mutations: readonly WorkflowDraftMutation[];
  actor: WorkflowActor;
};

export type MutateWorkflowDraftResult = {
  draft: WorkflowAuthoredDraft;
  previousRevision: number;
  previousLayoutRevision: number;
  appliedIdempotencyKey: string;
  replayed: boolean;
};

export type UndoWorkflowDraftInput = {
  workflowId: string;
  expectedRevision: number;
  expectedLayoutRevision: number;
  idempotencyKey: string;
  actor: WorkflowActor;
};

export type WorkflowDraftChange =
  | WorkflowDraftMutation
  | { type: "document_schema_upgrade_audit"; audit: WorkflowV3ToV4UpgradeAudit }
  | { type: "undo"; mutationSequence: number };

export type WorkflowDraftMutationContext = {
  /** Authoritative daemon identity; never populate this from caller-authored request bytes. */
  actor: WorkflowActor;
  /** Authoritative daemon timestamp used by generated audit records. */
  at: string;
};

export type WorkflowDraftMutationBatchResult = {
  executable: WorkflowAuthoredExecutableDocument;
  layout: WorkflowLayout;
  changes: readonly WorkflowDraftChange[];
};

export type WorkflowDraftMutationRecord = {
  workflowId: string;
  sequence: number;
  baseRevision: number;
  resultRevision: number;
  baseLayoutRevision: number;
  resultLayoutRevision: number;
  idempotencyKey: string;
  actor: WorkflowActor;
  changes: readonly WorkflowDraftChange[];
  createdAt: string;
};

export type ActivateWorkflowDraftInput = {
  workflowId: string;
  expectedRevision: number;
  expectedLayoutRevision: number;
  actor: WorkflowActor;
  /** Trusted action-layer result; never deserialize this from a client request. */
  preflightIssues: readonly WorkflowValidationIssue[];
  /** Internal preparation publishes a version without claiming it is active. */
  select?: boolean;
};

export type RollbackWorkflowInput = {
  workflowId: string;
  version: number;
  actor: WorkflowActor;
};

export type WorkflowValidationIssue = {
  code: string;
  message: string;
  path: string;
  severity: "error" | "warning";
  stage?: "setup" | "checks";
};

export type WorkflowDraftValidationOptions = {
  /** Set only by a daemon that implements every schema-v3 control transition. */
  controlRuntimeSupported?: boolean;
  /** Set only by a daemon mounting branch/join scheduling and the control controller. */
  branchJoinRuntimeSupported?: boolean;
};

/** Public authoring API payloads intentionally exclude trusted actor/preflight fields. */
export type CreateStandaloneWorkflowRequest = {
  workflowId: string;
  executable: WorkflowAuthoredExecutableDocument;
  layout?: WorkflowLayout;
};

export type CreateStandaloneWorkflowResponse = {
  workflow: WorkflowRecord;
  draft: WorkflowAuthoredDraft;
};

export type StandaloneWorkflowsResponse = { workflows: WorkflowRecord[] };

export type StandaloneWorkflowResponse = {
  workflow: WorkflowRecord;
  draft: WorkflowAuthoredDraft;
  versions: WorkflowVersion[];
  selections: WorkflowVersionSelection[];
  activeSource?: WorkflowAuthoredExecutableDocument;
  issues?: WorkflowValidationIssue[];
  readiness?: import("./workflow-script-check").WorkflowAuthoringReadiness;
};

export type WorkflowDraftResponse = { draft: WorkflowAuthoredDraft };

export type MutateStandaloneWorkflowDraftRequest = {
  expectedRevision: number;
  expectedLayoutRevision: number;
  clientMutationId: string;
  mutations: WorkflowDraftMutation[];
};

export type UndoStandaloneWorkflowDraftRequest = {
  expectedRevision: number;
  expectedLayoutRevision: number;
  clientMutationId: string;
};

export type ActivateStandaloneWorkflowRequest = {
  expectedRevision: number;
  expectedLayoutRevision: number;
};

export type ActivateStandaloneWorkflowResponse = {
  workflow: WorkflowRecord;
  version: WorkflowVersion;
};

export type RollbackStandaloneWorkflowRequest = { version: number };
export type RollbackStandaloneWorkflowResponse = ActivateStandaloneWorkflowResponse;
export type WorkflowVersionsResponse = { versions: WorkflowVersion[] };
export type WorkflowVersionResponse = { version: WorkflowVersion };
export type WorkflowDraftMutationsResponse = { mutations: WorkflowDraftMutationRecord[] };

export class WorkflowDraftMutationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowDraftMutationError";
  }
}

export function emptyWorkflowLayout(): WorkflowLayout {
  return { steps: [], groups: [] };
}

export function workflowMutationTouchesLayout(mutation: WorkflowDraftMutation): boolean {
  return [
    "remove_step",
    "move_step",
    "set_step_collapsed",
    "upsert_layout_group",
    "remove_layout_group",
  ].includes(mutation.type);
}

export function workflowMutationTouchesExecutable(mutation: WorkflowDraftMutation): boolean {
  return ![
    "move_step",
    "set_step_collapsed",
    "upsert_layout_group",
    "remove_layout_group",
  ].includes(mutation.type);
}

export function applyWorkflowDraftMutations(
  draft: Pick<WorkflowDraft, "executable" | "layout">,
  mutations: readonly WorkflowDraftMutation[],
  context?: WorkflowDraftMutationContext,
): Pick<WorkflowDraft, "executable" | "layout">;
export function applyWorkflowDraftMutations(
  draft: { executable: WorkflowAuthoredExecutableDocument; layout: WorkflowLayout },
  mutations: readonly WorkflowDraftMutation[],
  context?: WorkflowDraftMutationContext,
): { executable: WorkflowAuthoredExecutableDocument; layout: WorkflowLayout };
export function applyWorkflowDraftMutations(
  draft: { executable: WorkflowAuthoredExecutableDocument; layout: WorkflowLayout },
  mutations: readonly WorkflowDraftMutation[],
  context?: WorkflowDraftMutationContext,
): { executable: WorkflowAuthoredExecutableDocument; layout: WorkflowLayout } {
  const v5Upgrade = mutations.find(
    (mutation) => mutation.type === "upgrade_document_schema" && mutation.targetVersion === 5,
  );
  if (v5Upgrade) {
    if (
      draft.executable.documentSchemaVersion !== 4 ||
      mutations.filter(workflowMutationTouchesExecutable).length !== 1
    ) {
      throw new WorkflowDraftMutationError(
        "An explicit schema-v5 upgrade requires a schema-v4 draft and must be the only executable mutation in its batch.",
      );
    }
    const upgraded: WorkflowExecutableDocumentV5 = {
      ...draft.executable,
      documentSchemaVersion: 5,
      primitives: {
        state: [],
        events: [],
        schedules: [],
        admission: { kind: "start_or_signal", maxPendingEvents: 10_000 },
      },
    };
    return applyWorkflowV5Mutations(
      { executable: upgraded, layout: draft.layout },
      mutations.filter((mutation) => !workflowMutationTouchesExecutable(mutation)),
    );
  }
  if (draft.executable.documentSchemaVersion === 5)
    return applyWorkflowV5Mutations(
      { executable: draft.executable, layout: draft.layout },
      mutations,
    );
  if (
    mutations.some((mutation) =>
      [
        "add_step_v5",
        "replace_step_v5",
        "replace_primitives",
        "upsert_local_handler",
        "remove_local_handler",
        "replace_script_checks",
      ].includes(mutation.type),
    )
  ) {
    throw new WorkflowDraftMutationError(
      "Primitive mutations require an explicitly opted-in schema-v5 draft.",
    );
  }
  const v4Upgrade = mutations.find(
    (mutation) => mutation.type === "upgrade_document_schema" && mutation.targetVersion === 4,
  );
  if (v4Upgrade) {
    if (mutations.filter((mutation) => workflowMutationTouchesExecutable(mutation)).length !== 1) {
      throw new WorkflowDraftMutationError(
        "A schema-v4 upgrade must be the only executable mutation in its batch.",
      );
    }
    if (draft.executable.documentSchemaVersion !== 3) {
      throw new WorkflowDraftMutationError(
        `Workflow schema ${draft.executable.documentSchemaVersion} cannot upgrade to 4.`,
      );
    }
    if (!context) {
      throw new WorkflowDraftMutationError(
        "A schema-v4 upgrade requires trusted actor and timestamp context.",
      );
    }
    const upgraded = upgradeWorkflowDraftDocumentToV4(draft.executable, context);
    return applyWorkflowV4Mutations(
      { executable: upgraded.document, layout: draft.layout },
      mutations.filter((mutation) => !workflowMutationTouchesExecutable(mutation)),
    );
  }
  if (draft.executable.documentSchemaVersion === 4) {
    return applyWorkflowV4Mutations(
      { executable: draft.executable as WorkflowExecutableDocumentV4, layout: draft.layout },
      mutations,
    );
  }
  let executable = structuredClone(draft.executable) as WorkflowExecutableDocument;
  let layout = structuredClone(draft.layout);
  for (const mutation of mutations) {
    switch (mutation.type) {
      case "upgrade_document_schema":
        if (mutation.targetVersion !== 3 || executable.documentSchemaVersion >= 3) {
          throw new WorkflowDraftMutationError(
            `Workflow schema ${executable.documentSchemaVersion} cannot upgrade to ${mutation.targetVersion}.`,
          );
        }
        executable = { ...executable, documentSchemaVersion: mutation.targetVersion };
        break;
      case "add_step":
        assertStepSupportedBySchema(executable.documentSchemaVersion, mutation.step);
        if (executable.steps.some((step) => step.id === mutation.step.id)) {
          throw new WorkflowDraftMutationError(`Workflow step already exists: ${mutation.step.id}`);
        }
        executable = { ...executable, steps: [...executable.steps, mutation.step] };
        break;
      case "add_step_v4":
      case "replace_step_v4":
      case "connect_dependency_v4":
      case "set_dependency_join_v4":
      case "connect_binding_v4":
        throw new WorkflowDraftMutationError(
          `Mutation ${mutation.type} requires a schema-v4 draft.`,
        );
      case "remove_step": {
        requireStep(executable, mutation.stepId);
        executable = {
          ...executable,
          steps: executable.steps
            .filter((step) => step.id !== mutation.stepId)
            .map((step) => ({
              ...step,
              dependsOn: step.dependsOn.filter((id) => id !== mutation.stepId),
            })) as WorkflowAuthoringStep[],
          dataBindings: executable.dataBindings.filter(
            (binding) => !bindingTouchesStep(binding, mutation.stepId),
          ),
        };
        layout = {
          steps: layout.steps.filter((item) => item.stepId !== mutation.stepId),
          groups: layout.groups.map((group) => ({
            ...group,
            stepIds: group.stepIds.filter((id) => id !== mutation.stepId),
          })),
        };
        break;
      }
      case "replace_step":
        requireStep(executable, mutation.stepId);
        assertStepSupportedBySchema(executable.documentSchemaVersion, mutation.step);
        if (mutation.step.id !== mutation.stepId) {
          throw new WorkflowDraftMutationError("Replacing a step cannot change its stable id.");
        }
        executable = {
          ...executable,
          steps: executable.steps.map((step) =>
            step.id === mutation.stepId ? mutation.step : step,
          ),
        };
        break;
      case "connect_dependency":
        executable = updateDependency(executable, mutation.stepId, mutation.dependsOnStepId, true);
        break;
      case "disconnect_dependency":
        executable = updateDependency(executable, mutation.stepId, mutation.dependsOnStepId, false);
        break;
      case "connect_binding":
        if (executable.dataBindings.some((binding) => binding.id === mutation.binding.id)) {
          throw new WorkflowDraftMutationError(
            `Workflow data binding already exists: ${mutation.binding.id}`,
          );
        }
        executable = {
          ...executable,
          dataBindings: [...executable.dataBindings, mutation.binding],
        };
        break;
      case "disconnect_binding":
        if (!executable.dataBindings.some((binding) => binding.id === mutation.bindingId)) {
          throw new WorkflowDraftMutationError(
            `Unknown workflow data binding: ${mutation.bindingId}`,
          );
        }
        executable = {
          ...executable,
          dataBindings: executable.dataBindings.filter(
            (binding) => binding.id !== mutation.bindingId,
          ),
        };
        break;
      case "replace_triggers":
        executable = { ...executable, triggers: [...mutation.triggers] };
        break;
      case "replace_policies":
        executable = { ...executable, policies: mutation.policies };
        break;
      case "move_step":
        requireStep(executable, mutation.stepId);
        assertFinitePosition(mutation.x, mutation.y);
        layout = {
          ...layout,
          steps: upsertById(layout.steps, "stepId", {
            ...(layout.steps.find((item) => item.stepId === mutation.stepId) ?? {
              stepId: mutation.stepId,
            }),
            x: mutation.x,
            y: mutation.y,
          }),
        };
        break;
      case "set_step_collapsed": {
        requireStep(executable, mutation.stepId);
        const current = layout.steps.find((item) => item.stepId === mutation.stepId);
        if (!current) {
          throw new WorkflowDraftMutationError(
            `Workflow step has no layout position: ${mutation.stepId}`,
          );
        }
        layout = {
          ...layout,
          steps: upsertById(layout.steps, "stepId", {
            ...current,
            collapsed: mutation.collapsed,
          }),
        };
        break;
      }
      case "upsert_layout_group":
        layout = {
          ...layout,
          groups: upsertById(layout.groups, "id", mutation.group),
        };
        break;
      case "remove_layout_group":
        if (!layout.groups.some((group) => group.id === mutation.groupId)) {
          throw new WorkflowDraftMutationError(
            `Unknown workflow layout group: ${mutation.groupId}`,
          );
        }
        layout = {
          ...layout,
          groups: layout.groups.filter((group) => group.id !== mutation.groupId),
        };
        break;
    }
  }
  return { executable, layout };
}

export function applyWorkflowDraftMutationBatch(
  draft: { executable: WorkflowAuthoredExecutableDocument; layout: WorkflowLayout },
  mutations: readonly WorkflowDraftMutation[],
  context: WorkflowDraftMutationContext,
): WorkflowDraftMutationBatchResult {
  const content = applyWorkflowDraftMutations(draft, mutations, context);
  const changes: WorkflowDraftChange[] = [];
  for (const mutation of mutations) {
    changes.push(structuredClone(mutation));
    if (mutation.type === "upgrade_document_schema" && mutation.targetVersion === 4) {
      if (draft.executable.documentSchemaVersion !== 3) {
        throw new WorkflowDraftMutationError(
          `Workflow schema ${draft.executable.documentSchemaVersion} cannot upgrade to 4.`,
        );
      }
      changes.push({
        type: "document_schema_upgrade_audit",
        audit: upgradeWorkflowDraftDocumentToV4(draft.executable, context).audit,
      });
    }
  }
  return { ...content, changes };
}

function upgradeWorkflowDraftDocumentToV4(
  executable: WorkflowExecutableDocument,
  context: WorkflowDraftMutationContext,
) {
  try {
    return upgradeWorkflowDocumentV3ToV4({
      executable,
      upgradedBy: context.actor,
      upgradedAt: context.at,
    });
  } catch (error) {
    if (error instanceof WorkflowBranchJoinContractError) {
      throw new WorkflowDraftMutationError(error.message);
    }
    throw error;
  }
}

function applyWorkflowV5Mutations(
  draft: { executable: WorkflowExecutableDocumentV5; layout: WorkflowLayout },
  mutations: readonly WorkflowDraftMutation[],
): { executable: WorkflowExecutableDocumentV5; layout: WorkflowLayout } {
  let executable = structuredClone(draft.executable);
  let layout = structuredClone(draft.layout);
  for (const mutation of mutations) {
    if (mutation.type === "upgrade_document_schema")
      throw new WorkflowDraftMutationError("A schema-v5 draft cannot be upgraded again.");
    if (mutation.type === "replace_script_checks") {
      executable.scriptChecks = structuredClone(mutation.checks);
      continue;
    }
    if (mutation.type === "upsert_local_handler") {
      const handlers = executable.localHandlers ?? [];
      executable.localHandlers = handlers.some((handler) => handler.id === mutation.handler.id)
        ? handlers.map((handler) =>
            handler.id === mutation.handler.id ? structuredClone(mutation.handler) : handler,
          )
        : [...handlers, structuredClone(mutation.handler)];
      continue;
    }
    if (mutation.type === "remove_local_handler") {
      if (
        executable.steps.some(
          (step) =>
            step.kind === "event_loop" &&
            step.handlers.some(
              (handler) =>
                "kind" in handler.target &&
                handler.target.kind === "local" &&
                handler.target.id === mutation.handlerId,
            ),
        )
      )
        throw new WorkflowDraftMutationError("Disconnect the local handler before removing it.");
      if (!executable.localHandlers?.some((handler) => handler.id === mutation.handlerId))
        throw new WorkflowDraftMutationError("Unknown local handler.");
      executable.localHandlers = executable.localHandlers.filter(
        (handler) => handler.id !== mutation.handlerId,
      );
      continue;
    }
    if (mutation.type === "replace_primitives") {
      executable = { ...executable, primitives: structuredClone(mutation.primitives) };
      continue;
    }
    if (mutation.type === "add_step_v5" || mutation.type === "replace_step_v5") {
      if (mutation.type === "add_step_v5") {
        if (executable.steps.some((step) => step.id === mutation.step.id))
          throw new WorkflowDraftMutationError(`Workflow step already exists: ${mutation.step.id}`);
        executable = {
          ...executable,
          steps: [...executable.steps, structuredClone(mutation.step)],
        };
      } else {
        requireStep(executable, mutation.stepId);
        if (mutation.step.id !== mutation.stepId)
          throw new WorkflowDraftMutationError("Replacing a step cannot change its stable id.");
        executable = {
          ...executable,
          steps: executable.steps.map((step) =>
            step.id === mutation.stepId ? structuredClone(mutation.step) : step,
          ),
        };
      }
      continue;
    }
    const updated = applyWorkflowV4Mutations(
      { executable: workflowV5GraphProjection(executable), layout },
      [mutation],
    );
    const originals = new Map(executable.steps.map((step) => [step.id, step]));
    executable = {
      ...updated.executable,
      documentSchemaVersion: 5,
      primitives: executable.primitives,
      ...(executable.localHandlers ? { localHandlers: executable.localHandlers } : {}),
      ...(executable.scriptChecks ? { scriptChecks: executable.scriptChecks } : {}),
      steps: updated.executable.steps.map((step) => {
        const original = originals.get(step.id);
        if (
          !original ||
          (original.kind !== "script" && original.kind !== "event_loop") ||
          (mutation.type === "replace_step_v4" && mutation.stepId === step.id)
        )
          return step;
        return { ...original, dependsOn: step.dependsOn, dependencyJoin: step.dependencyJoin };
      }),
    };
    layout = updated.layout;
  }
  return { executable, layout };
}

function applyWorkflowV4Mutations(
  draft: { executable: WorkflowExecutableDocumentV4; layout: WorkflowLayout },
  mutations: readonly WorkflowDraftMutation[],
): { executable: WorkflowExecutableDocumentV4; layout: WorkflowLayout } {
  let executable = structuredClone(draft.executable);
  let layout = structuredClone(draft.layout);
  for (const mutation of mutations) {
    switch (mutation.type) {
      case "upgrade_document_schema":
        throw new WorkflowDraftMutationError("A schema-v4 draft cannot be upgraded again.");
      case "add_step":
      case "replace_step":
      case "connect_dependency":
      case "connect_binding":
        throw new WorkflowDraftMutationError(
          `Legacy mutation ${mutation.type} cannot edit a schema-v4 draft.`,
        );
      case "add_step_v4":
        if (executable.steps.some((step) => step.id === mutation.step.id)) {
          throw new WorkflowDraftMutationError(`Workflow step already exists: ${mutation.step.id}`);
        }
        executable = { ...executable, steps: [...executable.steps, mutation.step] };
        break;
      case "remove_step": {
        requireStep(executable, mutation.stepId);
        executable = {
          ...executable,
          steps: executable.steps
            .filter((step) => step.id !== mutation.stepId)
            .map((step) => ({
              ...step,
              dependsOn: step.dependsOn.filter(
                (dependency) =>
                  dependency.stepId !== mutation.stepId &&
                  !workflowAvailabilityReferencesStep(dependency.availability, mutation.stepId),
              ),
              dependencyJoin:
                step.dependencyJoin.kind === "selected"
                  ? {
                      ...step.dependencyJoin,
                      routes: step.dependencyJoin.routes.map((route) => ({
                        ...route,
                        predecessorStepIds: route.predecessorStepIds.filter(
                          (stepId) => stepId !== mutation.stepId,
                        ),
                      })),
                    }
                  : step.dependencyJoin,
            })) as WorkflowExecutableStepV4[],
          dataBindings: executable.dataBindings.filter(
            (binding) => !workflowV4BindingReferencesStep(binding, mutation.stepId),
          ),
        };
        layout = {
          steps: layout.steps.filter((item) => item.stepId !== mutation.stepId),
          groups: layout.groups.map((group) => ({
            ...group,
            stepIds: group.stepIds.filter((id) => id !== mutation.stepId),
          })),
        };
        break;
      }
      case "replace_step_v4":
        requireStep(executable, mutation.stepId);
        if (mutation.step.id !== mutation.stepId) {
          throw new WorkflowDraftMutationError("Replacing a step cannot change its stable id.");
        }
        executable = {
          ...executable,
          steps: executable.steps.map((step) =>
            step.id === mutation.stepId ? mutation.step : step,
          ),
        };
        break;
      case "connect_dependency_v4":
        requireStep(executable, mutation.stepId);
        requireStep(executable, mutation.dependency.stepId);
        if (mutation.stepId === mutation.dependency.stepId) {
          throw new WorkflowDraftMutationError("A workflow step cannot depend on itself.");
        }
        if (
          executable.steps
            .find((step) => step.id === mutation.stepId)
            ?.dependsOn.some((dependency) => dependency.stepId === mutation.dependency.stepId)
        ) {
          throw new WorkflowDraftMutationError(
            `Workflow dependency already exists: ${mutation.stepId} -> ${mutation.dependency.stepId}`,
          );
        }
        executable = {
          ...executable,
          steps: executable.steps.map((step) =>
            step.id === mutation.stepId
              ? { ...step, dependsOn: [...step.dependsOn, mutation.dependency] }
              : step,
          ) as WorkflowExecutableStepV4[],
        };
        break;
      case "disconnect_dependency": {
        requireStep(executable, mutation.stepId);
        const step = executable.steps.find((candidate) => candidate.id === mutation.stepId);
        if (!step?.dependsOn.some((dependency) => dependency.stepId === mutation.dependsOnStepId)) {
          throw new WorkflowDraftMutationError(
            `Workflow dependency does not exist: ${mutation.stepId} -> ${mutation.dependsOnStepId}`,
          );
        }
        executable = {
          ...executable,
          steps: executable.steps.map((candidate) =>
            candidate.id === mutation.stepId
              ? {
                  ...candidate,
                  dependsOn: candidate.dependsOn.filter(
                    (dependency) => dependency.stepId !== mutation.dependsOnStepId,
                  ),
                  dependencyJoin:
                    candidate.dependencyJoin.kind === "selected"
                      ? {
                          ...candidate.dependencyJoin,
                          routes: candidate.dependencyJoin.routes.map((route) => ({
                            ...route,
                            predecessorStepIds: route.predecessorStepIds.filter(
                              (stepId) => stepId !== mutation.dependsOnStepId,
                            ),
                          })),
                        }
                      : candidate.dependencyJoin,
                }
              : candidate,
          ) as WorkflowExecutableStepV4[],
        };
        break;
      }
      case "set_dependency_join_v4":
        requireStep(executable, mutation.stepId);
        executable = {
          ...executable,
          steps: executable.steps.map((step) =>
            step.id === mutation.stepId ? { ...step, dependencyJoin: mutation.join } : step,
          ) as WorkflowExecutableStepV4[],
        };
        break;
      case "connect_binding_v4":
        if (executable.dataBindings.some((binding) => binding.id === mutation.binding.id)) {
          throw new WorkflowDraftMutationError(
            `Workflow data binding already exists: ${mutation.binding.id}`,
          );
        }
        executable = {
          ...executable,
          dataBindings: [...executable.dataBindings, mutation.binding],
        };
        break;
      case "disconnect_binding":
        if (!executable.dataBindings.some((binding) => binding.id === mutation.bindingId)) {
          throw new WorkflowDraftMutationError(
            `Unknown workflow data binding: ${mutation.bindingId}`,
          );
        }
        executable = {
          ...executable,
          dataBindings: executable.dataBindings.filter(
            (binding) => binding.id !== mutation.bindingId,
          ),
        };
        break;
      case "replace_triggers":
        executable = { ...executable, triggers: [...mutation.triggers] };
        break;
      case "replace_policies":
        executable = { ...executable, policies: mutation.policies };
        break;
      case "move_step":
        requireStep(executable, mutation.stepId);
        assertFinitePosition(mutation.x, mutation.y);
        layout = {
          ...layout,
          steps: upsertById(layout.steps, "stepId", {
            ...(layout.steps.find((item) => item.stepId === mutation.stepId) ?? {
              stepId: mutation.stepId,
            }),
            x: mutation.x,
            y: mutation.y,
          }),
        };
        break;
      case "set_step_collapsed": {
        requireStep(executable, mutation.stepId);
        const current = layout.steps.find((item) => item.stepId === mutation.stepId);
        if (!current) {
          throw new WorkflowDraftMutationError(
            `Workflow step has no layout position: ${mutation.stepId}`,
          );
        }
        layout = {
          ...layout,
          steps: upsertById(layout.steps, "stepId", {
            ...current,
            collapsed: mutation.collapsed,
          }),
        };
        break;
      }
      case "upsert_layout_group":
        layout = {
          ...layout,
          groups: upsertById(layout.groups, "id", mutation.group),
        };
        break;
      case "remove_layout_group":
        if (!layout.groups.some((group) => group.id === mutation.groupId)) {
          throw new WorkflowDraftMutationError(
            `Unknown workflow layout group: ${mutation.groupId}`,
          );
        }
        layout = {
          ...layout,
          groups: layout.groups.filter((group) => group.id !== mutation.groupId),
        };
        break;
    }
  }
  return { executable, layout };
}

function workflowAvailabilityReferencesStep(
  availability: WorkflowDependencyEdgeV4["availability"],
  stepId: string,
): boolean {
  return (
    availability.kind !== "always" &&
    (availability.stepId === stepId ||
      (availability.kind === "join_predecessor_selected" &&
        availability.predecessorStepId === stepId))
  );
}

function workflowV4BindingReferencesStep(binding: WorkflowDataBindingV4, stepId: string): boolean {
  return (
    (binding.source.kind === "step_output" &&
      (binding.source.stepId === stepId ||
        ("availability" in binding &&
          workflowAvailabilityReferencesStep(binding.availability, stepId)))) ||
    (binding.target.kind === "step_input" && binding.target.stepId === stepId)
  );
}

export function validateWorkflowDraft(
  draft: { executable: WorkflowAuthoredExecutableDocument; layout: WorkflowLayout },
  options: WorkflowDraftValidationOptions = {},
): WorkflowValidationIssue[] {
  if (draft.executable.documentSchemaVersion === 5) {
    return [
      ...validateWorkflowDraftV4(
        { executable: workflowV5GraphProjection(draft.executable), layout: draft.layout },
        options,
      ).filter((issue) => issue.code !== "workflow_schema_v4_runtime_unavailable"),
      ...validateWorkflowPrimitiveDocument(draft.executable),
      ...(WORKFLOW_PRIMITIVES_PUBLIC_ACTIVATION_SUPPORTED
        ? []
        : [
            {
              code: "workflow_schema_v5_runtime_unavailable",
              severity: "error" as const,
              path: "executable.documentSchemaVersion",
              message:
                "Schema-v5 activation is gated until the complete primitives runtime passes provider-backed acceptance.",
            },
          ]),
    ];
  }
  if (draft.executable.documentSchemaVersion === 4) {
    return validateWorkflowDraftV4(
      {
        executable: draft.executable as WorkflowExecutableDocumentV4,
        layout: draft.layout,
      },
      options,
    );
  }
  const issues: WorkflowValidationIssue[] = [];
  const add = (
    code: string,
    message: string,
    path: string,
    severity: WorkflowValidationIssue["severity"] = "error",
  ) => issues.push({ code, message, path, severity });
  const { executable, layout } = draft;
  if (!WORKFLOW_DOCUMENT_SCHEMA_VERSIONS.includes(executable.documentSchemaVersion)) {
    add(
      "unsupported_schema_version",
      `Unsupported workflow document schema version: ${String(executable.documentSchemaVersion)}`,
      "executable.documentSchemaVersion",
    );
  }
  if (executable.documentSchemaVersion === 3 && !options.controlRuntimeSupported) {
    add(
      "workflow_control_runtime_unsupported",
      "This daemon has not enabled schema-v3 control-step execution.",
      "executable.documentSchemaVersion",
    );
  }
  if (!executable.title.trim())
    add("title_required", "Workflow title is required.", "executable.title");
  if (
    executable.documentSchemaVersion === 1 &&
    (executable.triggers.length !== 1 || executable.triggers[0]?.kind !== "manual")
  ) {
    add(
      "manual_trigger_required",
      "Schema-v1 workflows require exactly one manual trigger.",
      "executable.triggers",
    );
  }
  if (executable.documentSchemaVersion === 2 || executable.documentSchemaVersion === 3) {
    const schemaLabel = `Schema-v${executable.documentSchemaVersion}`;
    const manualTriggers = executable.triggers.filter((trigger) => trigger.kind === "manual");
    if (manualTriggers.length > 1) {
      add(
        "ambiguous_manual_trigger",
        `${schemaLabel} workflows may declare at most one manual trigger.`,
        "executable.triggers",
      );
    }
    if (executable.triggers.length === 0) {
      add(
        "trigger_required",
        `${schemaLabel} workflows require at least one trigger.`,
        "executable.triggers",
      );
    }
    for (const [index, trigger] of executable.triggers.entries()) {
      if (trigger.kind !== "external_event") continue;
      const path = `executable.triggers.${index}`;
      validateCapabilityReference(trigger.eventContract, `${path}.eventContract`, add);
      if (!trigger.integrationId.trim()) {
        add(
          "invalid_trigger_integration",
          "External triggers require an integration id.",
          `${path}.integrationId`,
        );
      }
      if (
        !trigger.runtimePolicy.profile.id.trim() ||
        trigger.runtimePolicy.profile.version <= 0 ||
        !Number.isInteger(trigger.runtimePolicy.profile.version)
      ) {
        add(
          "invalid_profile_version",
          "Runtime profile version must be positive.",
          `${path}.runtimePolicy.profile.version`,
        );
      }
      if (
        trigger.runtimePolicy.context.kind === "fixed" &&
        !trigger.runtimePolicy.context.contextId.trim()
      ) {
        add(
          "invalid_trigger_context",
          "Fixed trigger runtime context requires a context id.",
          `${path}.runtimePolicy.context.contextId`,
        );
      }
      if (
        !Number.isInteger(trigger.lateDelivery.maxAgeMs) ||
        trigger.lateDelivery.maxAgeMs <= 0 ||
        trigger.lateDelivery.maxAgeMs > 365 * 24 * 60 * 60 * 1_000
      ) {
        add(
          "invalid_late_delivery_policy",
          "Late-delivery maximum age must be a positive integer no greater than one year.",
          `${path}.lateDelivery.maxAgeMs`,
        );
      }
      for (const [predicateIndex, predicate] of trigger.predicates.entries()) {
        if (
          !predicate.fieldId.trim() ||
          (predicate.operator === "in" && predicate.values.length === 0)
        ) {
          add(
            "invalid_trigger_predicate",
            "External trigger predicates require a field and at least one comparison value.",
            `${path}.predicates.${predicateIndex}`,
          );
        }
      }
      const inputIds = new Set<string>();
      for (const [bindingIndex, binding] of trigger.inputBindings.entries()) {
        if (!binding.fieldId.trim() || !binding.inputId.trim()) {
          add(
            "invalid_trigger_input_binding",
            "External trigger input bindings require event-field and workflow-input ids.",
            `${path}.inputBindings.${bindingIndex}`,
          );
        }
        if (inputIds.has(binding.inputId)) {
          add(
            "duplicate_trigger_input_binding",
            `Workflow input ${binding.inputId} is bound more than once.`,
            `${path}.inputBindings.${bindingIndex}`,
          );
        }
        inputIds.add(binding.inputId);
        if (!executable.inputs.some((input) => input.id === binding.inputId)) {
          add(
            "unknown_trigger_input",
            `Trigger binds unknown workflow input ${binding.inputId}.`,
            `${path}.inputBindings.${bindingIndex}.inputId`,
          );
        }
      }
      for (const input of executable.inputs.filter((candidate) => candidate.required)) {
        if (!inputIds.has(input.id)) {
          add(
            "required_trigger_input_unbound",
            `Required workflow input ${input.id} is not bound by trigger ${trigger.id}.`,
            `${path}.inputBindings`,
          );
        }
      }
    }
  }
  if (executable.steps.length === 0) {
    add("step_required", "At least one workflow step is required.", "executable.steps");
  }
  validateUniqueIds(executable.triggers, "trigger", "executable.triggers", add);
  validateUniqueIds(executable.inputs, "input", "executable.inputs", add);
  validateUniqueIds(executable.outputs, "output", "executable.outputs", add);
  validateUniqueIds(executable.steps, "step", "executable.steps", add);
  validateUniqueIds(executable.dataBindings, "data binding", "executable.dataBindings", add);
  for (const [index, port] of executable.inputs.entries()) {
    addSchemaIssues(port.schema, `executable.inputs.${index}.schema`, add);
  }
  for (const [index, port] of executable.outputs.entries()) {
    addSchemaIssues(port.schema, `executable.outputs.${index}.schema`, add);
  }
  const steps = new Map(executable.steps.map((step) => [step.id, step]));
  for (const [index, step] of executable.steps.entries()) {
    const path = `executable.steps.${index}`;
    if (!step.title.trim()) add("step_title_required", "Step title is required.", `${path}.title`);
    if (step.dependencyJoin !== "all") {
      add(
        "unsupported_join",
        "Schema-v1 workflow dependencies require an explicit all-join.",
        `${path}.dependencyJoin`,
      );
    }
    if (new Set(step.dependsOn).size !== step.dependsOn.length) {
      add(
        "duplicate_dependency",
        `Step ${step.id} has duplicate dependencies.`,
        `${path}.dependsOn`,
      );
    }
    for (const dependency of step.dependsOn) {
      if (dependency === step.id) {
        add("self_dependency", `Step ${step.id} cannot depend on itself.`, `${path}.dependsOn`);
      } else if (!steps.has(dependency)) {
        add(
          "unknown_dependency",
          `Step ${step.id} depends on unknown step ${dependency}.`,
          `${path}.dependsOn`,
        );
      }
    }
    validateUniqueIds(step.inputPorts, "input port", `${path}.inputPorts`, add);
    validateUniqueIds(step.outputPorts, "output port", `${path}.outputPorts`, add);
    for (const [portIndex, port] of step.inputPorts.entries()) {
      addSchemaIssues(port.schema, `${path}.inputPorts.${portIndex}.schema`, add);
    }
    for (const [portIndex, port] of step.outputPorts.entries()) {
      addSchemaIssues(port.schema, `${path}.outputPorts.${portIndex}.schema`, add);
    }
    if (step.kind === "action") {
      validateCapabilityReference(step.capability, `${path}.capability`, add);
    }
    if (step.kind === "agent") {
      if (!step.objective.trim()) {
        add("agent_objective_required", "Agent objective is required.", `${path}.objective`);
      }
      if (!step.execution.profileId.trim()) {
        add(
          "agent_profile_required",
          "Agent profile selection is required.",
          `${path}.execution.profileId`,
        );
      }
      if (step.execution.profile) {
        if (
          !step.execution.profile.id.trim() ||
          !Number.isSafeInteger(step.execution.profile.version) ||
          step.execution.profile.version < 1
        ) {
          add(
            "agent_profile_reference_invalid",
            "Agent profile reference requires an id and positive integer version.",
            `${path}.execution.profile`,
          );
        } else if (step.execution.profile.id !== step.execution.profileId) {
          add(
            "agent_profile_identity_mismatch",
            "Agent profile id must match the structured profile reference.",
            `${path}.execution.profile`,
          );
        }
      }
      validateUniqueCapabilityReferences(
        step.execution.capabilityReferences,
        `${path}.execution.capabilityReferences`,
        add,
      );
      validatePinnedAssetReferences(
        step.execution.skillReferences,
        "skill",
        `${path}.execution.skillReferences`,
        add,
      );
      validatePinnedAssetReferences(
        step.execution.mcpReferences,
        "MCP",
        `${path}.execution.mcpReferences`,
        add,
      );
      validatePositiveLimit(
        step.execution.limits.timeoutMs,
        `${path}.execution.limits.timeoutMs`,
        add,
      );
      validatePositiveLimit(
        step.execution.limits.maxInputTokens,
        `${path}.execution.limits.maxInputTokens`,
        add,
      );
      validatePositiveLimit(
        step.execution.limits.maxOutputTokens,
        `${path}.execution.limits.maxOutputTokens`,
        add,
      );
      validatePositiveLimit(
        step.execution.limits.maxCostUsd,
        `${path}.execution.limits.maxCostUsd`,
        add,
      );
      if (step.execution.resultContract.outputSchema) {
        addSchemaIssues(
          step.execution.resultContract.outputSchema,
          `${path}.execution.resultContract.outputSchema`,
          add,
        );
      }
    }
    if (step.kind === "decision") {
      addSchemaIssues(step.inputSchema, `${path}.inputSchema`, add);
      validateUniqueIds(step.outcomes, "decision outcome", `${path}.outcomes`, add);
      for (const response of ["approve", "deny", "cancel"] as const) {
        if (!step.outcomes.some((outcome) => outcome.response === response)) {
          add(
            "decision_outcome_required",
            `Structured decision requires a ${response} outcome.`,
            `${path}.outcomes`,
          );
        }
      }
    }
    if (
      executable.documentSchemaVersion !== 3 &&
      (step.kind === "invoke" || step.kind === "repeat" || step.kind === "external_wait")
    ) {
      add(
        "control_step_requires_schema_v3",
        `Control step ${step.kind} requires workflow document schema v3.`,
        `${path}.kind`,
      );
    }
    if (step.kind === "invoke" || step.kind === "repeat") {
      validateWorkflowVersionReference(step.target, `${path}.target`, add);
      validateUniqueMappingTargets(
        step.outputBindings,
        (binding) => binding.stepOutputId,
        "control-step output",
        `${path}.outputBindings`,
        add,
      );
      if (step.kind === "invoke") {
        validateUniqueMappingTargets(
          step.inputBindings,
          (binding) => binding.workflowInputId,
          "child workflow input",
          `${path}.inputBindings`,
          add,
        );
      } else {
        validateUniqueMappingTargets(
          step.inputBindings,
          (binding) => binding.workflowInputId,
          "child workflow input",
          `${path}.inputBindings`,
          add,
        );
        if (!Number.isSafeInteger(step.maxIterations) || step.maxIterations < 1) {
          add(
            "repeat_bound_invalid",
            "Repeat maxIterations must be a positive safe integer.",
            `${path}.maxIterations`,
          );
        }
        validatePositiveControlTimeout(step.timeoutMs, `${path}.timeoutMs`, add);
      }
    }
    if (step.kind === "external_wait") {
      validateCapabilityReference(step.eventContract, `${path}.eventContract`, add);
      if (!step.integrationId.trim()) {
        add(
          "invalid_wait_integration",
          "External waits require an integration id.",
          `${path}.integrationId`,
        );
      }
      validatePositiveControlTimeout(step.timeoutMs, `${path}.timeoutMs`, add);
      validateUniqueMappingTargets(
        step.outputBindings,
        (binding) => binding.stepOutputId,
        "wait output",
        `${path}.outputBindings`,
        add,
      );
      if (step.causality.kind === "dependency_completed") {
        const ancestors = workflowTransitiveDependencies(executable, step.id);
        if (!ancestors.has(step.causality.stepId)) {
          add(
            "wait_anchor_not_ancestor",
            "A dependency-completed wait anchor must be an effective ancestor of the wait step.",
            `${path}.causality.stepId`,
          );
        }
      }
    }
    const condition = step.condition;
    if (condition?.kind === "input_equals") {
      if (!executable.inputs.some((input) => input.id === condition.inputId)) {
        add(
          "unknown_condition_input",
          `Condition references unknown workflow input ${condition.inputId}.`,
          `${path}.condition`,
        );
      }
    } else if (condition?.kind === "step_output_equals") {
      const conditionSource = steps.get(condition.stepId);
      if (!conditionSource) {
        add(
          "unknown_condition_step",
          `Condition references unknown step ${condition.stepId}.`,
          `${path}.condition`,
        );
      } else if (!conditionSource.outputPorts.some((port) => port.id === condition.outputId)) {
        add(
          "unknown_condition_output",
          `Condition references unknown output ${condition.outputId}.`,
          `${path}.condition`,
        );
      }
    }
  }
  if (hasDependencyCycle(workflowEffectiveDependencies(executable))) {
    add(
      "dependency_cycle",
      "Workflow ordering, data, and condition dependencies must form one acyclic graph.",
      "executable.steps",
    );
  }
  for (const [index, binding] of executable.dataBindings.entries()) {
    const path = `executable.dataBindings.${index}`;
    const source = bindingSourcePort(executable, steps, binding.source);
    const target = bindingTargetPort(executable, steps, binding.target);
    if (!source) add("unknown_binding_source", "Binding source port does not exist.", path);
    if (!target) add("unknown_binding_target", "Binding target port does not exist.", path);
    if (
      source &&
      target &&
      canonicalWorkflowJson(source.schema) !== canonicalWorkflowJson(target.schema)
    ) {
      add("incompatible_binding_schema", "Binding source and target schemas differ.", path);
    }
  }
  const targetKeys = new Set<string>();
  for (const [index, binding] of executable.dataBindings.entries()) {
    const key = bindingTargetKey(binding.target);
    if (targetKeys.has(key)) {
      add(
        "duplicate_binding_target",
        "A workflow input target may have only one binding.",
        `executable.dataBindings.${index}.target`,
      );
    }
    targetKeys.add(key);
  }
  for (const step of executable.steps) {
    for (const port of step.inputPorts.filter((candidate) => candidate.required)) {
      const key = bindingTargetKey({ kind: "step_input", stepId: step.id, inputId: port.id });
      if (!targetKeys.has(key)) {
        add(
          "required_input_unbound",
          `Required input ${step.id}.${port.id} has no data binding.`,
          `executable.steps.${step.id}.inputPorts.${port.id}`,
        );
      }
    }
  }
  for (const output of executable.outputs.filter((candidate) => candidate.required)) {
    const key = bindingTargetKey({ kind: "workflow_output", outputId: output.id });
    if (!targetKeys.has(key)) {
      add(
        "required_output_unbound",
        `Required workflow output ${output.id} has no data binding.`,
        `executable.outputs.${output.id}`,
      );
    }
  }
  if (
    executable.policies.maxRunDurationMs !== undefined &&
    (!Number.isFinite(executable.policies.maxRunDurationMs) ||
      executable.policies.maxRunDurationMs <= 0)
  ) {
    add(
      "invalid_run_duration",
      "Run duration must be a positive finite number.",
      "executable.policies.maxRunDurationMs",
    );
  }
  const retry = executable.policies.defaultRetry;
  if (
    retry &&
    (!Number.isFinite(retry.maxAttempts) ||
      !Number.isInteger(retry.maxAttempts) ||
      retry.maxAttempts <= 0)
  ) {
    add(
      "invalid_retry_attempts",
      "Retry attempts must be a positive finite integer.",
      "executable.policies.defaultRetry.maxAttempts",
    );
  }
  if (retry && (!Number.isFinite(retry.backoffMs) || retry.backoffMs < 0)) {
    add(
      "invalid_retry_backoff",
      "Retry backoff must be a non-negative finite number.",
      "executable.policies.defaultRetry.backoffMs",
    );
  }
  const layoutStepIds = new Set<string>();
  for (const [index, item] of layout.steps.entries()) {
    if (layoutStepIds.has(item.stepId)) {
      add(
        "duplicate_id",
        `Duplicate step layout id: ${item.stepId}.`,
        `layout.steps.${index}.stepId`,
      );
    }
    layoutStepIds.add(item.stepId);
  }
  validateUniqueIds(layout.groups, "layout group", "layout.groups", add);
  for (const [index, item] of layout.steps.entries()) {
    if (!steps.has(item.stepId)) {
      add(
        "orphan_step_layout",
        `Layout references unknown step ${item.stepId}.`,
        `layout.steps.${index}`,
        "warning",
      );
    }
    if (!Number.isFinite(item.x) || !Number.isFinite(item.y)) {
      add(
        "invalid_step_position",
        `Layout position for ${item.stepId} must be finite.`,
        `layout.steps.${index}`,
      );
    }
  }
  for (const [index, group] of layout.groups.entries()) {
    for (const stepId of group.stepIds) {
      if (!steps.has(stepId)) {
        add(
          "orphan_group_member",
          `Group ${group.id} references unknown step ${stepId}.`,
          `layout.groups.${index}`,
          "warning",
        );
      }
    }
  }
  return issues;
}

function validateWorkflowDraftV4(
  draft: {
    executable: WorkflowExecutableDocumentV4;
    layout: WorkflowLayout;
  },
  options: WorkflowDraftValidationOptions,
): WorkflowValidationIssue[] {
  const compatibilityDocument: WorkflowExecutableDocument = {
    ...structuredClone(draft.executable),
    documentSchemaVersion: 3,
    steps: draft.executable.steps.map((step): WorkflowAuthoringStep => {
      if (step.kind === "branch") {
        return {
          id: step.id,
          kind: "action",
          title: step.title,
          dependsOn: step.dependsOn.map((dependency) => dependency.stepId),
          dependencyJoin: "all",
          inputPorts: [],
          outputPorts: [],
          capability: { capabilityId: "workflow.internal.branch", version: 1 },
        };
      }
      const { dependsOn, dependencyJoin: _dependencyJoin, ...definition } = step;
      return {
        ...structuredClone(definition),
        dependsOn: dependsOn.map((dependency) => dependency.stepId),
        dependencyJoin: "all",
      } as WorkflowAuthoringStep;
    }),
    dataBindings: draft.executable.dataBindings.map(
      (binding): WorkflowDataBinding => ({
        id: binding.id,
        source: structuredClone(binding.source),
        target: structuredClone(binding.target),
      }),
    ),
  };
  const issues = validateWorkflowDraft(
    { executable: compatibilityDocument, layout: draft.layout },
    { controlRuntimeSupported: true },
  ).filter(
    (issue) =>
      // Multiple guarded producers may target one v4 input when the contract proves
      // that exactly one is selected on every reachable path.
      issue.code !== "duplicate_binding_target",
  );
  issues.push(
    ...validateWorkflowBranchJoinContract(draft.executable).map((issue) => ({
      ...issue,
      path: `executable.${issue.path}`,
      severity: "error" as const,
    })),
  );
  const activation = workflowV4PublicActivationDecision(
    draft.executable,
    Boolean(options.branchJoinRuntimeSupported && options.controlRuntimeSupported),
  );
  if (!activation.allowed) {
    issues.push({
      code: activation.code,
      message: activation.message,
      path: "executable.documentSchemaVersion",
      severity: "error",
    });
  }
  return issues;
}

function addSchemaIssues(
  schema: Record<string, unknown>,
  path: string,
  add: (code: string, message: string, path: string, severity?: "error" | "warning") => void,
) {
  for (const issue of validateWorkflowJsonSchemaDefinition(schema, path)) {
    add("unsupported_json_schema", issue.message, issue.path);
  }
}

function bindingSourcePort(
  executable: WorkflowExecutableDocument,
  steps: ReadonlyMap<string, WorkflowAuthoringStep>,
  source: WorkflowBindingSource,
) {
  if (source.kind === "workflow_input") {
    return executable.inputs.find((port) => port.id === source.inputId);
  }
  return steps.get(source.stepId)?.outputPorts.find((port) => port.id === source.outputId);
}

function bindingTargetPort(
  executable: WorkflowExecutableDocument,
  steps: ReadonlyMap<string, WorkflowAuthoringStep>,
  target: WorkflowBindingTarget,
) {
  if (target.kind === "workflow_output") {
    return executable.outputs.find((port) => port.id === target.outputId);
  }
  return steps.get(target.stepId)?.inputPorts.find((port) => port.id === target.inputId);
}

function bindingTargetKey(target: WorkflowBindingTarget) {
  return target.kind === "workflow_output"
    ? `workflow_output:${target.outputId}`
    : `step_input:${target.stepId}:${target.inputId}`;
}

export function workflowExecutableDigest(executable: WorkflowAuthoredExecutableDocument): string {
  return workflowCanonicalDigest(executable);
}

/** Stable digest helper for other immutable workflow snapshots. */
export function workflowCanonicalDigest(value: unknown): string {
  const text = canonicalWorkflowJson(value);
  const mask = 0xffffffffffffffffn;
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash ^ BigInt(text.charCodeAt(index))) * 0x100000001b3n) & mask;
  }
  return `fnv1a64:${hash.toString(16).padStart(16, "0")}`;
}

function assertStepSupportedBySchema(
  version: WorkflowDocumentSchemaVersion,
  step: WorkflowAuthoringStep,
) {
  if (
    version !== 3 &&
    (step.kind === "invoke" || step.kind === "repeat" || step.kind === "external_wait")
  ) {
    throw new WorkflowDraftMutationError(
      `Control step ${step.kind} requires an explicit schema-v3 upgrade.`,
    );
  }
}

function requireStep(executable: WorkflowAuthoredExecutableDocument, stepId: string) {
  if (!executable.steps.some((step) => step.id === stepId)) {
    throw new WorkflowDraftMutationError(`Unknown workflow step: ${stepId}`);
  }
}

function bindingTouchesStep(binding: WorkflowDataBinding, stepId: string) {
  return (
    (binding.source.kind === "step_output" && binding.source.stepId === stepId) ||
    (binding.target.kind === "step_input" && binding.target.stepId === stepId)
  );
}

function updateDependency(
  executable: WorkflowExecutableDocument,
  stepId: string,
  dependencyId: string,
  connect: boolean,
): WorkflowExecutableDocument {
  requireStep(executable, stepId);
  requireStep(executable, dependencyId);
  if (stepId === dependencyId) {
    throw new WorkflowDraftMutationError("A workflow step cannot depend on itself.");
  }
  return {
    ...executable,
    steps: executable.steps.map((step) => {
      if (step.id !== stepId) return step;
      const contains = step.dependsOn.includes(dependencyId);
      if (connect && contains) return step;
      if (!connect && !contains) {
        throw new WorkflowDraftMutationError(
          `Workflow dependency does not exist: ${stepId} -> ${dependencyId}`,
        );
      }
      return {
        ...step,
        dependsOn: connect
          ? [...step.dependsOn, dependencyId]
          : step.dependsOn.filter((id) => id !== dependencyId),
      } as WorkflowAuthoringStep;
    }),
  };
}

function assertFinitePosition(x: number, y: number) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new WorkflowDraftMutationError("Workflow layout positions must be finite numbers.");
  }
}

function upsertById<T, K extends keyof T>(values: readonly T[], key: K, value: T): T[] {
  const index = values.findIndex((candidate) => candidate[key] === value[key]);
  if (index < 0) return [...values, value];
  return values.map((candidate, candidateIndex) => (candidateIndex === index ? value : candidate));
}

function validateUniqueIds<T extends { id: string }>(
  values: readonly T[],
  label: string,
  path: string,
  add: (code: string, message: string, path: string, severity?: "error" | "warning") => void,
) {
  const seen = new Set<string>();
  for (const [index, value] of values.entries()) {
    if (!value.id.trim()) add("id_required", `${label} id is required.`, `${path}.${index}.id`);
    if (seen.has(value.id))
      add("duplicate_id", `Duplicate ${label} id: ${value.id}.`, `${path}.${index}.id`);
    seen.add(value.id);
  }
}

function validateUniqueCapabilityReferences(
  references: readonly WorkflowCapabilityReference[],
  path: string,
  add: (code: string, message: string, path: string, severity?: "error" | "warning") => void,
) {
  const seen = new Set<string>();
  for (const [index, reference] of references.entries()) {
    const key = `${reference.capabilityId}@${reference.version}`;
    validateCapabilityReference(reference, `${path}.${index}`, add);
    if (seen.has(key)) {
      add(
        "duplicate_capability_reference",
        `Duplicate capability reference: ${key}.`,
        `${path}.${index}`,
      );
    }
    seen.add(key);
  }
}

function validatePinnedAssetReferences(
  references: readonly WorkflowAssetReference[],
  label: string,
  path: string,
  add: (code: string, message: string, path: string, severity?: "error" | "warning") => void,
) {
  const seen = new Set<string>();
  for (const [index, reference] of references.entries()) {
    if (!reference.id.trim()) {
      add("asset_id_required", `${label} asset id is required.`, `${path}.${index}.id`);
    }
    if (!reference.version?.trim()) {
      add(
        "asset_version_required",
        `${label} asset requires an exact version.`,
        `${path}.${index}.version`,
      );
    }
    const key = `${reference.id}@${reference.version ?? ""}`;
    if (seen.has(key)) {
      add(
        "duplicate_asset_reference",
        `Duplicate ${label} asset reference: ${key}.`,
        `${path}.${index}`,
      );
    }
    seen.add(key);
  }
}

function validateCapabilityReference(
  reference: WorkflowCapabilityReference,
  path: string,
  add: (code: string, message: string, path: string, severity?: "error" | "warning") => void,
) {
  if (
    !reference.capabilityId.trim() ||
    !Number.isFinite(reference.version) ||
    !Number.isInteger(reference.version) ||
    reference.version < 1
  ) {
    add(
      "invalid_capability_reference",
      "Capability references require an id and a positive finite integer version.",
      path,
    );
  }
}

function validatePositiveLimit(
  value: number | undefined,
  path: string,
  add: (code: string, message: string, path: string, severity?: "error" | "warning") => void,
) {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
    add("invalid_agent_limit", "Agent operating limits must be positive finite numbers.", path);
  }
}

function validatePositiveControlTimeout(
  value: number,
  path: string,
  add: (code: string, message: string, path: string, severity?: "error" | "warning") => void,
) {
  if (!Number.isSafeInteger(value) || value < 1) {
    add("control_timeout_invalid", "Control timeout must be a positive safe integer.", path);
  }
}

function validateWorkflowVersionReference(
  reference: { workflowId: string; version: number; digest: string },
  path: string,
  add: (code: string, message: string, path: string, severity?: "error" | "warning") => void,
) {
  if (
    !reference.workflowId.trim() ||
    !Number.isSafeInteger(reference.version) ||
    reference.version < 1 ||
    !reference.digest.trim()
  ) {
    add(
      "invalid_workflow_version_reference",
      "Workflow version references require an id, positive integer version, and digest.",
      path,
    );
  }
}

function validateUniqueMappingTargets<T>(
  mappings: readonly T[],
  target: (mapping: T) => string,
  label: string,
  path: string,
  add: (code: string, message: string, path: string, severity?: "error" | "warning") => void,
) {
  const seen = new Set<string>();
  for (const [index, mapping] of mappings.entries()) {
    const key = target(mapping);
    if (!key.trim()) add("mapping_target_required", `${label} id is required.`, `${path}.${index}`);
    if (seen.has(key)) {
      add("duplicate_mapping_target", `Duplicate ${label} mapping: ${key}.`, `${path}.${index}`);
    }
    seen.add(key);
  }
}

/**
 * Effective readiness graph used by validation and runtime scheduling. Explicit
 * ordering, incoming step-output data, and step-output conditions all delay a
 * step until their source completes; callers must evaluate their union.
 */
export function workflowEffectiveDependencies(
  executable: WorkflowAuthoredExecutableDocument,
): ReadonlyMap<string, readonly string[]> {
  const known = new Set(executable.steps.map((step) => step.id));
  const dependencies = new Map<string, Set<string>>(
    executable.steps.map((step) => [
      step.id,
      new Set(
        step.dependsOn
          .map((dependency) => (typeof dependency === "string" ? dependency : dependency.stepId))
          .filter((dependency) => known.has(dependency)),
      ),
    ]),
  );
  for (const binding of executable.dataBindings) {
    if (
      binding.source.kind === "step_output" &&
      binding.target.kind === "step_input" &&
      known.has(binding.source.stepId) &&
      known.has(binding.target.stepId)
    ) {
      dependencies.get(binding.target.stepId)?.add(binding.source.stepId);
    }
  }
  for (const step of executable.steps) {
    if (
      "condition" in step &&
      step.condition?.kind === "step_output_equals" &&
      known.has(step.condition.stepId)
    ) {
      dependencies.get(step.id)?.add(step.condition.stepId);
    }
  }
  if (executable.documentSchemaVersion === 4 || executable.documentSchemaVersion === 5) {
    const addGuard = (
      target: string,
      guard: import("./workflow-branch-join-contract").WorkflowAvailabilityGuard,
    ) => {
      if (guard.kind !== "always" && known.has(guard.stepId))
        dependencies.get(target)?.add(guard.stepId);
    };
    for (const step of executable.steps) {
      for (const edge of step.dependsOn) addGuard(step.id, edge.availability);
      if (step.dependencyJoin.kind === "selected")
        dependencies.get(step.id)?.add(step.dependencyJoin.selector.stepId);
      if (step.kind === "branch" && step.source.kind === "step_output")
        dependencies.get(step.id)?.add(step.source.stepId);
    }
    for (const binding of executable.dataBindings) {
      if (
        binding.source.kind === "step_output" &&
        "availability" in binding &&
        binding.target.kind === "step_input"
      )
        addGuard(binding.target.stepId, binding.availability);
    }
  }
  return new Map([...dependencies].map(([stepId, sources]) => [stepId, [...sources]] as const));
}

export function workflowTransitiveDependencies(
  executable: WorkflowAuthoredExecutableDocument,
  stepId: string,
): ReadonlySet<string> {
  const dependencies = workflowEffectiveDependencies(executable);
  const result = new Set<string>();
  const visit = (candidate: string) => {
    for (const dependency of dependencies.get(candidate) ?? []) {
      if (result.has(dependency)) continue;
      result.add(dependency);
      visit(dependency);
    }
  };
  visit(stepId);
  return result;
}

function hasDependencyCycle(dependencies: ReadonlyMap<string, readonly string[]>) {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (stepId: string): boolean => {
    if (visiting.has(stepId)) return true;
    if (visited.has(stepId)) return false;
    visiting.add(stepId);
    for (const dependency of dependencies.get(stepId) ?? []) {
      if (visit(dependency)) return true;
    }
    visiting.delete(stepId);
    visited.add(stepId);
    return false;
  };
  return [...dependencies.keys()].some(visit);
}
