/**
 * Wire contracts for the daemon's narrow manual-control workflow API.
 *
 * These are the shapes the durable kernel exposes over HTTP. They deliberately
 * stop at inspection and manual signal delivery: claiming, completing, or
 * failing an effect, executing anything, and running timers are NOT part of this
 * boundary. The outbox is readable here so an operator can see what a run owes,
 * but nothing served by this API can cause an effect to run.
 */
import type {
  ProcedureDefinition,
  ProcedureRun,
  WorkflowEffect,
  WorkflowSignal,
  WorkflowSubject,
  Workstream,
} from "./workflow-domain";

export const WORKFLOW_EFFECT_STATUSES = ["pending", "leased", "completed", "failed"] as const;
export type WorkflowEffectStatus = (typeof WORKFLOW_EFFECT_STATUSES)[number];

/** One row of the durable effect outbox, as served for inspection. */
export type WorkflowEffectRecord = {
  /** Stable logical identity: a digest of the effect's canonical serialization. */
  id: string;
  runId: string;
  stepId?: string;
  effect: WorkflowEffect;
  status: WorkflowEffectStatus;
  attempts: number;
  leaseOwner?: string;
  leaseExpiresAt?: string;
  availableAt: string;
  lastError?: string;
  enqueuedAt: string;
  updatedAt: string;
  completedAt?: string;
};

/** One entry of a run's immutable signal journal. */
export type WorkflowJournaledSignal = {
  runId: string;
  sequence: number;
  signalKey: string;
  signal: WorkflowSignal;
  recordedAt: string;
};

/**
 * The strict replay audit. `matches` covers the projection AND the effects the
 * outbox holds; a divergence is reported, never silently repaired.
 */
export type WorkflowReplayAudit = {
  runId: string;
  matches: boolean;
  signalCount: number;
  stored: ProcedureRun;
  replayed: ProcedureRun;
  differences: string[];
  storedEffectIds: string[];
  replayedEffectIds: string[];
};

export type WorkflowProcedureDefinitionSummary = {
  procedureId: string;
  version: number;
  digest: string;
  title: string;
  description?: string;
  createdAt: string;
};

export type WorkflowProcedureDefinitionDetail = WorkflowProcedureDefinitionSummary & {
  definition: ProcedureDefinition;
};

export type WorkflowDefinitionsResponse = {
  definitions: WorkflowProcedureDefinitionSummary[];
};

export type WorkflowDefinitionResponse = {
  definition: WorkflowProcedureDefinitionDetail;
};

export type WorkflowWorkstreamsResponse = {
  workstreams: Workstream[];
};

export type WorkflowWorkstreamResponse = {
  workstream: Workstream;
  runs: ProcedureRun[];
};

/** Filters accepted by the run list. Every one is already enforced by the store. */
export type WorkflowRunListQuery = {
  workstreamId?: string;
  subject?: WorkflowSubject;
  active?: boolean;
};

export type WorkflowRunsResponse = {
  runs: ProcedureRun[];
};

export type WorkflowRunResponse = {
  run: ProcedureRun;
};

/**
 * Open a PR-readiness run. `runId` and `workstreamId` are optional; the daemon
 * generates them when absent. `workstreamId`/`workstreamTitle` are used only if
 * the subject has no active workstream yet.
 */
export type StartWorkflowRunRequest = {
  subject: WorkflowSubject;
  headSha: string;
  runId?: string;
  workstreamId?: string;
  workstreamTitle?: string;
  /** Pin a published definition version. Defaults to the daemon's current one. */
  procedureVersion?: number;
};

export type StartWorkflowRunResponse = {
  workstream: Workstream;
  run: ProcedureRun;
  effects: WorkflowEffectRecord[];
};

export type WorkflowSignalsResponse = {
  signals: WorkflowJournaledSignal[];
};

export type WorkflowEffectsResponse = {
  effects: WorkflowEffectRecord[];
};

export type DeliverWorkflowSignalRequest = {
  signal: WorkflowSignal;
};

export type DeliverWorkflowSignalResponse = {
  run: ProcedureRun;
  /** Whether the signal was accepted into the run's dedup ledger. */
  applied: boolean;
  ignoredReason?: "duplicate_delivery" | "subject_mismatch" | "run_terminal";
  sequence?: number;
  effects: WorkflowEffectRecord[];
};

export type WorkflowReplayResponse = {
  audit: WorkflowReplayAudit;
};
