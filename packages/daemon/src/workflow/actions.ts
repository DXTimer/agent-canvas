/**
 * Daemon-facing workflow actions: the layer between the durable kernel and the
 * manual-control HTTP boundary.
 *
 * Two responsibilities, both of which the store deliberately does not own:
 *
 * 1. Authorization. Every mutation calls `assertLocalWritable` BEFORE touching
 *    the store, so a read-only or remote-governed host is refused without a
 *    transaction ever opening. Reads never call it and never write.
 * 2. Translation. Signals and start requests arrive as untrusted JSON, so the
 *    compile-time `WorkflowSignal` union guarantees nothing here; shapes are
 *    validated explicitly and rejected as 400 rather than surfacing as a 500
 *    from deep inside the reducer. `WorkflowStoreError` codes become explicit
 *    HTTP semantics: unknown resources 404, identity/immutability/active-run
 *    conflicts 409.
 */
import { randomUUID } from "node:crypto";
import {
  PR_READINESS_PROCEDURE_ID,
  WORKFLOW_EFFECT_STATUSES,
  WORKFLOW_SIGNAL_DELIVERIES,
  WORKFLOW_SIGNAL_SOURCES,
  WORKFLOW_SIGNAL_TYPES,
  type DeliverWorkflowSignalResponse,
  type ProcedureDefinition,
  type StartWorkflowRunRequest,
  type StartWorkflowRunResponse,
  type WorkflowDefinitionResponse,
  type WorkflowDefinitionsResponse,
  type WorkflowEffectStatus,
  type WorkflowEffectsResponse,
  type WorkflowProcedureDefinitionSummary,
  type WorkflowReplayResponse,
  type WorkflowRunListQuery,
  type WorkflowRunResponse,
  type WorkflowRunsResponse,
  type WorkflowSignal,
  type WorkflowSignalsResponse,
  type WorkflowSubject,
  type WorkflowWorkstreamResponse,
  type WorkflowWorkstreamsResponse,
  type ActivateStandaloneWorkflowRequest,
  type CreateStandaloneWorkflowRequest,
  type MutateStandaloneWorkflowDraftRequest,
  type RollbackStandaloneWorkflowRequest,
  type StandaloneWorkflowResponse,
  type UndoStandaloneWorkflowDraftRequest,
  type WorkflowActor,
  type WorkflowAuthoredDraft,
  type WorkflowValidationIssue,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import {
  DURABLE_WORKFLOW_PROCEDURES,
  WorkflowStoreError,
  type ProcedureDefinitionRecord,
  type WorkflowStore,
} from "./store";

/** Explicit HTTP semantics for every durable-kernel failure mode. */
const STORE_ERROR_STATUS: Record<WorkflowStoreError["code"], number> = {
  run_unknown: 404,
  definition_unknown: 404,
  definition_conflict: 409,
  draft_conflict: 409,
  draft_exists: 409,
  draft_unknown: 404,
  draft_validation: 422,
  mutation_invalid: 400,
  active_run_conflict: 409,
  run_exists: 409,
  version_unknown: 404,
};

function translateStoreError(error: unknown): never {
  if (error instanceof WorkflowStoreError) {
    throw Object.assign(httpError(STORE_ERROR_STATUS[error.code], error.message), {
      code: error.code,
      ...(error.details ? { details: error.details } : {}),
    });
  }
  throw error;
}

function withTranslatedErrors<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    return translateStoreError(error);
  }
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw httpError(400, `${field} must be a non-empty string.`);
  }
  return value;
}

function requireInstant(value: unknown, field: string): string {
  const text = requireString(value, field);
  if (Number.isNaN(Date.parse(text))) {
    throw httpError(400, `${field} must be an ISO-8601 instant.`);
  }
  return text;
}

function requireEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw httpError(400, `${field} must be one of: ${allowed.join(", ")}.`);
  }
  return value as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireSubject(value: unknown, field = "subject"): WorkflowSubject {
  if (!isRecord(value)) throw httpError(400, `${field} must be an object.`);
  if (value.kind !== "pull_request") {
    throw httpError(400, `${field}.kind must be "pull_request".`);
  }
  return {
    kind: "pull_request",
    pullRequestId: requireString(value.pullRequestId, `${field}.pullRequestId`),
  };
}

/**
 * Validate an inbound normalized signal against its variant's required fields.
 *
 * The `WorkflowSignal` union is a compile-time contract; over HTTP the wire can
 * carry anything. Every variant's correlation identity is required here for the
 * same reason the reducer re-checks it: a signal that cannot be correlated
 * exactly is not evidence of anything, and silently accepting a partial one
 * would let it be journaled as a permanently inert fact.
 */
function requireSignal(value: unknown): WorkflowSignal {
  if (!isRecord(value)) throw httpError(400, "signal must be an object.");
  const type = requireEnum(value.type, WORKFLOW_SIGNAL_TYPES, "signal.type");
  const base = {
    type,
    source: requireEnum(value.source, WORKFLOW_SIGNAL_SOURCES, "signal.source"),
    sourceEventId: requireString(value.sourceEventId, "signal.sourceEventId"),
    subject: requireSubject(value.subject, "signal.subject"),
    observedAt: requireInstant(value.observedAt, "signal.observedAt"),
    ...(value.deliveredBy === undefined
      ? {}
      : {
          deliveredBy: requireEnum(
            value.deliveredBy,
            WORKFLOW_SIGNAL_DELIVERIES,
            "signal.deliveredBy",
          ),
        }),
    ...(value.detail === undefined ? {} : { detail: requireDetail(value.detail) }),
  };

  switch (type) {
    case "pull_request.head_changed":
      return { ...base, type, headSha: requireString(value.headSha, "signal.headSha") };
    case "pull_request.checks_completed":
      return {
        ...base,
        type,
        headSha: requireString(value.headSha, "signal.headSha"),
        outcome: requireEnum(
          value.outcome,
          ["success", "failure", "cancelled", "timed_out", "neutral"] as const,
          "signal.outcome",
        ),
      };
    case "pull_request.review_submitted":
      return {
        ...base,
        type,
        headSha: requireString(value.headSha, "signal.headSha"),
        outcome: requireEnum(
          value.outcome,
          ["approved", "changes_requested", "commented", "dismissed"] as const,
          "signal.outcome",
        ),
      };
    case "step.succeeded":
      return {
        ...base,
        type,
        stepId: requireString(value.stepId, "signal.stepId"),
        attempt: requireAttempt(value.attempt),
        headSha: requireString(value.headSha, "signal.headSha"),
      };
    case "step.failed":
      return {
        ...base,
        type,
        stepId: requireString(value.stepId, "signal.stepId"),
        attempt: requireAttempt(value.attempt),
        headSha: requireString(value.headSha, "signal.headSha"),
        ...(value.reason === undefined
          ? {}
          : { reason: requireString(value.reason, "signal.reason") }),
      };
    case "human.decision_recorded":
      return {
        ...base,
        type,
        decisionRequestId: requireString(value.decisionRequestId, "signal.decisionRequestId"),
        optionId: requireString(value.optionId, "signal.optionId"),
        ...(value.decidedBy === undefined
          ? {}
          : { decidedBy: requireString(value.decidedBy, "signal.decidedBy") }),
      };
    case "timer.fired":
      return {
        ...base,
        type,
        stepId: requireString(value.stepId, "signal.stepId"),
        timerId: requireString(value.timerId, "signal.timerId"),
      };
  }
}

function requireAttempt(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw httpError(400, "signal.attempt must be a positive integer.");
  }
  return value;
}

function requireDetail(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw httpError(400, "signal.detail must be an object.");
  return value;
}

function definitionSummary(record: ProcedureDefinitionRecord): WorkflowProcedureDefinitionSummary {
  return {
    procedureId: record.procedureId,
    version: record.version,
    digest: record.digest,
    title: record.title,
    ...(record.description === undefined ? {} : { description: record.description }),
    createdAt: record.createdAt,
  };
}

export type WorkflowActionsOptions = {
  store: WorkflowStore;
  assertLocalWritable: (action: string) => void;
  now?: () => string;
  /** Definitions published at startup. Defaults to the daemon's built-in set. */
  procedures?: readonly ProcedureDefinition[];
  newId?: () => string;
  /** Resolve daemon-owned provider/context/capability state at activation time. */
  preflightWorkflow?: (draft: WorkflowAuthoredDraft) => readonly WorkflowValidationIssue[];
  authoringValidation?: (draft: WorkflowAuthoredDraft) => {
    issues: WorkflowValidationIssue[];
    readiness: import("@agent-canvas/shared").WorkflowAuthoringReadiness;
  };
  runtimeEnabled?: (workflow: import("@agent-canvas/shared").WorkflowRecord) => boolean | undefined;
  publicationValidation?: (
    draft: WorkflowAuthoredDraft,
    handlerId: string,
  ) => readonly WorkflowValidationIssue[];
  onDraftChanged?: (draft: WorkflowAuthoredDraft) => void;
  activatePreparedWorkflow?: (input: {
    draft: WorkflowAuthoredDraft;
    actor: WorkflowActor;
    publish: (select: boolean) => ReturnType<WorkflowStore["activateWorkflowDraft"]>;
  }) => Promise<ReturnType<WorkflowStore["activateWorkflowDraft"]>>;
  scriptCheckCommand?: (
    draft: WorkflowAuthoredDraft,
    command: import("@agent-canvas/shared").WorkflowScriptCheckCommand,
  ) => Promise<unknown>;
};

export function createWorkflowActions({
  store,
  assertLocalWritable,
  now = () => new Date().toISOString(),
  procedures = DURABLE_WORKFLOW_PROCEDURES,
  newId = randomUUID,
  preflightWorkflow = () => [],
  authoringValidation,
  runtimeEnabled,
  publicationValidation,
  onDraftChanged,
  activatePreparedWorkflow,
  scriptCheckCommand,
}: WorkflowActionsOptions) {
  const withRuntime = (workflow: import("@agent-canvas/shared").WorkflowRecord) => {
    const enabled = runtimeEnabled?.(workflow);
    return enabled === undefined ? workflow : { ...workflow, runtimeEnabled: enabled };
  };
  const listStandaloneWorkflows = () => ({ workflows: store.listWorkflows().map(withRuntime) });

  const getStandaloneWorkflow = (workflowId: string): StandaloneWorkflowResponse => {
    const workflow = store.getWorkflow(workflowId);
    const draft = store.getWorkflowDraft(workflowId);
    if (!workflow || !draft) throw httpError(404, `Workflow ${workflowId} does not exist.`);
    return {
      workflow: withRuntime(workflow),
      draft,
      versions: store.listWorkflowVersions(workflowId),
      selections: store.listWorkflowVersionSelections(workflowId),
      ...(workflow.activeVersion
        ? { activeSource: store.getWorkflowVersionSource(workflowId, workflow.activeVersion) }
        : {}),
      ...(authoringValidation ? authoringValidation(draft) : {}),
    };
  };

  const getStandaloneWorkflowDraft = (workflowId: string) => ({
    draft: getStandaloneWorkflow(workflowId).draft,
  });

  const createStandaloneWorkflow = (
    input: CreateStandaloneWorkflowRequest,
    actor: WorkflowActor,
  ) => {
    assertLocalWritable("Create standalone workflow draft");
    return withTranslatedErrors(() =>
      store.createWorkflowDraft({
        workflowId: input.workflowId,
        executable: input.executable,
        ...(input.layout ? { layout: input.layout } : {}),
        actor,
      }),
    );
  };

  const mutateStandaloneWorkflowDraft = (
    workflowId: string,
    input: MutateStandaloneWorkflowDraftRequest,
    actor: WorkflowActor,
  ) => {
    assertLocalWritable("Mutate standalone workflow draft");
    const result = withTranslatedErrors(() =>
      store.mutateWorkflowDraft({
        workflowId,
        expectedRevision: input.expectedRevision,
        expectedLayoutRevision: input.expectedLayoutRevision,
        idempotencyKey: input.clientMutationId,
        mutations: input.mutations,
        actor,
      }),
    );
    onDraftChanged?.(result.draft);
    return result;
  };

  const undoStandaloneWorkflowDraft = (
    workflowId: string,
    input: UndoStandaloneWorkflowDraftRequest,
    actor: WorkflowActor,
  ) => {
    assertLocalWritable("Undo standalone workflow draft mutation");
    return withTranslatedErrors(() =>
      store.undoLatestWorkflowDraftMutation({
        workflowId,
        expectedRevision: input.expectedRevision,
        expectedLayoutRevision: input.expectedLayoutRevision,
        idempotencyKey: input.clientMutationId,
        actor,
      }),
    );
  };

  const activateStandaloneWorkflow = (
    workflowId: string,
    input: ActivateStandaloneWorkflowRequest,
    actor: WorkflowActor,
  ) => {
    assertLocalWritable("Activate standalone workflow draft");
    const draft = getStandaloneWorkflow(workflowId).draft;
    const publish = (select: boolean) =>
      withTranslatedErrors(() =>
        store.activateWorkflowDraft({
          workflowId,
          expectedRevision: input.expectedRevision,
          expectedLayoutRevision: input.expectedLayoutRevision,
          actor,
          preflightIssues: preflightWorkflow(draft),
          select,
        }),
      );
    return activatePreparedWorkflow
      ? activatePreparedWorkflow({ draft, actor, publish })
      : publish(true);
  };

  const rollbackStandaloneWorkflow = (
    workflowId: string,
    input: RollbackStandaloneWorkflowRequest,
    actor: WorkflowActor,
  ) => {
    assertLocalWritable("Roll back standalone workflow version");
    return withTranslatedErrors(() =>
      store.rollbackWorkflow({ workflowId, version: input.version, actor }),
    );
  };

  const listStandaloneWorkflowVersions = (workflowId: string) => {
    getStandaloneWorkflow(workflowId);
    return { versions: store.listWorkflowVersions(workflowId) };
  };

  const getStandaloneWorkflowVersion = (workflowId: string, version: number) => {
    if (!Number.isInteger(version) || version < 1) {
      throw httpError(400, "Workflow version must be a positive integer.");
    }
    const record = store.getWorkflowVersion(workflowId, version);
    if (!record) throw httpError(404, `Workflow version ${workflowId}@${version} does not exist.`);
    return { version: record };
  };

  const listStandaloneWorkflowDraftMutations = (workflowId: string) => {
    getStandaloneWorkflow(workflowId);
    return { mutations: store.listWorkflowDraftMutations(workflowId) };
  };

  /**
   * Publish the daemon's built-in definitions. Idempotent by construction: the
   * store no-ops on identical bytes and raises a conflict on drift, so a restart
   * republishes nothing and a mismatched build fails loudly at boot rather than
   * silently running a run against a definition it was not started with.
   *
   * Not guarded by `assertLocalWritable`: this is daemon bootstrap, the same
   * class of operation as seeding default provider instances, not a caller
   * mutation. A host with no definitions could not even serve reads or replay.
   */
  const registerProcedures = (): WorkflowProcedureDefinitionSummary[] =>
    withTranslatedErrors(() =>
      procedures.map((definition) =>
        definitionSummary(store.registerProcedureDefinition(definition, now())),
      ),
    );

  const listDefinitions = (procedureId?: string): WorkflowDefinitionsResponse => ({
    definitions: store.listProcedureDefinitions(procedureId).map(definitionSummary),
  });

  const getDefinition = (procedureId: string, version: number): WorkflowDefinitionResponse => {
    if (!Number.isInteger(version) || version < 1) {
      throw httpError(400, "Procedure version must be a positive integer.");
    }
    const record = store.getProcedureDefinition(procedureId, version);
    if (!record) {
      throw httpError(404, `Procedure definition ${procedureId}@${version} is not registered.`);
    }
    return { definition: { ...definitionSummary(record), definition: record.definition } };
  };

  const listWorkstreams = (): WorkflowWorkstreamsResponse => ({
    workstreams: store.listWorkstreams(),
  });

  const getWorkstream = (workstreamId: string): WorkflowWorkstreamResponse => {
    const workstream = store.getWorkstream(workstreamId);
    if (!workstream) throw httpError(404, `Workstream ${workstreamId} does not exist.`);
    return { workstream, runs: store.listRuns({ workstreamId }) };
  };

  const listRuns = (query: WorkflowRunListQuery = {}): WorkflowRunsResponse => ({
    runs: store.listRuns(query),
  });

  const getRun = (runId: string): WorkflowRunResponse => {
    const run = store.getRun(runId);
    if (!run) throw httpError(404, `Procedure run ${runId} does not exist.`);
    return { run };
  };

  const listSignals = (runId: string): WorkflowSignalsResponse => {
    getRun(runId);
    return { signals: store.listSignals(runId) };
  };

  const listEffects = (runId: string, status?: WorkflowEffectStatus): WorkflowEffectsResponse => {
    getRun(runId);
    return { effects: store.listEffects({ runId, ...(status ? { status } : {}) }) };
  };

  /** Open a PR-readiness run for a subject. Mutation: authorized before any write. */
  const startPrReadinessRun = (input: StartWorkflowRunRequest): StartWorkflowRunResponse => {
    assertLocalWritable("Start workflow procedure run");
    const subject = requireSubject(input?.subject);
    const headSha = requireString(input?.headSha, "headSha");
    const version =
      input?.procedureVersion === undefined
        ? undefined
        : requirePositiveInteger(input.procedureVersion, "procedureVersion");
    const published = store.listProcedureDefinitions(PR_READINESS_PROCEDURE_ID);
    const definition = version
      ? published.find((record) => record.version === version)
      : published[published.length - 1];
    if (!definition) {
      throw httpError(
        404,
        version
          ? `Procedure definition ${PR_READINESS_PROCEDURE_ID}@${version} is not registered.`
          : `Procedure ${PR_READINESS_PROCEDURE_ID} is not registered.`,
      );
    }
    return withTranslatedErrors(() =>
      store.startProcedure(definition.definition, {
        runId: input.runId ? requireString(input.runId, "runId") : newId(),
        workstreamId: input.workstreamId
          ? requireString(input.workstreamId, "workstreamId")
          : newId(),
        workstreamTitle: input.workstreamTitle
          ? requireString(input.workstreamTitle, "workstreamTitle")
          : `Readiness for ${subject.pullRequestId}`,
        subject,
        headSha,
        startedAt: now(),
      }),
    );
  };

  /** Deliver one normalized signal. Mutation: authorized before any write. */
  const deliverSignal = (runId: string, signal: unknown): DeliverWorkflowSignalResponse => {
    assertLocalWritable("Deliver workflow signal");
    const normalized = requireSignal(signal);
    // Resolve the run first so an unknown run is a 404 rather than a conflict
    // surfaced from inside the transaction.
    getRun(runId);
    return withTranslatedErrors(() => store.deliverSignal(runId, normalized, now()));
  };

  /** Strict replay audit. Read-only: it never repairs the projection it audits. */
  const replayRun = (runId: string): WorkflowReplayResponse => {
    getRun(runId);
    return withTranslatedErrors(() => ({ audit: store.replayRun(runId) }));
  };

  return {
    scriptChecks: async (
      workflowId: string,
      command: import("@agent-canvas/shared").WorkflowScriptCheckCommand,
    ) => {
      assertLocalWritable("Manage isolated workflow checks");
      const draft = getStandaloneWorkflow(workflowId).draft;
      if (draft.revision !== command.expectedRevision)
        throw httpError(409, "This draft changed. Reload before managing its checks.");
      if (!scriptCheckCommand)
        throw httpError(503, "Isolated checks are unavailable on this daemon.");
      await scriptCheckCommand(draft, command);
      return authoringValidation?.(draft);
    },
    listHandlerLibrary: () => ({ handlers: store.listHandlerLibraryVersions() }),
    copyHandler: (
      workflowId: string,
      input: import("@agent-canvas/shared").CopyWorkflowHandlerRequest,
      actor: WorkflowActor,
    ) => {
      assertLocalWritable("Create local workflow handler copy");
      const result = withTranslatedErrors(() =>
        store.localizeWorkflowHandler({ ...input, workflowId, actor }),
      );
      onDraftChanged?.(result.draft);
      return result;
    },
    publishHandler: (
      workflowId: string,
      input: import("@agent-canvas/shared").PublishWorkflowHandlerRequest,
      actor: WorkflowActor,
    ) => {
      assertLocalWritable("Publish workflow handler to library");
      const draft = getStandaloneWorkflow(workflowId).draft;
      const issues = (
        publicationValidation?.(draft, input.handlerId) ?? preflightWorkflow(draft)
      ).filter((issue) => issue.severity === "error");
      if (issues.length) throw httpError(422, issues.map((issue) => issue.message).join(" "));
      return withTranslatedErrors(() =>
        store.publishWorkflowHandler({ ...input, workflowId, actor }),
      );
    },
    listStandaloneWorkflows,
    getStandaloneWorkflow,
    getStandaloneWorkflowDraft,
    createStandaloneWorkflow,
    mutateStandaloneWorkflowDraft,
    undoStandaloneWorkflowDraft,
    activateStandaloneWorkflow,
    rollbackStandaloneWorkflow,
    listStandaloneWorkflowVersions,
    getStandaloneWorkflowVersion,
    listStandaloneWorkflowDraftMutations,
    registerProcedures,
    listDefinitions,
    getDefinition,
    listWorkstreams,
    getWorkstream,
    listRuns,
    getRun,
    listSignals,
    listEffects,
    startPrReadinessRun,
    deliverSignal,
    replayRun,
  };
}

function requirePositiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw httpError(400, `${field} must be a positive integer.`);
  }
  return value;
}

export type WorkflowActions = ReturnType<typeof createWorkflowActions>;

export const WORKFLOW_EFFECT_STATUS_VALUES = WORKFLOW_EFFECT_STATUSES;
