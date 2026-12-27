import { createHash } from "node:crypto";
import {
  isWorkflowExecutionDraft,
  applyWorkflowDraftMutations,
  canonicalWorkflowJson,
  evaluateWorkflowOutputAssertions,
  WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
  validateWorkflowDraft,
  workflowExecutableDigest,
  workflowProposalApplicability,
  type WorkflowActor,
  type WorkflowAuthoredDraft,
  type WorkflowDraft,
  type WorkflowDraftMutation,
  type WorkflowExecutableDocument,
  type WorkflowEvaluationAttempt,
  type WorkflowEvaluationCase,
  type WorkflowEvaluationMetrics,
  type WorkflowEvaluationMode,
  type WorkflowEvaluationObservation,
  type WorkflowImprovementProposal,
  type WorkflowImprovementSourceReference,
  type WorkflowImprovementSourceSelection,
  type WorkflowImprovementSourceSnapshot,
  type WorkflowImprovementTransientContext,
  type WorkflowImprovementTransientSource,
  type WorkflowStructuralDiff,
} from "@agent-canvas/shared";
import { workflowEvaluationExpectationSchema } from "@agent-canvas/shared/schemas/workflow-improvement";
import { now as systemNow, stableId } from "../system/ids";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type WorkflowImprovementDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
};

export type CreateImprovementProposalInput = {
  workflowId: string;
  baseDraftRevision: number;
  baseLayoutRevision: number;
  baseVersion?: number;
  baseExecutableDigest?: string;
  sourceSnapshotIds: readonly string[];
  mutations: readonly WorkflowDraftMutation[];
  rationale: string;
  createdBy: WorkflowActor;
};

export type CreateEvaluationCaseInput = Omit<
  WorkflowEvaluationCase,
  "createdAt" | "provenanceState"
>;

export type RecordEvaluationAttemptInput = Omit<
  WorkflowEvaluationAttempt,
  "id" | "observedAt" | "provenanceState" | "providerInstanceId" | "harness"
>;

export class WorkflowImprovementStoreError extends Error {
  constructor(
    readonly code:
      | "invalid_source"
      | "source_unknown"
      | "workflow_unknown"
      | "proposal_stale"
      | "proposal_invalid"
      | "proposal_unknown"
      | "case_invalid"
      | "case_unknown"
      | "attempt_invalid",
    message: string,
  ) {
    super(message);
    this.name = "WorkflowImprovementStoreError";
  }
}

const SENSITIVE_KEY = /(?:authorization|cookie|credential|password|secret|token|api[_-]?key)/iu;
const MAX_FACTS = 200;
const MAX_FACT_VALUE_LENGTH = 2_000;
const MAX_SELECTED_EVENTS = 24;
const MAX_SELECTED_ARTIFACTS = 24;

function contentDigest(value: unknown) {
  return `sha256:${createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex")}`;
}

/**
 * Defense-in-depth for already-normalized durable text. This is deliberately
 * not advertised as a universal secret detector: only bounded allowlisted
 * fields reach it, credential/config/raw-reference columns are never selected,
 * and recognizable inline credentials are replaced.
 */
function sanitizeText(value: unknown, max = MAX_FACT_VALUE_LENGTH) {
  return String(value ?? "")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [redacted]")
    .replace(/\b(?:sk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/giu, "[redacted]")
    .replace(
      /\b(authorization|cookie|credential|password|secret|api[_-]?token|token|api[_-]?key)\s*[:=]\s*([^\s,;]+)/giu,
      "$1=[redacted]",
    )
    .slice(0, max);
}

function sanitizeJson(value: unknown, max = MAX_FACT_VALUE_LENGTH) {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value) as unknown;
    } catch {
      return sanitizeText(value, max);
    }
  }
  const encoded = JSON.stringify(parsed, (key, child) => {
    if (SENSITIVE_KEY.test(key)) return "[secret-reference-redacted]";
    if (typeof child === "string") return sanitizeText(child, 1_000);
    if (typeof child === "bigint") return child.toString();
    return child;
  });
  return sanitizeText(encoded, max);
}

function redactTransientText(value: unknown, max: number, notices: Set<string>) {
  const original = String(value ?? "");
  let redacted = original
    .replace(
      /-----BEGIN ([A-Z0-9 -]{0,64}PRIVATE KEY[A-Z0-9 -]{0,64})-----[\s\S]*?-----END \1-----/giu,
      "[private-key-redacted]",
    )
    .replace(
      /-----BEGIN [A-Z0-9 -]{0,64}PRIVATE KEY[A-Z0-9 -]{0,64}-----[\s\S]*/giu,
      "[private-key-redacted]",
    )
    .replace(/\bAKIA[0-9A-Z]{16}\b/gu, "[aws-access-key-redacted]")
    .replace(/\bBearer\s+[^\s,;]+/giu, "Bearer [redacted]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/giu, "$1[credentials-redacted]@")
    .replace(
      /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|ACCESS_KEY|API_KEY)[A-Z0-9_]*)\s*[:=]\s*(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*$|'(?:\\[\s\S]|[^'\\])*$|[^\s,;]+)/giu,
      "$1=[redacted]",
    )
    .replace(/(?<![A-Za-z0-9])[A-Za-z0-9_+/=-]{32,}(?![A-Za-z0-9])/gu, "[opaque-token-redacted]");
  if (redacted !== original) notices.add("common_credential_pattern_redacted");
  if (redacted.length > max) {
    redacted = redacted.slice(0, max);
    notices.add("content_truncated");
  }
  return redacted;
}

function redactTransientValue(value: unknown, notices: Set<string>, depth = 0): unknown {
  if (depth > 8) {
    notices.add("content_depth_truncated");
    return "[depth-truncated]";
  }
  if (typeof value === "string") return redactTransientText(value, 2_000, notices);
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) {
    if (value.length > 50) notices.add("array_truncated");
    return value.slice(0, 50).map((item) => redactTransientValue(item, notices, depth + 1));
  }
  if (!value || typeof value !== "object") return value;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 100) notices.add("object_truncated");
  return Object.fromEntries(
    entries
      .slice(0, 100)
      .map(([key, child]) => [
        key,
        SENSITIVE_KEY.test(key)
          ? (notices.add("credential_key_redacted"), "[secret-reference-redacted]")
          : redactTransientValue(child, notices, depth + 1),
      ]),
  );
}

function parseTransientJson(value: unknown, notices: Set<string>) {
  if (typeof value !== "string") return redactTransientValue(value, notices);
  try {
    return redactTransientValue(JSON.parse(value) as unknown, notices);
  } catch {
    notices.add("invalid_json_treated_as_text");
    return redactTransientText(value, 2_000, notices);
  }
}

function boundTransientContent(
  content: Record<string, unknown>,
  notices: Set<string>,
): Record<string, unknown> {
  const encoded = canonicalWorkflowJson(content);
  if (encoded.length <= 24_000) return content;
  notices.add("source_content_truncated");
  return { serializedExcerpt: encoded.slice(0, 24_000) };
}

function parseJson<T>(value: unknown): T {
  return JSON.parse(String(value)) as T;
}

function sourceSnapshotFromRow(row: Record<string, unknown>): WorkflowImprovementSourceSnapshot {
  return {
    id: String(row.id),
    digest: String(row.digest),
    sources: parseJson(row.sources_json),
    facts: parseJson(row.facts_json),
    summary: String(row.summary),
    createdBy: parseJson(row.created_by_json),
    createdAt: String(row.created_at),
    provenanceState: String(
      row.provenance_state ?? "unverified_legacy",
    ) as WorkflowImprovementSourceSnapshot["provenanceState"],
  };
}

function proposalFromRow(row: Record<string, unknown>): WorkflowImprovementProposal {
  return {
    id: String(row.id),
    workflowId: String(row.workflow_id),
    baseDraftRevision: Number(row.base_draft_revision),
    baseLayoutRevision: Number(row.base_layout_revision),
    ...(row.base_version === null ? {} : { baseVersion: Number(row.base_version) }),
    ...(row.base_executable_digest === null
      ? {}
      : { baseExecutableDigest: String(row.base_executable_digest) }),
    ...(row.base_draft_executable_digest === null || row.base_draft_executable_digest === undefined
      ? {}
      : { baseDraftExecutableDigest: String(row.base_draft_executable_digest) }),
    ...(row.proposed_executable_digest === null || row.proposed_executable_digest === undefined
      ? {}
      : { proposedExecutableDigest: String(row.proposed_executable_digest) }),
    sourceSnapshotIds: parseJson(row.source_snapshot_ids_json),
    mutations: parseJson(row.mutations_json),
    structuralDiff: parseJson(row.structural_diff_json),
    rationale: String(row.rationale),
    createdBy: parseJson(row.created_by_json),
    createdAt: String(row.created_at),
    provenanceState: String(
      row.provenance_state ?? "unverified_legacy",
    ) as WorkflowImprovementProposal["provenanceState"],
  };
}

function evaluationCaseFromRow(row: Record<string, unknown>): WorkflowEvaluationCase {
  return {
    id: String(row.id),
    workflowId: String(row.workflow_id),
    revision: Number(row.revision),
    title: String(row.title),
    inputs: parseJson(row.inputs_json),
    expected: parseJson(row.expected_json),
    sourceSnapshotIds: parseJson(row.source_snapshot_ids_json),
    createdBy: parseJson(row.created_by_json),
    createdAt: String(row.created_at),
    provenanceState: String(
      row.provenance_state ?? "unverified_legacy",
    ) as WorkflowEvaluationCase["provenanceState"],
  };
}

function evaluationAttemptFromRow(row: Record<string, unknown>): WorkflowEvaluationAttempt {
  const evaluationJobId =
    row.evaluation_job_id === null || row.evaluation_job_id === undefined
      ? undefined
      : String(row.evaluation_job_id);
  const outcome = parseJson<Record<string, unknown>>(row.outcome_json);
  return {
    id: String(row.id),
    ...(evaluationJobId ? { evaluationJobId } : {}),
    proposalId: String(row.proposal_id),
    executableDigest: String(row.executable_digest),
    caseId: String(row.case_id),
    caseRevision: Number(row.case_revision),
    mode: String(row.mode) as WorkflowEvaluationMode,
    attemptIdentity: String(row.attempt_identity),
    ...(row.provider_instance_id === null
      ? {}
      : { providerInstanceId: String(row.provider_instance_id) }),
    ...(row.harness === null ? {} : { harness: String(row.harness) }),
    status: String(row.status) as WorkflowEvaluationAttempt["status"],
    outcome,
    metrics: parseJson(row.metrics_json),
    artifactIds: parseJson(row.artifact_ids_json),
    missingEvidence: parseJson(row.missing_evidence_json),
    ...(row.evaluator_id === null || row.evaluator_id === undefined
      ? {}
      : { evaluatorId: String(row.evaluator_id) }),
    ...(row.evaluator_version === null || row.evaluator_version === undefined
      ? {}
      : { evaluatorVersion: Number(row.evaluator_version) }),
    ...(row.observation_digest === null || row.observation_digest === undefined
      ? {}
      : { observationDigest: String(row.observation_digest) }),
    ...(row.evaluator_result_digest === null || row.evaluator_result_digest === undefined
      ? {}
      : { evaluatorResultDigest: String(row.evaluator_result_digest) }),
    observedAt: String(row.observed_at),
    provenanceState:
      typeof outcome.accepted === "boolean" && !evaluationJobId
        ? "unverified_legacy"
        : (String(
            row.provenance_state ?? "unverified_legacy",
          ) as WorkflowEvaluationAttempt["provenanceState"]),
  };
}

function structuralDiff(before: WorkflowDraft, after: WorkflowDraft): WorkflowStructuralDiff {
  const beforeSteps = new Map(before.executable.steps.map((step) => [step.id, step]));
  const afterSteps = new Map(after.executable.steps.map((step) => [step.id, step]));
  const beforeBindings = new Set(before.executable.dataBindings.map((binding) => binding.id));
  const afterBindings = new Set(after.executable.dataBindings.map((binding) => binding.id));
  const beforeBindingRecords = new Map(
    before.executable.dataBindings.map((binding) => [binding.id, binding]),
  );
  const afterBindingRecords = new Map(
    after.executable.dataBindings.map((binding) => [binding.id, binding]),
  );
  const beforeLayoutSteps = new Map(before.layout.steps.map((step) => [step.stepId, step]));
  const afterLayoutSteps = new Map(after.layout.steps.map((step) => [step.stepId, step]));
  const beforeGroups = new Map(before.layout.groups.map((group) => [group.id, group]));
  const afterGroups = new Map(after.layout.groups.map((group) => [group.id, group]));
  const changedIds = <T>(beforeItems: Map<string, T>, afterItems: Map<string, T>) =>
    [...beforeItems.keys()]
      .filter(
        (id) =>
          afterItems.has(id) &&
          canonicalWorkflowJson(beforeItems.get(id)) !== canonicalWorkflowJson(afterItems.get(id)),
      )
      .sort();
  return {
    addedStepIds: [...afterSteps.keys()].filter((id) => !beforeSteps.has(id)).sort(),
    removedStepIds: [...beforeSteps.keys()].filter((id) => !afterSteps.has(id)).sort(),
    changedStepIds: [...beforeSteps.keys()]
      .filter(
        (id) =>
          afterSteps.has(id) &&
          canonicalWorkflowJson(beforeSteps.get(id)) !== canonicalWorkflowJson(afterSteps.get(id)),
      )
      .sort(),
    addedBindingIds: [...afterBindings].filter((id) => !beforeBindings.has(id)).sort(),
    removedBindingIds: [...beforeBindings].filter((id) => !afterBindings.has(id)).sort(),
    changedBindingIds: changedIds(beforeBindingRecords, afterBindingRecords),
    addedLayoutStepIds: [...afterLayoutSteps.keys()]
      .filter((id) => !beforeLayoutSteps.has(id))
      .sort(),
    removedLayoutStepIds: [...beforeLayoutSteps.keys()]
      .filter((id) => !afterLayoutSteps.has(id))
      .sort(),
    changedLayoutStepIds: changedIds(beforeLayoutSteps, afterLayoutSteps),
    addedLayoutGroupIds: [...afterGroups.keys()].filter((id) => !beforeGroups.has(id)).sort(),
    removedLayoutGroupIds: [...beforeGroups.keys()].filter((id) => !afterGroups.has(id)).sort(),
    changedLayoutGroupIds: changedIds(beforeGroups, afterGroups),
    policiesChanged:
      canonicalWorkflowJson(before.executable.policies) !==
      canonicalWorkflowJson(after.executable.policies),
  };
}

export function createWorkflowImprovementStore({
  db,
  now = systemNow,
  newId = (prefix: string) => `${prefix}-${stableId(`${prefix}:${now()}:${Math.random()}`)}`,
}: {
  db: WorkflowImprovementDatabase;
  now?: () => string;
  newId?: (prefix: string) => string;
}) {
  const tableColumns = (table: string) =>
    new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
  const proposalColumns = tableColumns("workflow_improvement_proposals");
  const attemptColumns = tableColumns("workflow_evaluation_attempts");
  const supportsCandidateSnapshots = proposalColumns.has("proposed_executable_json");
  const supportsComparisonSnapshots = [
    "base_draft_executable_json",
    "base_draft_executable_digest",
  ].every((column) => proposalColumns.has(column));
  const supportsCanonicalEvaluators = [
    "evaluation_job_id",
    "evaluator_id",
    "evaluator_version",
    "observation_digest",
    "evaluator_result_digest",
  ].every((column) => attemptColumns.has(column));
  const transact = <T>(work: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const requireSnapshots = (ids: readonly string[]) => {
    if (new Set(ids).size !== ids.length) {
      throw new WorkflowImprovementStoreError(
        "invalid_source",
        "Source snapshot ids must be unique.",
      );
    }
    for (const id of ids) {
      const snapshot = db
        .prepare(
          "SELECT id, provenance_state FROM workflow_improvement_source_snapshots WHERE id = ?",
        )
        .get(id) as { id: string; provenance_state: string } | undefined;
      if (!snapshot) {
        throw new WorkflowImprovementStoreError("source_unknown", `Unknown source snapshot: ${id}`);
      }
      if (snapshot.provenance_state !== "resolved") {
        throw new WorkflowImprovementStoreError(
          "invalid_source",
          `Source snapshot ${id} has unverifiable legacy provenance and cannot ground a new record.`,
        );
      }
    }
  };

  const getSourceSnapshot = (id: string) => {
    const row = db
      .prepare("SELECT * FROM workflow_improvement_source_snapshots WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? sourceSnapshotFromRow(row) : undefined;
  };

  const sourceSnapshotsContainRun = (snapshotIds: readonly string[], runId: string) =>
    snapshotIds.some((snapshotId) =>
      getSourceSnapshot(snapshotId)?.sources.some(
        (source) => source.kind === "workflow_run" && source.runId === runId,
      ),
    );

  const persistResolvedSourceSnapshot = ({
    sources,
    facts,
    summary,
    trustedActor,
  }: {
    sources: readonly WorkflowImprovementSourceReference[];
    facts: readonly { key: string; value: string }[];
    summary: string;
    trustedActor: WorkflowActor;
  }) => {
    const content = { sources, facts, summary, createdBy: trustedActor };
    const digest = contentDigest(content);
    const existing = db
      .prepare("SELECT * FROM workflow_improvement_source_snapshots WHERE digest = ?")
      .get(digest) as Record<string, unknown> | undefined;
    if (existing) return sourceSnapshotFromRow(existing);
    const snapshot: WorkflowImprovementSourceSnapshot = {
      id: newId("workflow-source"),
      digest,
      ...content,
      createdAt: now(),
      provenanceState: "resolved",
    };
    db.prepare(
      `INSERT INTO workflow_improvement_source_snapshots
       (id, digest, sources_json, facts_json, summary, created_by_json, created_at, provenance_state)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'resolved')`,
    ).run(
      snapshot.id,
      snapshot.digest,
      canonicalWorkflowJson(snapshot.sources),
      canonicalWorkflowJson(snapshot.facts),
      snapshot.summary,
      canonicalWorkflowJson(snapshot.createdBy),
      snapshot.createdAt,
    );
    return snapshot;
  };

  const resolveSelectedSourceMaterial = (
    selections: readonly WorkflowImprovementSourceSelection[],
    trustedActor: WorkflowActor,
  ) => {
    if (!selections.length || selections.length > 5) {
      throw new WorkflowImprovementStoreError(
        "invalid_source",
        "Select between one and five session or workflow-run sources.",
      );
    }
    const selectionKeys = selections.map((selection) =>
      selection.kind === "session" ? `session:${selection.sessionId}` : `run:${selection.runId}`,
    );
    if (new Set(selectionKeys).size !== selectionKeys.length) {
      throw new WorkflowImprovementStoreError(
        "invalid_source",
        "Source selections must be unique.",
      );
    }

    const sources: WorkflowImprovementSourceReference[] = [];
    const facts: Array<{ key: string; value: string }> = [];
    const transientSources: WorkflowImprovementTransientSource[] = [];
    const addFact = (key: string, value: unknown) => {
      if (facts.length >= MAX_FACTS) return;
      facts.push({ key, value: sanitizeJson(value, MAX_FACT_VALUE_LENGTH) });
    };

    for (const selection of selections) {
      if (selection.kind === "session") {
        const session = db
          .prepare(
            `SELECT id, host_id, context_id, runtime_adapter, status, title, prompt, created_at,
                    updated_at, stopped_at
             FROM sessions WHERE id = ?`,
          )
          .get(selection.sessionId) as Record<string, unknown> | undefined;
        if (!session) {
          throw new WorkflowImprovementStoreError(
            "source_unknown",
            `Unknown session source: ${selection.sessionId}`,
          );
        }
        const events = db
          .prepare(
            `SELECT id, session_id, type, level, summary, body, timestamp
             FROM events WHERE session_id = ? ORDER BY timestamp DESC, id DESC LIMIT ?`,
          )
          .all(selection.sessionId, MAX_SELECTED_EVENTS) as Record<string, unknown>[];
        const usage = db
          .prepare(
            `SELECT id, source, scope, input_tokens, cached_input_tokens, output_tokens,
                    reasoning_output_tokens, total_tokens, total_cost_usd, duration_ms,
                    num_turns, service_tier, model, timestamp
             FROM session_usage WHERE session_id = ? ORDER BY timestamp DESC, id DESC LIMIT 20`,
          )
          .all(selection.sessionId) as Record<string, unknown>[];
        const safeSession = {
          id: String(session.id),
          hostId: String(session.host_id),
          contextId: String(session.context_id),
          runtimeAdapter: String(session.runtime_adapter),
          status: String(session.status),
          createdAt: String(session.created_at),
          updatedAt: String(session.updated_at),
          ...(session.stopped_at === null ? {} : { stoppedAt: String(session.stopped_at) }),
        };
        const chronologicalEvents = [...events].reverse();
        const safeEvents = chronologicalEvents.map((event) => ({
          id: String(event.id),
          type: String(event.type),
          level: String(event.level),
          timestamp: String(event.timestamp),
        }));
        const safeUsage = [...usage].reverse().map((record) => ({
          id: String(record.id),
          source: String(record.source),
          scope: String(record.scope),
          inputTokens: Number(record.input_tokens),
          cachedInputTokens: Number(record.cached_input_tokens),
          outputTokens: Number(record.output_tokens),
          reasoningOutputTokens: Number(record.reasoning_output_tokens),
          totalTokens: Number(record.total_tokens),
          ...(record.total_cost_usd === null
            ? {}
            : { totalCostUsd: Number(record.total_cost_usd) }),
          ...(record.duration_ms === null ? {} : { durationMs: Number(record.duration_ms) }),
          ...(record.num_turns === null ? {} : { numTurns: Number(record.num_turns) }),
          ...(record.service_tier === null ? {} : { serviceTier: String(record.service_tier) }),
          ...(record.model === null ? {} : { model: String(record.model) }),
          timestamp: String(record.timestamp),
        }));
        const notices = new Set<string>();
        const transientEvents = chronologicalEvents.map((event) =>
          redactTransientValue(
            {
              id: String(event.id),
              type: String(event.type),
              level: String(event.level),
              summary: event.summary,
              ...(event.body === null ? {} : { body: event.body }),
              timestamp: String(event.timestamp),
            },
            notices,
          ),
        );
        const transientContent = boundTransientContent(
          redactTransientValue(
            {
              session: {
                id: selection.sessionId,
                title: session.title,
                prompt: session.prompt,
                status: session.status,
              },
              events: transientEvents,
              usage: safeUsage,
            },
            notices,
          ) as Record<string, unknown>,
          notices,
        );
        const transientDigest = contentDigest(transientContent);
        const revision = `${String(session.updated_at)}:${safeEvents.at(-1)?.id ?? "no-events"}:${safeUsage.at(-1)?.id ?? "no-usage"}`;
        sources.push({
          kind: "session",
          sessionId: selection.sessionId,
          revision,
          digest: transientDigest,
        });
        for (const [index, event] of safeEvents.entries()) {
          sources.push({
            kind: "event",
            eventId: event.id,
            sessionId: selection.sessionId,
            digest: contentDigest(transientEvents[index]),
          });
        }
        addFact(`session.${selection.sessionId}.identity`, safeSession);
        addFact(`session.${selection.sessionId}.events`, safeEvents);
        addFact(`session.${selection.sessionId}.usage`, safeUsage);
        transientSources.push({
          selection,
          contentDigest: transientDigest,
          content: transientContent,
          redactions: [...notices].sort(),
          truncated: [...notices].some((notice) => notice.includes("truncated")),
        });
        continue;
      }

      const run = db
        .prepare(
          `SELECT id, workflow_id, workflow_version, workflow_digest, status, inputs_json,
                  outputs_json, created_at, updated_at, completed_at
           FROM workflow_execution_runs WHERE id = ?`,
        )
        .get(selection.runId) as Record<string, unknown> | undefined;
      if (!run) {
        throw new WorkflowImprovementStoreError(
          "source_unknown",
          `Unknown workflow run source: ${selection.runId}`,
        );
      }
      const steps = db
        .prepare(
          `SELECT step_id, ordinal, kind, status, attempt, inputs_json, outputs_json, summary,
                  error, started_at, completed_at, updated_at
           FROM workflow_execution_steps WHERE run_id = ? ORDER BY ordinal LIMIT 100`,
        )
        .all(selection.runId) as Record<string, unknown>[];
      const evidence = db
        .prepare(
          `SELECT id, step_id, attempt, kind, state, value_json, applicability_json, observed_at,
                  invalidated_at, invalidation_reason
           FROM workflow_execution_evidence WHERE run_id = ? ORDER BY observed_at, id LIMIT 100`,
        )
        .all(selection.runId) as Record<string, unknown>[];
      const artifacts = db
        .prepare(
          `SELECT id, run_id, step_id, attempt, kind, name, media_type, content, digest,
                  created_at
           FROM workflow_execution_artifacts WHERE run_id = ? ORDER BY created_at, id LIMIT ?`,
        )
        .all(selection.runId, MAX_SELECTED_ARTIFACTS) as Record<string, unknown>[];
      const safeRun = {
        id: String(run.id),
        workflowId: String(run.workflow_id),
        workflowVersion: Number(run.workflow_version),
        workflowDigest: String(run.workflow_digest),
        status: String(run.status),
        createdAt: String(run.created_at),
        updatedAt: String(run.updated_at),
        ...(run.completed_at === null ? {} : { completedAt: String(run.completed_at) }),
      };
      const safeSteps = steps.map((step) => ({
        stepId: String(step.step_id),
        ordinal: Number(step.ordinal),
        kind: String(step.kind),
        status: String(step.status),
        attempt: Number(step.attempt),
        ...(step.started_at === null ? {} : { startedAt: String(step.started_at) }),
        ...(step.completed_at === null ? {} : { completedAt: String(step.completed_at) }),
        updatedAt: String(step.updated_at),
      }));
      const safeEvidence = evidence.map((record) => ({
        id: String(record.id),
        stepId: String(record.step_id),
        ...(record.attempt === null ? {} : { attempt: Number(record.attempt) }),
        kind: String(record.kind),
        state: String(record.state),
        observedAt: String(record.observed_at),
        ...(record.invalidated_at === null ? {} : { invalidatedAt: String(record.invalidated_at) }),
      }));
      const safeArtifacts = artifacts.map((artifact) => ({
        id: String(artifact.id),
        stepId: String(artifact.step_id),
        ...(artifact.attempt === null ? {} : { attempt: Number(artifact.attempt) }),
        kind: String(artifact.kind),
        ...(artifact.media_type === null ? {} : { mediaType: String(artifact.media_type) }),
        digest: String(artifact.digest),
        createdAt: String(artifact.created_at),
      }));
      const notices = new Set<string>();
      const transientContent = boundTransientContent(
        redactTransientValue(
          {
            run: {
              ...safeRun,
              inputs: parseTransientJson(run.inputs_json, notices),
              outputs: parseTransientJson(run.outputs_json, notices),
            },
            steps: steps.map((step) => ({
              stepId: String(step.step_id),
              kind: String(step.kind),
              status: String(step.status),
              inputs: parseTransientJson(step.inputs_json, notices),
              outputs: parseTransientJson(step.outputs_json, notices),
              ...(step.summary === null ? {} : { summary: step.summary }),
              ...(step.error === null ? {} : { error: step.error }),
            })),
            evidence: evidence.map((record) => ({
              id: String(record.id),
              stepId: String(record.step_id),
              kind: String(record.kind),
              state: String(record.state),
              value: parseTransientJson(record.value_json, notices),
              applicability: parseTransientJson(record.applicability_json, notices),
              ...(record.invalidation_reason === null
                ? {}
                : { invalidationReason: record.invalidation_reason }),
            })),
            artifacts: artifacts.map((artifact) => ({
              id: String(artifact.id),
              stepId: String(artifact.step_id),
              kind: String(artifact.kind),
              name: artifact.name,
              ...(artifact.media_type === null ? {} : { mediaType: artifact.media_type }),
              ...(artifact.content === null ? {} : { content: artifact.content }),
              digest: String(artifact.digest),
            })),
          },
          notices,
        ) as Record<string, unknown>,
        notices,
      );
      const transientDigest = contentDigest(transientContent);
      sources.push({
        kind: "workflow_run",
        runId: selection.runId,
        workflowId: safeRun.workflowId,
        version: safeRun.workflowVersion,
        executableDigest: safeRun.workflowDigest,
        digest: transientDigest,
      });
      for (const artifact of safeArtifacts) {
        sources.push({
          kind: "artifact",
          artifactId: artifact.id,
          runId: selection.runId,
          digest: artifact.digest,
        });
      }
      addFact(`workflow_run.${selection.runId}.identity`, safeRun);
      addFact(`workflow_run.${selection.runId}.steps`, safeSteps);
      addFact(`workflow_run.${selection.runId}.evidence`, safeEvidence);
      addFact(`workflow_run.${selection.runId}.artifacts`, safeArtifacts);
      transientSources.push({
        selection,
        contentDigest: transientDigest,
        content: transientContent,
        redactions: [...notices].sort(),
        truncated: [...notices].some((notice) => notice.includes("truncated")),
      });
    }

    const snapshot = persistResolvedSourceSnapshot({
      sources,
      facts,
      summary: `Resolved ${selections.length} selected workflow-improvement source${selections.length === 1 ? "" : "s"} into bounded normalized context.`,
      trustedActor,
    });
    const context: WorkflowImprovementTransientContext = {
      ephemeral: true,
      sources: transientSources,
      limitations: [
        "Transient content is bounded and is not copied into portable improvement records.",
        "Common credential patterns and sensitive-key values are redacted, but unstructured text cannot be proven secret-free.",
        "Only normalized session events and generic-run records selected through the authenticated resource scope are included.",
      ],
    };
    return { snapshot, context };
  };

  const resolveSourceMaterial = (
    workflowId: string,
    selections: readonly WorkflowImprovementSourceSelection[],
    trustedActor: WorkflowActor,
  ) => {
    if (!db.prepare("SELECT id FROM workflow_records WHERE id = ?").get(workflowId)) {
      throw new WorkflowImprovementStoreError(
        "workflow_unknown",
        `Unknown workflow: ${workflowId}`,
      );
    }
    return resolveSelectedSourceMaterial(selections, trustedActor);
  };

  /** Trusted extraction seam for sources selected before the target workflow exists. */
  const resolveUnboundSourceMaterial = (
    selections: readonly WorkflowImprovementSourceSelection[],
    trustedActor: WorkflowActor,
  ) => resolveSelectedSourceMaterial(selections, trustedActor);

  const resolveSourceSnapshot = (
    workflowId: string,
    selections: readonly WorkflowImprovementSourceSelection[],
    trustedActor: WorkflowActor,
  ) => resolveSourceMaterial(workflowId, selections, trustedActor).snapshot;

  const getProposal = (id: string) => {
    const row = db.prepare("SELECT * FROM workflow_improvement_proposals WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? proposalFromRow(row) : undefined;
  };

  const listProposals = (workflowId: string) =>
    (
      db
        .prepare(
          "SELECT * FROM workflow_improvement_proposals WHERE workflow_id = ? ORDER BY created_at DESC, id",
        )
        .all(workflowId) as Record<string, unknown>[]
    ).map(proposalFromRow);

  const createProposal = (input: CreateImprovementProposalInput) => {
    requireSnapshots(input.sourceSnapshotIds);
    if ((input.baseVersion === undefined) !== (input.baseExecutableDigest === undefined)) {
      throw new WorkflowImprovementStoreError(
        "proposal_invalid",
        "A versioned proposal base requires both a version and executable digest.",
      );
    }
    const draftRow = db
      .prepare("SELECT * FROM workflow_drafts WHERE workflow_id = ?")
      .get(input.workflowId) as Record<string, unknown> | undefined;
    if (!draftRow) {
      throw new WorkflowImprovementStoreError(
        "workflow_unknown",
        `Unknown workflow: ${input.workflowId}`,
      );
    }
    const workflowRecord = db
      .prepare("SELECT active_version FROM workflow_records WHERE id = ?")
      .get(input.workflowId) as { active_version: number | null } | undefined;
    const activeVersion =
      workflowRecord?.active_version === null || workflowRecord?.active_version === undefined
        ? undefined
        : Number(workflowRecord.active_version);
    const currentVersion =
      activeVersion === undefined
        ? undefined
        : (db
            .prepare("SELECT digest FROM workflow_versions WHERE workflow_id = ? AND version = ?")
            .get(input.workflowId, activeVersion) as { digest: string } | undefined);
    const applicability = workflowProposalApplicability(
      {
        ...input,
        id: "pending",
        structuralDiff: {
          addedStepIds: [],
          removedStepIds: [],
          changedStepIds: [],
          addedBindingIds: [],
          removedBindingIds: [],
          changedBindingIds: [],
          addedLayoutStepIds: [],
          removedLayoutStepIds: [],
          changedLayoutStepIds: [],
          addedLayoutGroupIds: [],
          removedLayoutGroupIds: [],
          changedLayoutGroupIds: [],
          policiesChanged: false,
        },
        createdAt: "pending",
        provenanceState: "computed",
      },
      {
        draftRevision: Number(draftRow.revision),
        layoutRevision: Number(draftRow.layout_revision),
        ...(activeVersion === undefined ? {} : { version: activeVersion }),
        ...(currentVersion ? { executableDigest: currentVersion.digest } : {}),
      },
    );
    if (!applicability.applicable || (activeVersion !== undefined && !currentVersion)) {
      throw new WorkflowImprovementStoreError(
        "proposal_stale",
        `Proposal base is not the current persisted workflow state (${applicability.applicable ? "version_unknown" : applicability.reason}).`,
      );
    }
    if (!input.rationale.trim() || !input.mutations.length) {
      throw new WorkflowImprovementStoreError(
        "proposal_invalid",
        "A proposal needs rationale and at least one mutation.",
      );
    }
    const authoredBefore: WorkflowAuthoredDraft = {
      workflowId: input.workflowId,
      revision: Number(draftRow.revision),
      layoutRevision: Number(draftRow.layout_revision),
      executable: parseJson(draftRow.executable_json),
      layout: parseJson(draftRow.layout_json),
      createdAt: String(draftRow.created_at),
      updatedAt: String(draftRow.updated_at),
    };
    if (!isWorkflowExecutionDraft(authoredBefore)) {
      throw new WorkflowImprovementStoreError(
        "proposal_invalid",
        "Schema-v4 drafts are not supported by workflow improvement proposals.",
      );
    }
    const before: WorkflowDraft = authoredBefore;
    let after: WorkflowDraft;
    try {
      const content = applyWorkflowDraftMutations(before, input.mutations);
      after = { ...before, ...content };
    } catch (error) {
      throw new WorkflowImprovementStoreError(
        "proposal_invalid",
        error instanceof Error ? error.message : "Invalid proposal mutations.",
      );
    }
    const issues = validateWorkflowDraft(after);
    if (issues.length) {
      throw new WorkflowImprovementStoreError(
        "proposal_invalid",
        `Proposed workflow is invalid: ${issues.map((issue) => issue.message).join("; ")}`,
      );
    }
    const proposal: WorkflowImprovementProposal = {
      id: newId("workflow-proposal"),
      ...input,
      ...(supportsComparisonSnapshots
        ? { baseDraftExecutableDigest: workflowExecutableDigest(before.executable) }
        : {}),
      proposedExecutableDigest: workflowExecutableDigest(after.executable),
      rationale: input.rationale.trim(),
      structuralDiff: structuralDiff(before, after),
      createdAt: now(),
      provenanceState: "computed",
    };
    const commonValues = [
      proposal.id,
      proposal.workflowId,
      proposal.baseDraftRevision,
      proposal.baseLayoutRevision,
      proposal.baseVersion ?? null,
      proposal.baseExecutableDigest ?? null,
      proposal.proposedExecutableDigest,
    ];
    if (supportsCandidateSnapshots && supportsComparisonSnapshots) {
      db.prepare(
        `INSERT INTO workflow_improvement_proposals
         (id, workflow_id, base_draft_revision, base_layout_revision, base_version,
          base_executable_digest, base_draft_executable_json, base_draft_executable_digest,
          proposed_executable_digest, proposed_executable_json, source_snapshot_ids_json,
          mutations_json, structural_diff_json, rationale, created_by_json, created_at,
          provenance_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'computed')`,
      ).run(
        ...commonValues.slice(0, 6),
        canonicalWorkflowJson(before.executable),
        proposal.baseDraftExecutableDigest,
        ...commonValues.slice(6),
        canonicalWorkflowJson(after.executable),
        canonicalWorkflowJson(proposal.sourceSnapshotIds),
        canonicalWorkflowJson(proposal.mutations),
        canonicalWorkflowJson(proposal.structuralDiff),
        proposal.rationale,
        canonicalWorkflowJson(proposal.createdBy),
        proposal.createdAt,
      );
    } else if (supportsCandidateSnapshots) {
      db.prepare(
        `INSERT INTO workflow_improvement_proposals
         (id, workflow_id, base_draft_revision, base_layout_revision, base_version,
          base_executable_digest, proposed_executable_digest, proposed_executable_json,
          source_snapshot_ids_json, mutations_json, structural_diff_json, rationale,
          created_by_json, created_at, provenance_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'computed')`,
      ).run(
        ...commonValues,
        canonicalWorkflowJson(after.executable),
        canonicalWorkflowJson(proposal.sourceSnapshotIds),
        canonicalWorkflowJson(proposal.mutations),
        canonicalWorkflowJson(proposal.structuralDiff),
        proposal.rationale,
        canonicalWorkflowJson(proposal.createdBy),
        proposal.createdAt,
      );
    } else {
      db.prepare(
        `INSERT INTO workflow_improvement_proposals
         (id, workflow_id, base_draft_revision, base_layout_revision, base_version,
          base_executable_digest, proposed_executable_digest, source_snapshot_ids_json,
          mutations_json, structural_diff_json, rationale, created_by_json, created_at,
          provenance_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'computed')`,
      ).run(
        ...commonValues,
        canonicalWorkflowJson(proposal.sourceSnapshotIds),
        canonicalWorkflowJson(proposal.mutations),
        canonicalWorkflowJson(proposal.structuralDiff),
        proposal.rationale,
        canonicalWorkflowJson(proposal.createdBy),
        proposal.createdAt,
      );
    }
    return proposal;
  };

  const getProposalExecutable = (proposalId: string): WorkflowExecutableDocument | undefined => {
    if (!supportsCandidateSnapshots) return undefined;
    const row = db
      .prepare(
        `SELECT proposed_executable_json, proposed_executable_digest
         FROM workflow_improvement_proposals WHERE id = ?`,
      )
      .get(proposalId) as
      | { proposed_executable_json: string | null; proposed_executable_digest: string | null }
      | undefined;
    if (!row?.proposed_executable_json || !row.proposed_executable_digest) return undefined;
    const executable = parseJson<WorkflowExecutableDocument>(row.proposed_executable_json);
    if (
      canonicalWorkflowJson(executable) !== row.proposed_executable_json ||
      workflowExecutableDigest(executable) !== row.proposed_executable_digest
    ) {
      throw new WorkflowImprovementStoreError(
        "proposal_invalid",
        `Proposal ${proposalId} has an invalid candidate executable snapshot.`,
      );
    }
    return executable;
  };

  const getProposalBaseExecutable = (
    proposalId: string,
  ): WorkflowExecutableDocument | undefined => {
    if (!supportsComparisonSnapshots) return undefined;
    const row = db
      .prepare(
        `SELECT base_draft_executable_json, base_draft_executable_digest
         FROM workflow_improvement_proposals WHERE id = ?`,
      )
      .get(proposalId) as
      | { base_draft_executable_json: string | null; base_draft_executable_digest: string | null }
      | undefined;
    if (!row?.base_draft_executable_json || !row.base_draft_executable_digest) return undefined;
    const executable = parseJson<WorkflowExecutableDocument>(row.base_draft_executable_json);
    if (
      canonicalWorkflowJson(executable) !== row.base_draft_executable_json ||
      workflowExecutableDigest(executable) !== row.base_draft_executable_digest
    ) {
      throw new WorkflowImprovementStoreError(
        "proposal_invalid",
        `Proposal ${proposalId} has an invalid baseline executable snapshot.`,
      );
    }
    return executable;
  };

  const proposalApplicability = (proposalId: string) => {
    const proposal = getProposal(proposalId);
    if (!proposal)
      throw new WorkflowImprovementStoreError(
        "proposal_unknown",
        `Unknown proposal: ${proposalId}`,
      );
    const draft = db
      .prepare("SELECT revision, layout_revision FROM workflow_drafts WHERE workflow_id = ?")
      .get(proposal.workflowId) as { revision: number; layout_revision: number } | undefined;
    if (!draft) return { applicable: false as const, reason: "draft_changed" as const };
    const workflowRecord = db
      .prepare("SELECT active_version FROM workflow_records WHERE id = ?")
      .get(proposal.workflowId) as { active_version: number | null } | undefined;
    const activeVersion =
      workflowRecord?.active_version === null || workflowRecord?.active_version === undefined
        ? undefined
        : Number(workflowRecord.active_version);
    const version =
      activeVersion === undefined
        ? undefined
        : (db
            .prepare("SELECT digest FROM workflow_versions WHERE workflow_id = ? AND version = ?")
            .get(proposal.workflowId, activeVersion) as { digest: string } | undefined);
    return workflowProposalApplicability(proposal, {
      draftRevision: Number(draft.revision),
      layoutRevision: Number(draft.layout_revision),
      ...(activeVersion === undefined ? {} : { version: activeVersion }),
      ...(version ? { executableDigest: version.digest } : {}),
    });
  };

  const createEvaluationCase = (input: CreateEvaluationCaseInput) => {
    requireSnapshots(input.sourceSnapshotIds);
    if (!db.prepare("SELECT id FROM workflow_records WHERE id = ?").get(input.workflowId)) {
      throw new WorkflowImprovementStoreError(
        "workflow_unknown",
        `Unknown workflow: ${input.workflowId}`,
      );
    }
    if (!Number.isInteger(input.revision) || input.revision < 1 || !input.title.trim()) {
      throw new WorkflowImprovementStoreError(
        "case_invalid",
        "Evaluation cases need a positive revision and title.",
      );
    }
    const latest = db
      .prepare(
        `SELECT workflow_id, MAX(revision) AS revision
         FROM workflow_evaluation_cases WHERE id = ? GROUP BY workflow_id`,
      )
      .get(input.id) as { workflow_id: string; revision: number } | undefined;
    const expectedRevision = latest ? Number(latest.revision) + 1 : 1;
    if (
      (latest && latest.workflow_id !== input.workflowId) ||
      input.revision !== expectedRevision
    ) {
      throw new WorkflowImprovementStoreError(
        "case_invalid",
        `Evaluation case ${input.id} must append revision ${expectedRevision} for the same workflow.`,
      );
    }
    const record: WorkflowEvaluationCase = {
      ...input,
      title: input.title.trim(),
      createdAt: now(),
      provenanceState: "validated",
    };
    db.prepare(
      `INSERT INTO workflow_evaluation_cases
       (id, workflow_id, revision, title, inputs_json, expected_json, source_snapshot_ids_json,
        created_by_json, created_at, provenance_state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'validated')`,
    ).run(
      record.id,
      record.workflowId,
      record.revision,
      record.title,
      canonicalWorkflowJson(record.inputs),
      canonicalWorkflowJson(record.expected),
      canonicalWorkflowJson(record.sourceSnapshotIds),
      canonicalWorkflowJson(record.createdBy),
      record.createdAt,
    );
    return record;
  };

  const getEvaluationCase = (id: string, revision: number) => {
    const row = db
      .prepare("SELECT * FROM workflow_evaluation_cases WHERE id = ? AND revision = ?")
      .get(id, revision) as Record<string, unknown> | undefined;
    return row ? evaluationCaseFromRow(row) : undefined;
  };

  const listEvaluationCases = (workflowId: string) =>
    (
      db
        .prepare(
          "SELECT * FROM workflow_evaluation_cases WHERE workflow_id = ? ORDER BY id, revision",
        )
        .all(workflowId) as Record<string, unknown>[]
    ).map(evaluationCaseFromRow);

  const createProposalBundle = (
    proposalInput: CreateImprovementProposalInput,
    cases: readonly Omit<CreateEvaluationCaseInput, "workflowId" | "createdBy">[],
  ) =>
    transact(() => {
      const proposal = createProposal(proposalInput);
      const evaluationCases = cases.map((evaluationCase) =>
        createEvaluationCase({
          ...evaluationCase,
          workflowId: proposal.workflowId,
          createdBy: proposal.createdBy,
        }),
      );
      return { proposal, evaluationCases };
    });

  const providerEvidenceForRun = (
    runId: string,
    resolvedExecutionsJson?: unknown,
  ): {
    providerIds: string[];
    providerInstanceId?: string;
    harness: "generic_workflow_runner" | "workflow_agent_runtime";
    requiredReceiptCount: number;
    verifiedReceiptCount: number;
    complete: boolean;
    canonicalProviderOutcome?: Record<string, unknown>;
  } => {
    const resolvedJson =
      resolvedExecutionsJson ??
      (
        db
          .prepare("SELECT resolved_executions_json FROM workflow_execution_runs WHERE id = ?")
          .get(runId) as { resolved_executions_json?: unknown } | undefined
      )?.resolved_executions_json;
    if (typeof resolvedJson !== "string") {
      return {
        providerIds: [],
        harness: "generic_workflow_runner",
        requiredReceiptCount: 0,
        verifiedReceiptCount: 0,
        complete: false,
      };
    }
    const resolvedExecutions =
      parseJson<Record<string, { providerInstanceId?: unknown }>>(resolvedJson);
    const providerIds = [
      ...new Set(
        Object.values(resolvedExecutions)
          .map((execution) => execution.providerInstanceId)
          .filter((value): value is string => typeof value === "string" && value.length > 0),
      ),
    ];
    if (providerIds.length !== 1) {
      return {
        providerIds,
        harness: "generic_workflow_runner",
        requiredReceiptCount: 0,
        verifiedReceiptCount: 0,
        complete: false,
      };
    }
    const providerInstanceId = providerIds[0];
    const requiredAttempts = db
      .prepare(
        `SELECT a.id, a.step_id, a.attempt, a.attempt_fence, a.effect_id, a.execution_json,
                a.executor_id, a.result_json, a.result_digest
         FROM workflow_execution_steps s
         LEFT JOIN workflow_execution_attempts a
           ON a.run_id = s.run_id AND a.step_id = s.step_id AND a.status = 'succeeded'
         WHERE s.run_id = ? AND s.kind = 'agent' AND s.status = 'succeeded'
         ORDER BY s.ordinal, a.attempt`,
      )
      .all(runId) as Record<string, unknown>[];
    const verifiedOutcomes: Record<string, unknown>[] = [];
    for (const attempt of requiredAttempts) {
      if (!attempt.id || !attempt.executor_id || !attempt.attempt_fence) continue;
      const item = db
        .prepare(
          `SELECT id, effect_id, run_id, step_id, attempt, attempt_fence, state, session_id,
                  resolved_execution_json, boundary_event_json, result_json, result_digest
           FROM workflow_agent_executions WHERE id = ?`,
        )
        .get(String(attempt.executor_id)) as Record<string, unknown> | undefined;
      if (!item) continue;
      let execution: { providerInstanceId?: unknown };
      let result: unknown;
      let genericExecution: unknown;
      let genericResult: unknown;
      try {
        execution = parseJson(item.resolved_execution_json);
        result = parseJson(item.result_json);
        genericExecution = parseJson(attempt.execution_json);
        genericResult = parseJson(attempt.result_json);
      } catch {
        continue;
      }
      if (
        String(item.id) !== String(attempt.executor_id) ||
        String(item.effect_id) !== String(attempt.effect_id) ||
        String(item.run_id) !== runId ||
        String(item.step_id) !== String(attempt.step_id) ||
        Number(item.attempt) !== Number(attempt.attempt) ||
        String(item.attempt_fence) !== String(attempt.attempt_fence) ||
        String(item.state) !== "succeeded" ||
        item.session_id === null ||
        item.boundary_event_json === null ||
        canonicalWorkflowJson(genericExecution) !== canonicalWorkflowJson(execution) ||
        execution.providerInstanceId !== providerInstanceId ||
        !result ||
        typeof result !== "object" ||
        Array.isArray(result) ||
        (result as Record<string, unknown>).version !== 1 ||
        (result as Record<string, unknown>).status !== "succeeded" ||
        typeof (result as Record<string, unknown>).summary !== "string" ||
        !(result as Record<string, unknown>).outputs ||
        typeof (result as Record<string, unknown>).outputs !== "object" ||
        Array.isArray((result as Record<string, unknown>).outputs)
      ) {
        continue;
      }
      const receiptDigest = createHash("sha256")
        .update(canonicalWorkflowJson(result))
        .digest("hex");
      if (
        receiptDigest !== String(item.result_digest) ||
        String(attempt.result_digest) !== String(item.result_digest) ||
        canonicalWorkflowJson(genericResult) !== canonicalWorkflowJson(result)
      ) {
        continue;
      }
      const binding = db
        .prepare("SELECT provider_instance_id FROM provider_session_bindings WHERE session_id = ?")
        .get(String(item.session_id)) as { provider_instance_id: string } | undefined;
      if (binding?.provider_instance_id !== providerInstanceId) continue;
      verifiedOutcomes.push(result as Record<string, unknown>);
    }
    const requiredReceiptCount = requiredAttempts.length;
    const verifiedReceiptCount = verifiedOutcomes.length;
    const complete = requiredReceiptCount > 0 && verifiedReceiptCount === requiredReceiptCount;
    return {
      providerIds,
      ...(verifiedReceiptCount ? { providerInstanceId } : {}),
      harness: verifiedReceiptCount ? "workflow_agent_runtime" : "generic_workflow_runner",
      requiredReceiptCount,
      verifiedReceiptCount,
      complete,
      ...(complete && verifiedOutcomes.length === 1
        ? { canonicalProviderOutcome: verifiedOutcomes[0] }
        : {}),
    };
  };

  const durableObservation = (
    runId: string,
    executionRun: Record<string, unknown>,
  ): WorkflowEvaluationObservation => {
    const steps = db
      .prepare(
        `SELECT step_id, status, outputs_json FROM workflow_execution_steps
         WHERE run_id = ? ORDER BY ordinal`,
      )
      .all(runId) as Record<string, unknown>[];
    const artifacts = db
      .prepare(
        `SELECT id, step_id, kind, media_type, digest FROM workflow_execution_artifacts
         WHERE run_id = ? ORDER BY created_at, id`,
      )
      .all(runId) as Record<string, unknown>[];
    return {
      runId,
      executableDigest: String(executionRun.workflow_digest),
      outputs: parseJson(executionRun.outputs_json),
      steps: steps.map((step) => ({
        stepId: String(step.step_id),
        status: String(step.status),
        outputs: parseJson(step.outputs_json),
      })),
      artifacts: artifacts.map((artifact) => ({
        id: String(artifact.id),
        stepId: String(artifact.step_id),
        kind: String(artifact.kind),
        ...(artifact.media_type === null ? {} : { mediaType: String(artifact.media_type) }),
        digest: String(artifact.digest),
      })),
    };
  };

  const recordEvaluationAttempt = (input: RecordEvaluationAttemptInput) => {
    const proposal = getProposal(input.proposalId);
    if (!proposal) {
      throw new WorkflowImprovementStoreError(
        "proposal_unknown",
        `Unknown proposal: ${input.proposalId}`,
      );
    }
    const evaluationCase = getEvaluationCase(input.caseId, input.caseRevision);
    if (!evaluationCase) {
      throw new WorkflowImprovementStoreError(
        "case_unknown",
        `Unknown evaluation case revision: ${input.caseId}@${input.caseRevision}`,
      );
    }
    if (evaluationCase.workflowId !== proposal.workflowId) {
      throw new WorkflowImprovementStoreError(
        "attempt_invalid",
        "Evaluation case and proposal must belong to the same workflow.",
      );
    }
    const linkedJob = input.evaluationJobId
      ? ((supportsComparisonSnapshots
          ? db
              .prepare(
                `SELECT job.* FROM workflow_evaluation_jobs AS job
                 LEFT JOIN workflow_evaluation_comparisons AS comparison
                   ON comparison.id = job.comparison_id
                 WHERE job.id = ?
                   AND (
                     job.comparison_subject IS NULL OR
                     (job.comparison_subject = 'baseline' AND comparison.baseline_job_id = job.id) OR
                     (job.comparison_subject = 'candidate' AND comparison.candidate_job_id = job.id)
                   )`,
              )
              .get(input.evaluationJobId)
          : db
              .prepare("SELECT * FROM workflow_evaluation_jobs WHERE id = ?")
              .get(input.evaluationJobId)) as Record<string, unknown> | undefined)
      : undefined;
    const expectedExecutableDigest =
      linkedJob?.comparison_subject === "baseline"
        ? proposal.baseDraftExecutableDigest
        : proposal.proposedExecutableDigest;
    if (
      proposal.provenanceState !== "computed" ||
      !expectedExecutableDigest ||
      input.executableDigest !== expectedExecutableDigest
    ) {
      throw new WorkflowImprovementStoreError(
        "attempt_invalid",
        "Evaluation evidence must pin the proposal's exact store-computed subject digest.",
      );
    }
    const executionRun = db
      .prepare(
        `SELECT workflow_id, workflow_digest, status, resolved_executions_json, inputs_json,
                outputs_json
         FROM workflow_execution_runs WHERE id = ?`,
      )
      .get(input.attemptIdentity) as Record<string, unknown> | undefined;
    if (
      !executionRun ||
      String(executionRun.workflow_id) !== proposal.workflowId ||
      String(executionRun.workflow_digest) !== input.executableDigest
    ) {
      throw new WorkflowImprovementStoreError(
        "attempt_invalid",
        "Evaluation attempt identity must resolve to a generic run of the proposed executable.",
      );
    }
    const runStatus = String(executionRun.status);
    if (!new Set(["succeeded", "failed", "cancelled"]).has(runStatus)) {
      throw new WorkflowImprovementStoreError(
        "attempt_invalid",
        "Evaluation evidence can be recorded only after its generic run is terminal.",
      );
    }
    if (
      (input.status === "completed" && runStatus !== "succeeded") ||
      (input.status === "failed" && runStatus !== "failed")
    ) {
      throw new WorkflowImprovementStoreError(
        "attempt_invalid",
        "Evaluation outcome status must agree with its generic run.",
      );
    }
    const missing = new Set(input.missingEvidence);
    const allowedMissing = new Set([
      "duration_ms",
      "cost_usd",
      "intervention_count",
      "provider_instance_id",
      "artifacts",
      "outcome_acceptance",
    ]);
    if (
      missing.size !== input.missingEvidence.length ||
      input.missingEvidence.some((marker) => !allowedMissing.has(marker)) ||
      !(["recorded_replay", "isolated", "real_provider"] as const).includes(input.mode) ||
      !(["completed", "failed", "inconclusive"] as const).includes(input.status)
    ) {
      throw new WorkflowImprovementStoreError(
        "attempt_invalid",
        "Evaluation mode, status, and missing-evidence markers must be explicit and valid.",
      );
    }
    for (const value of Object.values(input.metrics)) {
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new WorkflowImprovementStoreError(
          "attempt_invalid",
          "Evaluation metrics must be finite non-negative numbers when available.",
        );
      }
    }
    const requiredMissing: Array<[keyof WorkflowEvaluationMetrics, string]> = [
      ["durationMs", "duration_ms"],
      ["costUsd", "cost_usd"],
      ["interventionCount", "intervention_count"],
    ];
    for (const [field, marker] of requiredMissing) {
      const absent = input.metrics[field] === undefined;
      if (absent !== missing.has(marker)) {
        throw new WorkflowImprovementStoreError(
          "attempt_invalid",
          `${field} and missing-evidence marker '${marker}' must be mutually exclusive and exhaustive.`,
        );
      }
    }
    if (new Set(input.artifactIds).size !== input.artifactIds.length) {
      throw new WorkflowImprovementStoreError(
        "attempt_invalid",
        "Artifact identities must be unique.",
      );
    }
    for (const artifactId of input.artifactIds) {
      const artifact = db
        .prepare("SELECT run_id FROM workflow_execution_artifacts WHERE id = ?")
        .get(artifactId) as { run_id: string } | undefined;
      if (!artifact || artifact.run_id !== input.attemptIdentity) {
        throw new WorkflowImprovementStoreError(
          "attempt_invalid",
          `Evaluation artifact ${artifactId} is not owned by run ${input.attemptIdentity}.`,
        );
      }
    }
    if (!input.executableDigest || !input.attemptIdentity || !input.outcome) {
      throw new WorkflowImprovementStoreError(
        "attempt_invalid",
        "Evaluation attempts need executable, attempt, and outcome identities.",
      );
    }
    const evaluatorFields = [
      input.evaluatorId,
      input.evaluatorVersion,
      input.observationDigest,
      input.evaluatorResultDigest,
    ];
    const hasCanonicalEvaluator = evaluatorFields.every((value) => value !== undefined);
    if (!hasCanonicalEvaluator && evaluatorFields.some((value) => value !== undefined)) {
      throw new WorkflowImprovementStoreError(
        "attempt_invalid",
        "Canonical evaluator identity, version, observation digest, and result digest are all required together.",
      );
    }
    if (hasCanonicalEvaluator) {
      if (!supportsCanonicalEvaluators) {
        throw new WorkflowImprovementStoreError(
          "attempt_invalid",
          "Canonical evaluator storage migration is not installed.",
        );
      }
      if (!input.evaluationJobId) {
        throw new WorkflowImprovementStoreError(
          "attempt_invalid",
          "Canonical evaluator acceptance requires its unique durable evaluation job.",
        );
      }
      const job = linkedJob;
      let candidateDigest: string | undefined;
      try {
        candidateDigest = job
          ? workflowExecutableDigest(parseJson(job.candidate_executable_json))
          : undefined;
      } catch {
        candidateDigest = undefined;
      }
      if (
        !job ||
        String(job.proposal_id) !== input.proposalId ||
        String(job.executable_digest) !== input.executableDigest ||
        String(job.candidate_executable_digest) !== input.executableDigest ||
        candidateDigest !== input.executableDigest ||
        String(job.case_id) !== input.caseId ||
        Number(job.case_revision) !== input.caseRevision ||
        String(job.mode) !== input.mode ||
        String(job.run_id) !== input.attemptIdentity ||
        String(job.evaluator_id) !== WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.id ||
        Number(job.evaluator_version) !== WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.version ||
        String(job.inputs_digest) !== contentDigest(parseJson(executionRun.inputs_json))
      ) {
        throw new WorkflowImprovementStoreError(
          "attempt_invalid",
          "Canonical evaluator acceptance must link the exact job, candidate, case, inputs, and run.",
        );
      }
      if (
        input.mode === "recorded_replay" &&
        (String(job.source_run_id) !== input.attemptIdentity ||
          !sourceSnapshotsContainRun(
            [...proposal.sourceSnapshotIds, ...evaluationCase.sourceSnapshotIds],
            input.attemptIdentity,
          ))
      ) {
        throw new WorkflowImprovementStoreError(
          "attempt_invalid",
          "Recorded-replay acceptance requires the exact run in the job and its pinned sources.",
        );
      }
      const parsedExpectation = workflowEvaluationExpectationSchema.safeParse(
        evaluationCase.expected,
      );
      if (
        !parsedExpectation.success ||
        new Set(parsedExpectation.data.assertions.map((assertion) => assertion.id)).size !==
          parsedExpectation.data.assertions.length
      ) {
        throw new WorkflowImprovementStoreError(
          "attempt_invalid",
          "Canonical evaluator acceptance requires a valid stored closed assertion set.",
        );
      }
      const observed = durableObservation(input.attemptIdentity, executionRun);
      const observationDigest = contentDigest(observed);
      const recomputed = evaluateWorkflowOutputAssertions({
        expectation: parsedExpectation.data,
        observation: observed,
        observationDigest,
        proposalId: input.proposalId,
        caseId: input.caseId,
        caseRevision: input.caseRevision,
      });
      const evaluatorResultDigest = contentDigest(recomputed);
      if (
        input.evaluatorId !== WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.id ||
        input.evaluatorVersion !== WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.version ||
        input.observationDigest !== observationDigest ||
        input.evaluatorResultDigest !== evaluatorResultDigest ||
        canonicalWorkflowJson(input.outcome) !== canonicalWorkflowJson(recomputed)
      ) {
        throw new WorkflowImprovementStoreError(
          "attempt_invalid",
          "Evaluation acceptance must equal the store-recomputed canonical evaluator receipt.",
        );
      }
    } else if (input.evaluationJobId) {
      if (!supportsCanonicalEvaluators) {
        throw new WorkflowImprovementStoreError(
          "attempt_invalid",
          "Durable evaluation job linkage migration is not installed.",
        );
      }
      const job = linkedJob;
      if (
        !job ||
        String(job.proposal_id) !== input.proposalId ||
        String(job.executable_digest) !== input.executableDigest ||
        String(job.case_id) !== input.caseId ||
        Number(job.case_revision) !== input.caseRevision ||
        String(job.mode) !== input.mode ||
        String(job.run_id) !== input.attemptIdentity ||
        String(job.inputs_digest) !== contentDigest(parseJson(executionRun.inputs_json))
      ) {
        throw new WorkflowImprovementStoreError(
          "attempt_invalid",
          "Evaluation evidence must link its exact durable job, case, inputs, and run.",
        );
      }
    }
    const providerEvidence = providerEvidenceForRun(
      input.attemptIdentity,
      executionRun.resolved_executions_json,
    );
    const { providerIds, canonicalProviderOutcome } = providerEvidence;
    const providerInstanceId = providerEvidence.providerInstanceId;
    const harness = providerEvidence.harness;
    if (input.mode === "real_provider") {
      if (providerIds.length > 1) {
        throw new WorkflowImprovementStoreError(
          "attempt_invalid",
          "Real-provider evaluation uses multiple provider identities and must be split into explicit attempts.",
        );
      }
      if (!providerInstanceId) {
        if (input.status !== "inconclusive" || !missing.has("provider_instance_id")) {
          throw new WorkflowImprovementStoreError(
            "attempt_invalid",
            "Real-provider evidence without a provider identity must be inconclusive and declare it missing.",
          );
        }
      } else {
        if (missing.has("provider_instance_id")) {
          throw new WorkflowImprovementStoreError(
            "attempt_invalid",
            "Available provider identity cannot also be marked missing.",
          );
        }
        if (!db.prepare("SELECT id FROM provider_instances WHERE id = ?").get(providerInstanceId)) {
          throw new WorkflowImprovementStoreError(
            "attempt_invalid",
            `Unknown provider identity on evaluation run: ${providerInstanceId}`,
          );
        }
      }
      if (hasCanonicalEvaluator) {
        if (!providerEvidence.complete) {
          throw new WorkflowImprovementStoreError(
            "attempt_invalid",
            "Real-provider acceptance requires a correlated runtime receipt for every succeeded agent step.",
          );
        }
        if (input.status !== "completed" || missing.has("outcome_acceptance")) {
          throw new WorkflowImprovementStoreError(
            "attempt_invalid",
            "Canonical evaluator acceptance must be completed and cannot also be marked missing.",
          );
        }
      } else {
        if (input.status !== "inconclusive" || !missing.has("outcome_acceptance")) {
          throw new WorkflowImprovementStoreError(
            "attempt_invalid",
            "A real-provider execution receipt is not evaluator acceptance; the attempt must remain inconclusive and declare outcome_acceptance missing.",
          );
        }
        if (canonicalProviderOutcome && runStatus === "succeeded") {
          if (
            canonicalWorkflowJson(input.outcome) !== canonicalWorkflowJson(canonicalProviderOutcome)
          ) {
            throw new WorkflowImprovementStoreError(
              "attempt_invalid",
              "Real-provider evaluation outcome must exactly match the canonical runtime result.",
            );
          }
        } else if (Object.keys(input.outcome).length) {
          throw new WorkflowImprovementStoreError(
            "attempt_invalid",
            "A real-provider attempt without one complete canonical runtime outcome cannot record a supplied overall outcome.",
          );
        }
      }
    } else if (missing.has("provider_instance_id")) {
      throw new WorkflowImprovementStoreError(
        "attempt_invalid",
        "Provider identity is not required evidence for this evaluation mode.",
      );
    } else {
      const hasAcceptance = typeof input.outcome.accepted === "boolean";
      if (hasAcceptance && !hasCanonicalEvaluator) {
        throw new WorkflowImprovementStoreError(
          "attempt_invalid",
          "Acceptance or rejection can be recorded only by the canonical evaluator.",
        );
      }
      if (hasAcceptance === missing.has("outcome_acceptance")) {
        throw new WorkflowImprovementStoreError(
          "attempt_invalid",
          "A boolean outcome.accepted and missing-evidence marker 'outcome_acceptance' must be mutually exclusive and exhaustive.",
        );
      }
      if (missing.has("outcome_acceptance") && input.status !== "inconclusive") {
        throw new WorkflowImprovementStoreError(
          "attempt_invalid",
          "Evaluation without acceptance evidence must remain inconclusive.",
        );
      }
    }
    const record: WorkflowEvaluationAttempt = {
      id: newId("workflow-evaluation"),
      ...input,
      ...(input.mode === "real_provider" && providerInstanceId ? { providerInstanceId } : {}),
      harness,
      observedAt: now(),
      provenanceState: "grounded",
    };
    const commonAttemptValues = [
      record.id,
      record.proposalId,
      record.executableDigest,
      record.caseId,
      record.caseRevision,
      record.mode,
      record.attemptIdentity,
      record.providerInstanceId ?? null,
      record.harness ?? null,
      record.status,
      canonicalWorkflowJson(record.outcome),
      canonicalWorkflowJson(record.metrics),
      canonicalWorkflowJson(record.artifactIds),
      canonicalWorkflowJson(record.missingEvidence),
    ];
    if (supportsCanonicalEvaluators) {
      db.prepare(
        `INSERT INTO workflow_evaluation_attempts
         (id, evaluation_job_id, proposal_id, executable_digest, case_id, case_revision, mode, attempt_identity,
          provider_instance_id, harness, status, outcome_json, metrics_json, artifact_ids_json,
          missing_evidence_json, evaluator_id, evaluator_version, observation_digest,
          evaluator_result_digest, observed_at, provenance_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'grounded')`,
      ).run(
        record.id,
        record.evaluationJobId ?? null,
        ...commonAttemptValues.slice(1),
        record.evaluatorId ?? null,
        record.evaluatorVersion ?? null,
        record.observationDigest ?? null,
        record.evaluatorResultDigest ?? null,
        record.observedAt,
      );
    } else {
      db.prepare(
        `INSERT INTO workflow_evaluation_attempts
         (id, proposal_id, executable_digest, case_id, case_revision, mode, attempt_identity,
          provider_instance_id, harness, status, outcome_json, metrics_json, artifact_ids_json,
          missing_evidence_json, observed_at, provenance_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'grounded')`,
      ).run(...commonAttemptValues, record.observedAt);
    }
    return record;
  };

  const getEvaluationAttempt = (id: string) => {
    const row = db.prepare("SELECT * FROM workflow_evaluation_attempts WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? evaluationAttemptFromRow(row) : undefined;
  };

  return {
    resolveSourceSnapshot,
    resolveSourceMaterial,
    resolveUnboundSourceMaterial,
    getSourceSnapshot,
    sourceSnapshotsContainRun,
    createProposal,
    getProposalExecutable,
    getProposalBaseExecutable,
    getProposal,
    listProposals,
    proposalApplicability,
    createEvaluationCase,
    createProposalBundle,
    getEvaluationCase,
    listEvaluationCases,
    getVerifiedProviderEvidence: (runId: string) => providerEvidenceForRun(runId),
    recordEvaluationAttempt,
    getEvaluationAttempt,
  };
}

export type WorkflowImprovementStore = ReturnType<typeof createWorkflowImprovementStore>;
