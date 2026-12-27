import { createHash } from "node:crypto";
import {
  canonicalWorkflowJson,
  type StartWorkflowExecutionRequest,
  type WorkflowExecutionVersionSnapshot,
} from "@agent-canvas/shared";
import type { WorkflowPreparedSnapshot } from "./scheduler";

export class WorkflowEvaluationEnvironmentSealError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowEvaluationEnvironmentSealError";
  }
}

function rawDigest(value: unknown) {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

export function workflowEvaluationSealDigest(value: unknown) {
  return `sha256:${rawDigest(value)}`;
}

export function validateWorkflowPreparedSnapshot(input: {
  request: StartWorkflowExecutionRequest;
  version: WorkflowExecutionVersionSnapshot;
  prepared: WorkflowPreparedSnapshot;
  snapshotJson: string;
  snapshotDigest: string;
  evaluationMode: "isolated" | "real_provider";
}) {
  const { prepared } = input;
  const unsigned = {
    requestDigest: prepared.requestDigest,
    versionDigest: prepared.versionDigest,
    runPurpose: prepared.runPurpose,
    ...(prepared.evaluationMode ? { evaluationMode: prepared.evaluationMode } : {}),
    resolvedExecutions: prepared.resolvedExecutions,
    resolvedActions: prepared.resolvedActions,
  };
  if (
    input.snapshotJson !== canonicalWorkflowJson(prepared) ||
    input.snapshotDigest !== workflowEvaluationSealDigest(prepared) ||
    prepared.requestDigest !== rawDigest(input.request) ||
    prepared.versionDigest !== rawDigest(input.version) ||
    prepared.runPurpose !== "evaluation" ||
    prepared.evaluationMode !== input.evaluationMode ||
    prepared.digest !== rawDigest(unsigned)
  ) {
    throw new WorkflowEvaluationEnvironmentSealError(
      "Prepared workflow snapshot failed its canonical request, version, mode, or digest binding.",
    );
  }
}
