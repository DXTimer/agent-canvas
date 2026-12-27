import { createHash } from "node:crypto";
import {
  canonicalWorkflowJson,
  validateWorkflowControlReferences,
  workflowCanonicalDigest,
  workflowExecutableDigest,
  type StartWorkflowExecutionRequest,
  type WorkflowActionEvaluationMode,
  type WorkflowActionRunPurpose,
  type WorkflowActor,
  type WorkflowControlClosureSnapshot,
  type WorkflowControlLimits,
  type WorkflowExecutionRun,
  type WorkflowExecutionSelection,
  type WorkflowExecutionVersionSnapshot,
  type WorkflowResolvedActionSnapshot,
  type WorkflowResolvedExecutionSnapshot,
  type WorkflowVersionReference,
} from "@agent-canvas/shared";
import { workflowAuthoredExecutableDocumentSchema } from "@agent-canvas/shared/schemas/workflow-authoring";
import { startWorkflowExecutionRequestSchema } from "@agent-canvas/shared/schemas/workflow-execution";
import { buildWorkflowInvocationPreparedSnapshot } from "./invocation-prepared-builder";
import {
  workflowInvocationChildProvenance,
  workflowInvocationChildRunId,
  type WorkflowInvocationReservation,
  type WorkflowInvocationRootPacks,
  type WorkflowInvocationStore,
} from "./invocation-store";
import {
  workflowControlRuntimeAdmission,
  workflowPrimitivesRuntimeAdmission,
} from "./runtime-admission";
import type { WorkflowPreparedSnapshot, WorkflowScheduler } from "./scheduler";
import type { WorkflowExecutionStore } from "./execution-store";

export type WorkflowInvocationResolutionEntry = {
  reference: WorkflowVersionReference;
  versionDigest: string;
  resolvedExecutions: Readonly<Record<string, WorkflowResolvedExecutionSnapshot>>;
  resolvedActions: Readonly<Record<string, WorkflowResolvedActionSnapshot>>;
  digest: string;
};

export type WorkflowInvocationRootResolutionPack = {
  version: 1;
  execution: WorkflowExecutionSelection;
  runPurpose: WorkflowActionRunPurpose;
  evaluationMode?: WorkflowActionEvaluationMode;
  versions: readonly WorkflowInvocationResolutionEntry[];
  digest: string;
};

export class WorkflowInvocationOrchestratorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowInvocationOrchestratorError";
  }
}

const SYSTEM_ACTOR: WorkflowActor = { kind: "system", id: "workflow-invocation" };

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

function exactPackDigest(value: unknown): string {
  return `sha256:${sha256(value)}`;
}

function referenceKey(reference: WorkflowVersionReference): string {
  return `${reference.workflowId}@${reference.version}:${reference.digest}`;
}

function assertExactKeys(value: unknown, expected: readonly string[], label: string): void {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    canonicalWorkflowJson(Object.keys(value).sort()) !== canonicalWorkflowJson([...expected].sort())
  ) {
    throw new WorkflowInvocationOrchestratorError(`${label} has an invalid exact shape.`);
  }
}

function assertExactKeysWithOptional(
  value: unknown,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): void {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    required.some((key) => !Object.prototype.hasOwnProperty.call(value, key)) ||
    Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))
  ) {
    throw new WorkflowInvocationOrchestratorError(`${label} has an invalid exact shape.`);
  }
}

function assertExternalEventProvenance(value: unknown, label: string): void {
  assertExactKeys(
    value,
    [
      "kind",
      "version",
      "dispatch_id",
      "message_id",
      "release_id",
      "release_digest",
      "source_id",
      "trigger_id",
      "payload",
    ],
    label,
  );
  const event = value as Record<string, unknown>;
  if (
    event.kind !== "herald_generic_webhook" ||
    event.version !== 3 ||
    typeof event.dispatch_id !== "string" ||
    typeof event.message_id !== "string" ||
    typeof event.release_id !== "string" ||
    typeof event.release_digest !== "string" ||
    typeof event.source_id !== "string" ||
    typeof event.trigger_id !== "string"
  ) {
    throw new WorkflowInvocationOrchestratorError(
      `${label} has invalid Herald webhook identity fields.`,
    );
  }
  assertExactKeys(event.payload, ["inputs", "claims"], `${label}.payload`);
  const payload = event.payload as Record<string, unknown>;
  if (
    typeof payload.inputs !== "object" ||
    payload.inputs === null ||
    Array.isArray(payload.inputs) ||
    !Array.isArray(payload.claims) ||
    payload.claims.some(
      (claim) => typeof claim !== "object" || claim === null || Array.isArray(claim),
    )
  ) {
    throw new WorkflowInvocationOrchestratorError(`${label}.payload has invalid values.`);
  }
}

function validateReference(reference: WorkflowVersionReference, label: string): void {
  assertExactKeys(reference, ["workflowId", "version", "digest"], label);
  if (
    !reference.workflowId.trim() ||
    !Number.isSafeInteger(reference.version) ||
    reference.version < 1 ||
    !reference.digest.trim()
  ) {
    throw new WorkflowInvocationOrchestratorError(`${label} has an invalid identity.`);
  }
}

function validateRootLaunchMetadata(input: {
  execution: WorkflowExecutionSelection;
  runPurpose: WorkflowActionRunPurpose;
  evaluationMode?: WorkflowActionEvaluationMode;
}): void {
  const execution = startWorkflowExecutionRequestSchema.safeParse({
    workflowId: "sealed-invocation-root",
    inputs: {},
    execution: input.execution,
  });
  const hasEvaluationMode = Object.prototype.hasOwnProperty.call(input, "evaluationMode");
  if (!execution.success) {
    throw new WorkflowInvocationOrchestratorError(
      "Root resolution pack has an invalid execution selection.",
    );
  }
  if (
    !["manual", "external_event", "evaluation"].includes(input.runPurpose) ||
    (input.runPurpose === "evaluation") !== hasEvaluationMode ||
    (hasEvaluationMode && !["isolated", "real_provider"].includes(input.evaluationMode!))
  ) {
    throw new WorkflowInvocationOrchestratorError(
      "Root resolution pack has an invalid run purpose or evaluation mode.",
    );
  }
}

function unsignedResolutionEntry(entry: WorkflowInvocationResolutionEntry) {
  return {
    reference: entry.reference,
    versionDigest: entry.versionDigest,
    resolvedExecutions: entry.resolvedExecutions,
    resolvedActions: entry.resolvedActions,
  };
}

function unsignedResolutionPack(pack: WorkflowInvocationRootResolutionPack) {
  return {
    version: pack.version,
    execution: pack.execution,
    runPurpose: pack.runPurpose,
    ...(pack.evaluationMode ? { evaluationMode: pack.evaluationMode } : {}),
    versions: pack.versions,
  };
}

export function workflowInvocationResolutionEntry(input: {
  reference: WorkflowVersionReference;
  version: WorkflowExecutionVersionSnapshot;
  resolvedExecutions: Readonly<Record<string, WorkflowResolvedExecutionSnapshot>>;
  resolvedActions: Readonly<Record<string, WorkflowResolvedActionSnapshot>>;
}): WorkflowInvocationResolutionEntry {
  if (
    input.reference.workflowId !== input.version.workflowId ||
    input.reference.version !== input.version.version ||
    input.reference.digest !== input.version.digest
  ) {
    throw new WorkflowInvocationOrchestratorError(
      `Resolution entry ${referenceKey(input.reference)} does not match its retained version.`,
    );
  }
  const entry = {
    reference: input.reference,
    versionDigest: sha256(input.version),
    resolvedExecutions: input.resolvedExecutions,
    resolvedActions: input.resolvedActions,
  };
  return { ...entry, digest: sha256(entry) };
}

export function buildWorkflowInvocationRootResolutionPack(input: {
  execution: WorkflowExecutionSelection;
  runPurpose: WorkflowActionRunPurpose;
  evaluationMode?: WorkflowActionEvaluationMode;
  versions: readonly WorkflowInvocationResolutionEntry[];
}): WorkflowInvocationRootResolutionPack {
  validateRootLaunchMetadata(input);
  const versions = input.versions.map((entry) => structuredClone(entry));
  if (new Set(versions.map((entry) => referenceKey(entry.reference))).size !== versions.length) {
    throw new WorkflowInvocationOrchestratorError("Root resolution entries must be unique.");
  }
  for (const entry of versions) {
    assertExactKeys(
      entry,
      ["reference", "versionDigest", "resolvedExecutions", "resolvedActions", "digest"],
      "Resolution entry",
    );
    validateReference(entry.reference, "Resolution entry reference");
    if (entry.digest !== sha256(unsignedResolutionEntry(entry))) {
      throw new WorkflowInvocationOrchestratorError(
        `Resolution entry ${referenceKey(entry.reference)} has invalid exact bytes.`,
      );
    }
  }
  const pack = {
    version: 1 as const,
    execution: structuredClone(input.execution),
    runPurpose: input.runPurpose,
    ...(input.evaluationMode ? { evaluationMode: input.evaluationMode } : {}),
    versions,
  };
  return { ...pack, digest: sha256(pack) };
}

function versionSnapshot(input: {
  reference: WorkflowVersionReference;
  sourceDraftRevision: number;
  executableSnapshot: string;
  executable: WorkflowExecutionVersionSnapshot["executable"];
}): WorkflowExecutionVersionSnapshot {
  return {
    workflowId: input.reference.workflowId,
    version: input.reference.version,
    digest: input.reference.digest,
    sourceDraftRevision: input.sourceDraftRevision,
    executableSnapshot: input.executableSnapshot,
    executable: input.executable,
  };
}

function validateVersion(version: WorkflowExecutionVersionSnapshot, label: string): void {
  assertExactKeys(
    version,
    ["workflowId", "version", "digest", "sourceDraftRevision", "executableSnapshot", "executable"],
    label,
  );
  if (
    !version.workflowId.trim() ||
    !Number.isSafeInteger(version.version) ||
    version.version < 1 ||
    !Number.isSafeInteger(version.sourceDraftRevision) ||
    version.sourceDraftRevision < 0 ||
    !workflowAuthoredExecutableDocumentSchema.safeParse(version.executable).success ||
    version.executableSnapshot !== canonicalWorkflowJson(version.executable) ||
    version.digest !== workflowExecutableDigest(version.executable)
  ) {
    throw new WorkflowInvocationOrchestratorError(`${label} has invalid immutable bytes.`);
  }
}

function validateClosure(
  closure: WorkflowControlClosureSnapshot,
  rootVersion: WorkflowExecutionVersionSnapshot,
): Map<string, WorkflowExecutionVersionSnapshot> {
  assertExactKeys(
    closure,
    ["version", "root", "versions", "eventContracts", "integrations", "limits", "digest"],
    "Root workflow closure",
  );
  validateReference(closure.root, "Root workflow closure reference");
  const unsigned = {
    version: closure.version,
    root: closure.root,
    versions: closure.versions,
    eventContracts: closure.eventContracts,
    integrations: closure.integrations,
    limits: closure.limits,
  };
  if (closure.version !== 1 || closure.digest !== workflowCanonicalDigest(unsigned)) {
    throw new WorkflowInvocationOrchestratorError("Root workflow closure has an invalid digest.");
  }
  validateVersion(rootVersion, "Root workflow version");
  if (referenceKey(closure.root) !== referenceKey(rootVersion)) {
    throw new WorkflowInvocationOrchestratorError(
      "Root workflow closure does not match the admitted root version.",
    );
  }
  const versions = new Map<string, WorkflowExecutionVersionSnapshot>();
  versions.set(referenceKey(closure.root), rootVersion);
  for (const retained of closure.versions) {
    assertExactKeys(
      retained,
      ["reference", "sourceDraftRevision", "executableSnapshot", "executable"],
      "Retained workflow closure version",
    );
    validateReference(retained.reference, "Retained workflow closure reference");
    const version = versionSnapshot(retained);
    validateVersion(version, `Retained workflow ${referenceKey(retained.reference)}`);
    if (referenceKey(retained.reference) === referenceKey(closure.root)) {
      throw new WorkflowInvocationOrchestratorError("Root closure repeats its root version.");
    }
    if (versions.has(referenceKey(retained.reference))) {
      throw new WorkflowInvocationOrchestratorError("Root closure contains duplicate versions.");
    }
    versions.set(referenceKey(retained.reference), version);
  }
  const catalogVersions = [...versions.values()].map((version) => ({
    ...version,
    activatedBy: SYSTEM_ACTOR,
    activatedAt: "1970-01-01T00:00:00.000Z",
  }));
  const controlIssues = validateWorkflowControlReferences({
    workflowId: rootVersion.workflowId,
    executable: rootVersion.executable,
    catalog: {
      versions: catalogVersions,
      eventContracts: closure.eventContracts,
      integrations: closure.integrations,
    },
    limits: closure.limits,
  });
  const blockingIssue = controlIssues.find((issue) => issue.severity === "error");
  if (blockingIssue) {
    throw new WorkflowInvocationOrchestratorError(
      `Root closure failed control validation: ${blockingIssue.message}`,
    );
  }
  const reachable = new Set<string>([referenceKey(closure.root)]);
  const visit = (version: WorkflowExecutionVersionSnapshot) => {
    for (const step of version.executable.steps) {
      const targets =
        step.kind === "event_loop"
          ? step.handlers.map((handler) => handler.target)
          : step.kind === "invoke" || step.kind === "repeat"
            ? [step.target]
            : [];
      for (const target of targets) {
        if (!("workflowId" in target))
          throw new WorkflowInvocationOrchestratorError(
            "Uncompiled handler reference in an execution snapshot.",
          );
        const key = referenceKey(target);
        const child = versions.get(key);
        if (!child) {
          throw new WorkflowInvocationOrchestratorError(
            `Root closure is missing invoked workflow ${key}.`,
          );
        }
        if (reachable.has(key)) continue;
        reachable.add(key);
        visit(child);
      }
    }
  };
  visit(rootVersion);
  if (reachable.size !== versions.size) {
    throw new WorkflowInvocationOrchestratorError(
      "Root closure contains an unreachable retained workflow version.",
    );
  }
  return versions;
}

function validateLimits(limits: WorkflowControlLimits): void {
  assertExactKeys(
    limits,
    ["maxInvocationDepth", "maxTotalChildRuns", "maxRepeatIterations", "maxControlTimeoutMs"],
    "Root control limits",
  );
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new WorkflowInvocationOrchestratorError(`Root control limit ${name} is invalid.`);
    }
  }
}

function validateResolutionPack(
  pack: WorkflowInvocationRootResolutionPack,
  versions: ReadonlyMap<string, WorkflowExecutionVersionSnapshot>,
): Map<string, WorkflowInvocationResolutionEntry> {
  const hasEvaluationMode = typeof pack === "object" && pack !== null && "evaluationMode" in pack;
  assertExactKeys(
    pack,
    [
      "version",
      "execution",
      "runPurpose",
      ...(hasEvaluationMode ? ["evaluationMode"] : []),
      "versions",
      "digest",
    ],
    "Root resolution pack",
  );
  validateRootLaunchMetadata(pack);
  if (pack.version !== 1 || pack.digest !== sha256(unsignedResolutionPack(pack))) {
    throw new WorkflowInvocationOrchestratorError("Root resolution pack has an invalid digest.");
  }
  const entries = new Map<string, WorkflowInvocationResolutionEntry>();
  for (const entry of pack.versions) {
    assertExactKeys(
      entry,
      ["reference", "versionDigest", "resolvedExecutions", "resolvedActions", "digest"],
      "Root resolution entry",
    );
    validateReference(entry.reference, "Root resolution entry reference");
    const key = referenceKey(entry.reference);
    const version = versions.get(key);
    if (
      !version ||
      entries.has(key) ||
      entry.versionDigest !== sha256(version) ||
      entry.digest !== sha256(unsignedResolutionEntry(entry))
    ) {
      throw new WorkflowInvocationOrchestratorError(
        `Root resolution entry ${key} does not match the sealed closure.`,
      );
    }
    entries.set(key, entry);
  }
  if (entries.size !== versions.size) {
    throw new WorkflowInvocationOrchestratorError(
      "Root resolution pack does not cover the exact workflow closure.",
    );
  }
  return entries;
}

function parseStoredAuthority(input: {
  packs: WorkflowInvocationRootPacks;
  rootVersion: WorkflowExecutionVersionSnapshot;
}): {
  closure: WorkflowControlClosureSnapshot;
  resolution: WorkflowInvocationRootResolutionPack;
  versions: Map<string, WorkflowExecutionVersionSnapshot>;
  entries: Map<string, WorkflowInvocationResolutionEntry>;
} {
  const closure = JSON.parse(input.packs.closureJson) as WorkflowControlClosureSnapshot;
  const resolution = JSON.parse(input.packs.resolutionJson) as WorkflowInvocationRootResolutionPack;
  if (
    input.packs.closureDigest !== exactPackDigest(closure) ||
    input.packs.resolutionDigest !== exactPackDigest(resolution)
  ) {
    throw new WorkflowInvocationOrchestratorError("Stored root authority packs have drifted.");
  }
  const versions = validateClosure(closure, input.rootVersion);
  validateLimits(closure.limits);
  const entries = validateResolutionPack(resolution, versions);
  return { closure, resolution, versions, entries };
}

/**
 * Read-only validation boundary for durable invocation-root authority. It binds
 * the immutable root provenance to both exact stored packs before returning any
 * parsed authority to orchestration or public projection callers.
 */
export function inspectWorkflowInvocationStoredAuthority(input: {
  packs: WorkflowInvocationRootPacks;
  root: WorkflowExecutionRun;
}) {
  assertExactKeysWithOptional(
    input.root.triggerProvenance,
    ["kind", "version", "rootRunId", "closureDigest", "resolutionDigest"],
    ["event"],
    "Invocation root provenance",
  );
  const provenance = input.root.triggerProvenance!;
  if (provenance.event !== undefined) {
    const event = provenance.event as Record<string, unknown>;
    if (event?.kind === "workflow_keyed_instance") {
      assertExactKeys(event, ["kind", "key"], "Keyed workflow provenance");
      if (
        input.root.versionSnapshot.executable.documentSchemaVersion !== 5 ||
        typeof event.key !== "string" ||
        !event.key.trim()
      )
        throw new WorkflowInvocationOrchestratorError(
          "Keyed workflow provenance requires a schema-v5 root and entity key.",
        );
    } else if (event?.kind === "workflow_event_handler") {
      assertExactKeys(event, ["kind", "rootRunId", "fence", "target"], "Event handler provenance");
      const target = event.target as WorkflowVersionReference;
      validateReference(target, "Event handler target");
      if (
        typeof event.rootRunId !== "string" ||
        !event.rootRunId.trim() ||
        typeof event.fence !== "string" ||
        !event.fence.trim() ||
        target.workflowId !== input.root.workflowId ||
        target.version !== input.root.workflowVersion ||
        target.digest !== input.root.workflowDigest
      )
        throw new WorkflowInvocationOrchestratorError(
          "Event handler provenance does not match its pinned execution identity.",
        );
    } else assertExternalEventProvenance(provenance.event, "Invocation root provenance.event");
  }
  if (
    provenance.kind !== "workflow_invocation_root" ||
    provenance.version !== 1 ||
    provenance.rootRunId !== input.root.id ||
    input.packs.rootRunId !== input.root.id ||
    provenance.closureDigest !== input.packs.closureDigest ||
    provenance.resolutionDigest !== input.packs.resolutionDigest
  ) {
    throw new WorkflowInvocationOrchestratorError(
      `Invocation root ${input.root.id} does not match its sealed authority provenance.`,
    );
  }
  const authority = parseStoredAuthority({
    packs: input.packs,
    rootVersion: input.root.versionSnapshot,
  });
  const rootEntry = authority.entries.get(referenceKey(authority.closure.root));
  if (
    !rootEntry ||
    canonicalWorkflowJson(input.root.resolvedExecutions) !==
      canonicalWorkflowJson(rootEntry.resolvedExecutions) ||
    canonicalWorkflowJson(input.root.resolvedActions) !==
      canonicalWorkflowJson(rootEntry.resolvedActions)
  ) {
    throw new WorkflowInvocationOrchestratorError(
      `Invocation root ${input.root.id} does not match its sealed root resolution.`,
    );
  }
  return authority;
}

function invocationInputs(run: WorkflowExecutionRun, stepId: string): Record<string, unknown> {
  const step = run.steps.find((candidate) => candidate.stepId === stepId);
  const definition = run.versionSnapshot.executable.steps.find(
    (candidate) => candidate.id === stepId,
  );
  if (!step || !definition || definition.kind !== "invoke") {
    throw new WorkflowInvocationOrchestratorError(`Run ${run.id} has no exact invoke ${stepId}.`);
  }
  const inputs: Record<string, unknown> = {};
  for (const binding of definition.inputBindings) {
    if (binding.stepInputId in step.inputs) {
      inputs[binding.workflowInputId] = step.inputs[binding.stepInputId];
    }
  }
  return inputs;
}

function invocationDepth(
  reservation: Pick<WorkflowInvocationReservation, "parentRunId" | "rootRunId">,
  byChildRunId: ReadonlyMap<string, WorkflowInvocationReservation>,
): number {
  let depth = 1;
  let parentRunId = reservation.parentRunId;
  const seen = new Set<string>();
  while (parentRunId !== reservation.rootRunId) {
    if (seen.has(parentRunId)) {
      throw new WorkflowInvocationOrchestratorError("Invocation ancestry is cyclic.");
    }
    seen.add(parentRunId);
    const parent = byChildRunId.get(parentRunId);
    if (!parent || parent.rootRunId !== reservation.rootRunId) {
      throw new WorkflowInvocationOrchestratorError("Invocation ancestry escaped its root run.");
    }
    depth += 1;
    parentRunId = parent.parentRunId;
  }
  return depth;
}

export function createWorkflowInvocationOrchestrator(input: {
  invocations: WorkflowInvocationStore;
  runs: WorkflowExecutionStore;
  scheduler: WorkflowScheduler;
  now: () => string;
  ownerId: string;
  leaseMs?: number;
}) {
  const leaseMs = input.leaseMs ?? 30_000;
  if (!input.ownerId.trim() || !Number.isSafeInteger(leaseMs) || leaseMs < 1) {
    throw new WorkflowInvocationOrchestratorError(
      "Invocation worker identity or lease is invalid.",
    );
  }

  const startRoot = async (start: {
    runId: string;
    request: StartWorkflowExecutionRequest;
    actor: WorkflowActor;
    version: WorkflowExecutionVersionSnapshot;
    prepared: WorkflowPreparedSnapshot;
    closure: WorkflowControlClosureSnapshot;
    resolution: WorkflowInvocationRootResolutionPack;
    triggerProvenance?: Record<string, unknown>;
  }): Promise<WorkflowExecutionRun> => {
    const versions = validateClosure(start.closure, start.version);
    validateLimits(start.closure.limits);
    const entries = validateResolutionPack(start.resolution, versions);
    const rootEntry = entries.get(referenceKey(start.closure.root))!;
    if (
      start.request.workflowId !== start.version.workflowId ||
      start.request.version !== start.version.version ||
      canonicalWorkflowJson(start.request.execution) !==
        canonicalWorkflowJson(start.resolution.execution) ||
      start.prepared.versionDigest !== rootEntry.versionDigest ||
      start.prepared.runPurpose !== start.resolution.runPurpose ||
      start.prepared.evaluationMode !== start.resolution.evaluationMode ||
      canonicalWorkflowJson(start.prepared.resolvedExecutions) !==
        canonicalWorkflowJson(rootEntry.resolvedExecutions) ||
      canonicalWorkflowJson(start.prepared.resolvedActions) !==
        canonicalWorkflowJson(rootEntry.resolvedActions)
    ) {
      throw new WorkflowInvocationOrchestratorError(
        "Root request and prepared resolution do not match the sealed authority.",
      );
    }
    const triggerProvenance = {
      kind: "workflow_invocation_root",
      version: 1,
      rootRunId: start.runId,
      closureDigest: exactPackDigest(start.closure),
      resolutionDigest: exactPackDigest(start.resolution),
      ...(start.triggerProvenance ? { event: start.triggerProvenance } : {}),
    };
    const existing = input.runs.getRun(start.runId);
    if (existing) {
      const packs = input.invocations.getRootPacks(start.runId);
      if (
        !packs ||
        packs.closureJson !== canonicalWorkflowJson(start.closure) ||
        packs.resolutionJson !== canonicalWorkflowJson(start.resolution) ||
        canonicalWorkflowJson(existing.versionSnapshot) !== canonicalWorkflowJson(start.version) ||
        canonicalWorkflowJson(existing.inputs) !== canonicalWorkflowJson(start.request.inputs) ||
        canonicalWorkflowJson(existing.startedBy) !== canonicalWorkflowJson(start.actor) ||
        canonicalWorkflowJson(existing.triggerProvenance) !==
          canonicalWorkflowJson(triggerProvenance) ||
        canonicalWorkflowJson(existing.resolvedExecutions) !==
          canonicalWorkflowJson(rootEntry.resolvedExecutions) ||
        canonicalWorkflowJson(existing.resolvedActions) !==
          canonicalWorkflowJson(rootEntry.resolvedActions)
      ) {
        throw new WorkflowInvocationOrchestratorError(
          `Root run ${start.runId} already exists with different sealed authority.`,
        );
      }
      return existing;
    }
    return input.scheduler.startPreparedSnapshot(
      start.request,
      start.actor,
      start.version,
      start.prepared,
      start.runId,
      {
        runPurpose: start.resolution.runPurpose,
        ...(start.resolution.evaluationMode
          ? { evaluationMode: start.resolution.evaluationMode }
          : {}),
        runtimeAdmission:
          start.version.executable.documentSchemaVersion === 5
            ? workflowPrimitivesRuntimeAdmission()
            : workflowControlRuntimeAdmission(),
        triggerProvenance,
        transactionPrecondition: (candidate) => {
          if (
            candidate.runId !== start.runId ||
            canonicalWorkflowJson(candidate.triggerProvenance) !==
              canonicalWorkflowJson(triggerProvenance)
          ) {
            throw new WorkflowInvocationOrchestratorError(
              "Root start candidate does not match its sealed provenance.",
            );
          }
        },
        transactionPostcondition: () => {
          input.invocations.sealRootPacks({
            rootRunId: start.runId,
            closure: start.closure,
            resolution: start.resolution,
            createdAt: input.now(),
          });
        },
      },
    );
  };

  const authorityFor = (rootRunId: string) => {
    const root = input.runs.getRun(rootRunId);
    const packs = input.invocations.getRootPacks(rootRunId);
    if (!root || !packs) {
      throw new WorkflowInvocationOrchestratorError(
        `Workflow run ${rootRunId} has no sealed invocation root authority.`,
      );
    }
    return parseStoredAuthority({ packs, rootVersion: root.versionSnapshot });
  };

  const reservationDefinition = (
    reservation: WorkflowInvocationReservation,
    authority: ReturnType<typeof authorityFor>,
  ) => {
    const parent = input.runs.getRun(reservation.parentRunId);
    const definition = parent?.versionSnapshot.executable.steps.find(
      (candidate) => candidate.id === reservation.parentStepId,
    );
    if (!parent || !definition || (definition.kind !== "invoke" && definition.kind !== "repeat")) {
      throw new WorkflowInvocationOrchestratorError(
        `Invocation ${reservation.id} has no exact invoke or repeat parent step.`,
      );
    }
    if (canonicalWorkflowJson(definition.target) !== canonicalWorkflowJson(reservation.target)) {
      throw new WorkflowInvocationOrchestratorError(
        `Invocation ${reservation.id} target escaped its parent step authority.`,
      );
    }
    const targetKey = referenceKey(reservation.target);
    const childVersion = authority.versions.get(targetKey);
    const entry = authority.entries.get(targetKey);
    if (!childVersion || !entry) {
      throw new WorkflowInvocationOrchestratorError(
        `Invocation ${reservation.id} escaped the sealed root closure.`,
      );
    }
    return { parent, definition, childVersion, entry };
  };

  const reconcileStoredReservation = (reservation: WorkflowInvocationReservation) => {
    if (!reservation.childRunId) return reservation;
    const child = input.runs.getRun(reservation.childRunId);
    if (!child) {
      throw new WorkflowInvocationOrchestratorError(
        `Invocation ${reservation.id} lost its attached child run.`,
      );
    }
    if (!["succeeded", "failed", "cancelled"].includes(child.status)) return reservation;
    const reconciled = input.invocations.reconcileStoredChildOutcome({
      id: reservation.id,
      reconciledAt: input.now(),
    });
    if (!reconciled.applied && reconciled.reason === "child_cancelled") {
      return input.invocations.cancel({
        id: reservation.id,
        reason: `Invoked child ${child.id} was cancelled independently.`,
        cancelledAt: input.now(),
      }).reservation;
    }
    return reconciled.reservation;
  };

  /** Starts or adopts one pre-reserved invoke/repeat child and durably folds a known child result. */
  const startOrReconcileReservation = async (
    invocationId: string,
  ): Promise<WorkflowInvocationReservation> => {
    let reservation = input.invocations.get(invocationId);
    if (!reservation) {
      throw new WorkflowInvocationOrchestratorError(`Unknown invocation ${invocationId}.`);
    }
    const authority = authorityFor(reservation.rootRunId);
    const { childVersion, entry } = reservationDefinition(reservation, authority);
    const byChildRunId = new Map(
      input.invocations
        .list(reservation.rootRunId)
        .filter((candidate) => candidate.childRunId)
        .map((candidate) => [candidate.childRunId!, candidate]),
    );
    if (invocationDepth(reservation, byChildRunId) > authority.closure.limits.maxInvocationDepth) {
      throw new WorkflowInvocationOrchestratorError(
        `Invocation ${reservation.id} exceeds the sealed root depth limit.`,
      );
    }
    if (["succeeded", "failed", "cancelled"].includes(reservation.status)) return reservation;
    const childRunId = workflowInvocationChildRunId(reservation.id);
    if (input.runs.getRun(childRunId)) {
      input.invocations.adoptExistingChild({ id: reservation.id, adoptedAt: input.now() });
      return reconcileStoredReservation(input.invocations.get(reservation.id)!);
    }
    const claimCheckedAt = input.now();
    const claimExpired =
      reservation.status === "claimed" &&
      Date.parse(reservation.leaseExpiresAt ?? "") <= Date.parse(claimCheckedAt);
    if (reservation.status === "reserved" || claimExpired) {
      reservation = input.invocations.claim({
        id: reservation.id,
        leaseOwner: input.ownerId,
        claimedAt: claimCheckedAt,
        leaseExpiresAt: new Date(Date.parse(claimCheckedAt) + leaseMs).toISOString(),
      }).reservation;
    }
    if (
      reservation.status !== "claimed" ||
      reservation.leaseOwner !== input.ownerId ||
      !reservation.claimFence
    ) {
      return reservation;
    }
    const childInputs = JSON.parse(reservation.inputJson) as Record<string, unknown>;
    const request: StartWorkflowExecutionRequest = {
      workflowId: childVersion.workflowId,
      version: childVersion.version,
      inputs: childInputs,
      execution: authority.resolution.execution,
    };
    const frozen = {
      versionDigest: entry.versionDigest,
      execution: authority.resolution.execution,
      runPurpose: authority.resolution.runPurpose,
      ...(authority.resolution.evaluationMode
        ? { evaluationMode: authority.resolution.evaluationMode }
        : {}),
      resolvedExecutions: entry.resolvedExecutions,
      resolvedActions: entry.resolvedActions,
      digest: sha256({
        versionDigest: entry.versionDigest,
        execution: authority.resolution.execution,
        runPurpose: authority.resolution.runPurpose,
        ...(authority.resolution.evaluationMode
          ? { evaluationMode: authority.resolution.evaluationMode }
          : {}),
        resolvedExecutions: entry.resolvedExecutions,
        resolvedActions: entry.resolvedActions,
      }),
    };
    const prepared = buildWorkflowInvocationPreparedSnapshot({
      request,
      version: childVersion,
      frozen,
    });
    const provenance = workflowInvocationChildProvenance(reservation);
    const claimedReservation = reservation;
    await input.scheduler.startPreparedSnapshot(
      request,
      SYSTEM_ACTOR,
      childVersion,
      prepared,
      childRunId,
      {
        runPurpose: authority.resolution.runPurpose,
        ...(authority.resolution.evaluationMode
          ? { evaluationMode: authority.resolution.evaluationMode }
          : {}),
        runtimeAdmission:
          childVersion.executable.documentSchemaVersion === 5
            ? workflowPrimitivesRuntimeAdmission()
            : workflowControlRuntimeAdmission(),
        triggerProvenance: provenance,
        transactionPrecondition: (candidate) =>
          input.invocations.assertClaimedChildStart({
            id: claimedReservation.id,
            claimFence: claimedReservation.claimFence!,
            claimGeneration: claimedReservation.claimGeneration,
            leaseOwner: input.ownerId,
            candidate,
          }),
        transactionPostcondition: () =>
          input.invocations.attachClaimedChild({
            id: claimedReservation.id,
            claimFence: claimedReservation.claimFence!,
            claimGeneration: claimedReservation.claimGeneration,
            leaseOwner: input.ownerId,
            attachedAt: input.now(),
          }),
      },
    );
    return reconcileStoredReservation(input.invocations.get(reservation.id)!);
  };

  const foldReservation = async (reservation: WorkflowInvocationReservation): Promise<boolean> => {
    if (!reservation.childRunId) return false;
    const child = input.runs.getRun(reservation.childRunId);
    if (!child) {
      throw new WorkflowInvocationOrchestratorError(
        `Invocation ${reservation.id} lost its attached child run.`,
      );
    }
    if (!["succeeded", "failed", "cancelled", "needs_attention"].includes(child.status)) {
      return false;
    }
    const authority = authorityFor(reservation.rootRunId);
    const { definition } = reservationDefinition(reservation, authority);
    if (definition.kind === "repeat") {
      const before = canonicalWorkflowJson(reservation);
      const reconciled = reconcileStoredReservation(reservation);
      return canonicalWorkflowJson(reconciled) !== before;
    }
    const result = await input.scheduler.reportInvocationOutcome({
      runId: reservation.parentRunId,
      stepId: reservation.parentStepId,
      observedAt: input.now(),
      transactionReconcile: () => {
        const reconciled = input.invocations.reconcileStoredChildOutcome({
          id: reservation.id,
          reconciledAt: input.now(),
        });
        if (!reconciled.applied && reconciled.reason === "pending") {
          return {
            status: "unknown_completion" as const,
            reason: `Invoked child ${child.id} requires authoritative completion reconciliation.`,
          };
        }
        if (!reconciled.applied && reconciled.reason === "child_cancelled") {
          input.invocations.cancel({
            id: reservation.id,
            reason: `Invoked child ${child.id} was cancelled independently.`,
            cancelledAt: input.now(),
          });
          return {
            status: "child_cancelled" as const,
            error: `Invoked child ${child.id} was cancelled independently.`,
          };
        }
        const terminal = reconciled.reservation;
        if (terminal.status !== "succeeded" && terminal.status !== "failed") {
          if (terminal.status === "cancelled") {
            return {
              status: "child_cancelled" as const,
              error: terminal.cancellationReason ?? `Invocation ${terminal.id} was cancelled.`,
            };
          }
          throw new WorkflowInvocationOrchestratorError(
            `Invocation ${terminal.id} did not produce a terminal child result.`,
          );
        }
        const packed = JSON.parse(terminal.resultJson!) as {
          status: "succeeded" | "failed";
          outputs: Record<string, unknown>;
        };
        return packed.status === "succeeded"
          ? { status: "succeeded" as const, outputs: packed.outputs }
          : {
              status: "failed" as const,
              error: `Invoked child ${child.id} failed.`,
            };
      },
    });
    return result.applied;
  };

  const reconcile = async (runId: string): Promise<WorkflowExecutionRun> => {
    const run = input.runs.getRun(runId);
    if (!run) throw new WorkflowInvocationOrchestratorError(`Unknown workflow run ${runId}.`);
    const owner = input.invocations.getByChildRunId(runId);
    const rootRunId = owner?.rootRunId ?? runId;
    const authority = authorityFor(rootRunId);
    let changed = true;
    while (changed) {
      changed = false;
      const reservations = input.invocations.list(rootRunId);
      const byChildRunId = new Map(
        reservations
          .filter((reservation) => reservation.childRunId)
          .map((reservation) => [reservation.childRunId!, reservation]),
      );
      for (const reservation of reservations) {
        if (await foldReservation(reservation)) changed = true;
      }
      const treeRunIds = new Set<string>([rootRunId, ...byChildRunId.keys()]);
      for (const parentRunId of treeRunIds) {
        const parent = input.runs.getRun(parentRunId);
        if (!parent || ["succeeded", "failed", "cancelled"].includes(parent.status)) continue;
        for (const step of parent.steps.filter(
          (candidate) => candidate.status === "waiting_child",
        )) {
          const definition = parent.versionSnapshot.executable.steps.find(
            (candidate) => candidate.id === step.stepId,
          );
          if (!definition || definition.kind !== "invoke") continue;
          const targetKey = referenceKey(definition.target);
          const childVersion = authority.versions.get(targetKey);
          const entry = authority.entries.get(targetKey);
          if (!childVersion || !entry) {
            throw new WorkflowInvocationOrchestratorError(
              `Invoke step ${parent.id}/${step.stepId} escaped the sealed root closure.`,
            );
          }
          const childInputs = invocationInputs(parent, step.stepId);
          if (
            invocationDepth({ parentRunId: parent.id, rootRunId }, byChildRunId) >
            authority.closure.limits.maxInvocationDepth
          ) {
            throw new WorkflowInvocationOrchestratorError(
              `Invoke step ${parent.id}/${step.stepId} exceeds the sealed root depth limit.`,
            );
          }
          const reservation = input.invocations.reserve({
            rootRunId,
            parentRunId: parent.id,
            parentStepId: step.stepId,
            invocationIndex: 0,
            target: definition.target,
            inputs: childInputs,
            versionSnapshot: childVersion,
            resolution: {
              resolvedExecutions: entry.resolvedExecutions,
              resolvedActions: entry.resolvedActions,
            },
            createdAt: input.now(),
            maxTotalChildRuns: authority.closure.limits.maxTotalChildRuns,
          }).reservation;
          const before = canonicalWorkflowJson(reservation);
          const reconciled = await startOrReconcileReservation(reservation.id);
          changed = changed || canonicalWorkflowJson(reconciled) !== before;
        }
      }
    }
    return input.runs.getRun(runId)!;
  };

  const cancelTree = async (cancel: {
    runId: string;
    reason: string;
    actor: WorkflowActor;
  }): Promise<WorkflowExecutionRun> => {
    const target = input.runs.getRun(cancel.runId);
    if (!target) {
      throw new WorkflowInvocationOrchestratorError(`Unknown workflow run ${cancel.runId}.`);
    }
    const owner = input.invocations.getByChildRunId(cancel.runId);
    const rootRunId = owner?.rootRunId ?? cancel.runId;
    const reservations = input.invocations.list(rootRunId);
    const descendants = new Set<string>([cancel.runId]);
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const reservation of reservations) {
        if (!descendants.has(reservation.parentRunId)) continue;
        input.invocations.cancel({
          id: reservation.id,
          reason: cancel.reason,
          cancelledAt: input.now(),
        });
        if (reservation.childRunId && !descendants.has(reservation.childRunId)) {
          descendants.add(reservation.childRunId);
          expanded = true;
        }
      }
    }
    const depths = new Map<string, number>([[cancel.runId, 0]]);
    for (let depth = 1; depth <= descendants.size; depth += 1) {
      for (const reservation of reservations) {
        const parentDepth = depths.get(reservation.parentRunId);
        if (parentDepth !== undefined && reservation.childRunId) {
          depths.set(reservation.childRunId, parentDepth + 1);
        }
      }
    }
    for (const descendant of descendants) {
      input.runs.cancelRun(descendant, cancel.reason, cancel.actor, input.now());
    }
    const deepestFirst = [...descendants].sort(
      (left, right) => (depths.get(right) ?? 0) - (depths.get(left) ?? 0),
    );
    for (const descendant of deepestFirst) {
      await input.scheduler.cancel(descendant, cancel.reason, cancel.actor);
    }
    return input.runs.getRun(cancel.runId)!;
  };

  return { startRoot, startOrReconcileReservation, reconcile, cancelTree };
}

export type WorkflowInvocationOrchestrator = ReturnType<
  typeof createWorkflowInvocationOrchestrator
>;
