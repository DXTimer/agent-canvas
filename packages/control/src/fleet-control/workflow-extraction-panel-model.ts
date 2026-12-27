import type {
  FilesystemContextRecord,
  ReserveWorkflowExtractionRequest,
  SessionRecord,
  WorkflowExtractionJob,
  WorkflowExtractionSourcePlan,
  WorkflowImprovementSourceSelection,
} from "@agent-canvas/shared";

export type WorkflowExtractionSourceRole = "unused" | "included" | "excluded";

export type WorkflowExtractionSessionSource = {
  selection: Extract<WorkflowImprovementSourceSelection, { kind: "session" }>;
  label: string;
  description: string;
};

export type WorkflowExtractionReservationInput = {
  idempotencyKey: string;
  targetWorkflowId: string;
  authoringContextId?: string;
  sourcePlan: WorkflowExtractionSourcePlan;
  retainText: string;
  omitText: string;
};

export type WorkflowExtractionReservationResult =
  | { ok: true; request: ReserveWorkflowExtractionRequest }
  | { ok: false; errors: readonly string[] };

const MAX_INCLUDED_SOURCES = 5;
const MAX_EXCLUDED_SOURCES = 20;
const MAX_DIRECTIVES = 20;
const MAX_DIRECTIVE_LENGTH = 2_000;
const MAX_ID_LENGTH = 200;
const MAX_REQUEST_BYTES = 64 * 1_024;

export function workflowExtractionSourceKey(selection: WorkflowImprovementSourceSelection) {
  return selection.kind === "session"
    ? `session:${selection.sessionId}`
    : `workflow_run:${selection.runId}`;
}

export function workflowExtractionSessionSources(
  sessions: readonly SessionRecord[],
  contexts: readonly FilesystemContextRecord[],
): WorkflowExtractionSessionSource[] {
  const contextByPlacement = new Map(
    contexts.map((context) => [`${context.hostId}\u0000${context.id}`, context]),
  );
  return sessions
    .flatMap((session) => {
      const context = contextByPlacement.get(`${session.hostId}\u0000${session.contextId}`);
      if (!context) return [];
      return [
        {
          selection: { kind: "session" as const, sessionId: session.id },
          label: session.title || "Untitled session",
          description: `${context.label} · ${session.status}`,
          updatedAt: session.updatedAt,
        },
      ];
    })
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .map(({ updatedAt: _updatedAt, ...source }) => source);
}

export function workflowExtractionSourceRole(
  plan: WorkflowExtractionSourcePlan,
  selection: WorkflowImprovementSourceSelection,
): WorkflowExtractionSourceRole {
  const key = workflowExtractionSourceKey(selection);
  if (plan.included.some((candidate) => workflowExtractionSourceKey(candidate) === key)) {
    return "included";
  }
  if (plan.excluded.some((candidate) => workflowExtractionSourceKey(candidate) === key)) {
    return "excluded";
  }
  return "unused";
}

export function assignWorkflowExtractionSource(
  plan: WorkflowExtractionSourcePlan,
  selection: WorkflowImprovementSourceSelection,
  role: WorkflowExtractionSourceRole,
): { plan: WorkflowExtractionSourcePlan; error?: string } {
  const key = workflowExtractionSourceKey(selection);
  const withoutSelection = {
    included: plan.included.filter((candidate) => workflowExtractionSourceKey(candidate) !== key),
    excluded: plan.excluded.filter((candidate) => workflowExtractionSourceKey(candidate) !== key),
  };
  if (role === "unused") return { plan: withoutSelection };
  if (role === "included" && withoutSelection.included.length >= MAX_INCLUDED_SOURCES) {
    return { plan, error: "Include at most 5 source sessions." };
  }
  if (role === "excluded" && withoutSelection.excluded.length >= MAX_EXCLUDED_SOURCES) {
    return { plan, error: "Exclude at most 20 source sessions." };
  }
  return {
    plan: {
      included:
        role === "included" ? [...withoutSelection.included, selection] : withoutSelection.included,
      excluded:
        role === "excluded" ? [...withoutSelection.excluded, selection] : withoutSelection.excluded,
    },
  };
}

export function parseWorkflowExtractionDirectives(value: string) {
  return value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function sortWorkflowExtractionJobs(jobs: readonly WorkflowExtractionJob[]) {
  return [...jobs].sort(
    (left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id),
  );
}

/** Preserve an explicit valid deep-link; otherwise prefer the newest reserved job, then newest. */
export function selectWorkflowExtractionJobId(input: {
  jobs: readonly WorkflowExtractionJob[];
  authoringContextId?: string;
  selectedExtractionId?: string;
}) {
  const jobs = sortWorkflowExtractionJobs(
    input.authoringContextId
      ? input.jobs.filter((job) => job.authoringContextId === input.authoringContextId)
      : input.jobs,
  );
  if (input.selectedExtractionId && jobs.some((job) => job.id === input.selectedExtractionId)) {
    return input.selectedExtractionId;
  }
  return jobs.find((job) => job.state === "reserved")?.id ?? jobs[0]?.id;
}

export function upsertWorkflowExtractionJob(
  jobs: readonly WorkflowExtractionJob[],
  job: WorkflowExtractionJob,
) {
  return sortWorkflowExtractionJobs([job, ...jobs.filter((candidate) => candidate.id !== job.id)]);
}

function selectionId(selection: WorkflowImprovementSourceSelection) {
  return selection.kind === "session" ? selection.sessionId : selection.runId;
}

function validateSelections(
  label: string,
  selections: readonly WorkflowImprovementSourceSelection[],
  maximum: number,
  errors: string[],
) {
  if (selections.length > maximum) errors.push(`${label} may contain at most ${maximum} sources.`);
  const keys = selections.map(workflowExtractionSourceKey);
  if (new Set(keys).size !== keys.length) errors.push(`${label} contains a duplicate source.`);
  if (selections.some((selection) => !selectionId(selection).trim())) {
    errors.push(`${label} contains a source with no ID.`);
  }
  if (selections.some((selection) => selectionId(selection).length > MAX_ID_LENGTH)) {
    errors.push(`${label} contains a source ID longer than ${MAX_ID_LENGTH} characters.`);
  }
}

function validateDirectives(label: string, directives: readonly string[], errors: string[]) {
  if (directives.length > MAX_DIRECTIVES) {
    errors.push(`${label} guidance may contain at most ${MAX_DIRECTIVES} lines.`);
  }
  if (new Set(directives).size !== directives.length) {
    errors.push(`${label} guidance contains a duplicate line.`);
  }
  if (directives.some((directive) => directive.length > MAX_DIRECTIVE_LENGTH)) {
    errors.push(`${label} guidance lines may not exceed ${MAX_DIRECTIVE_LENGTH} characters.`);
  }
}

export function buildWorkflowExtractionReservation(
  input: WorkflowExtractionReservationInput,
): WorkflowExtractionReservationResult {
  const idempotencyKey = input.idempotencyKey.trim();
  const targetWorkflowId = input.targetWorkflowId.trim();
  const authoringContextId = input.authoringContextId?.trim() ?? "";
  const retain = parseWorkflowExtractionDirectives(input.retainText);
  const omit = parseWorkflowExtractionDirectives(input.omitText);
  const errors: string[] = [];

  if (!idempotencyKey) errors.push("A reservation idempotency key is required.");
  if (idempotencyKey.length > MAX_ID_LENGTH) {
    errors.push(`The reservation idempotency key may not exceed ${MAX_ID_LENGTH} characters.`);
  }
  if (!targetWorkflowId) errors.push("Enter a new workflow ID.");
  if (targetWorkflowId.length > MAX_ID_LENGTH) {
    errors.push(`The workflow ID may not exceed ${MAX_ID_LENGTH} characters.`);
  }
  if (!authoringContextId) errors.push("Select an available authoring context.");
  if (authoringContextId.length > MAX_ID_LENGTH) {
    errors.push(`The authoring context ID may not exceed ${MAX_ID_LENGTH} characters.`);
  }
  if (input.sourcePlan.included.length === 0) {
    errors.push("Include at least 1 source session.");
  }
  validateSelections("Included sources", input.sourcePlan.included, MAX_INCLUDED_SOURCES, errors);
  validateSelections("Excluded sources", input.sourcePlan.excluded, MAX_EXCLUDED_SOURCES, errors);
  const includedKeys = new Set(input.sourcePlan.included.map(workflowExtractionSourceKey));
  if (
    input.sourcePlan.excluded.some((selection) =>
      includedKeys.has(workflowExtractionSourceKey(selection)),
    )
  ) {
    errors.push("A source cannot be both included and excluded.");
  }
  validateDirectives("Retain", retain, errors);
  validateDirectives("Omit", omit, errors);

  const request: ReserveWorkflowExtractionRequest = {
    idempotencyKey,
    targetWorkflowId,
    authoringContextId,
    sourcePlan: {
      included: [...input.sourcePlan.included],
      excluded: [...input.sourcePlan.excluded],
    },
    directives: { retain, omit },
  };
  if (new TextEncoder().encode(JSON.stringify(request)).byteLength >= MAX_REQUEST_BYTES) {
    errors.push("The extraction request must be smaller than 64 KiB.");
  }
  return errors.length ? { ok: false, errors } : { ok: true, request };
}
