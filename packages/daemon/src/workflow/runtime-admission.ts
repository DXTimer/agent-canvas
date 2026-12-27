import {
  emptyWorkflowLayout,
  validateWorkflowDraft,
  type WorkflowExecutionVersionSnapshot,
} from "@agent-canvas/shared";

const EXECUTABLE_SCHEMA_VERSIONS = new Set<unknown>([1, 2]);
const EXECUTABLE_STEP_KINDS = new Set<unknown>(["agent", "decision", "action"]);
const INVOCATION_EXECUTABLE_SCHEMA_VERSIONS = new Set<unknown>([1, 2, 3]);
const CONTROL_EXECUTABLE_SCHEMA_VERSIONS = new Set<unknown>([1, 2, 3, 4]);
const INVOCATION_EXECUTABLE_STEP_KINDS = new Set<unknown>([
  "agent",
  "decision",
  "action",
  "invoke",
]);
const CONTROL_EXECUTABLE_STEP_KINDS = new Set<unknown>([
  "branch",
  "agent",
  "decision",
  "action",
  "invoke",
  "repeat",
  "external_wait",
]);

const invocationRuntimeAdmission = Object.freeze({ kind: "workflow_invocation_runtime" });
const controlRuntimeAdmission = Object.freeze({ kind: "workflow_control_runtime" });
const primitivesRuntimeAdmission = Object.freeze({ kind: "workflow_primitives_runtime" });
declare const workflowInvocationRuntimeAdmissionBrand: unique symbol;
declare const workflowControlRuntimeAdmissionBrand: unique symbol;

/** Opaque daemon-internal capability; intentionally absent from public start adapters. */
export type WorkflowInvocationRuntimeAdmission = {
  readonly [workflowInvocationRuntimeAdmissionBrand]: true;
};

/** Opaque daemon-internal capability for the complete schema-v3 control runtime. */
export type WorkflowControlRuntimeAdmission = WorkflowInvocationRuntimeAdmission & {
  readonly [workflowControlRuntimeAdmissionBrand]: true;
};

export function workflowInvocationRuntimeAdmission(): WorkflowInvocationRuntimeAdmission {
  return invocationRuntimeAdmission as unknown as WorkflowInvocationRuntimeAdmission;
}

export function workflowControlRuntimeAdmission(): WorkflowControlRuntimeAdmission {
  return controlRuntimeAdmission as unknown as WorkflowControlRuntimeAdmission;
}
/** Internal acceptance/composition capability. Public v5 activation remains separately gated. */
export function workflowPrimitivesRuntimeAdmission(): WorkflowControlRuntimeAdmission {
  return primitivesRuntimeAdmission as unknown as WorkflowControlRuntimeAdmission;
}

function isInvocationRuntimeAdmission(
  admission: WorkflowInvocationRuntimeAdmission | undefined,
): boolean {
  return (
    admission === (invocationRuntimeAdmission as unknown as WorkflowInvocationRuntimeAdmission)
  );
}

function isControlRuntimeAdmission(
  admission: WorkflowInvocationRuntimeAdmission | undefined,
): boolean {
  return admission === (controlRuntimeAdmission as unknown as WorkflowControlRuntimeAdmission);
}

/**
 * Execution support is intentionally narrower than the authoring schema. New
 * document versions and control kinds remain default-denied until the runtime
 * implements their complete persistence, restart, and cancellation semantics.
 */
export function workflowExecutionAdmissionIssue(
  executable: WorkflowExecutionVersionSnapshot["executable"],
  admission?: WorkflowInvocationRuntimeAdmission,
): string | undefined {
  const candidate = executable as unknown as {
    documentSchemaVersion?: unknown;
    steps?: ReadonlyArray<{ id?: unknown; kind?: unknown }>;
  };
  const primitives =
    admission === (primitivesRuntimeAdmission as unknown as WorkflowInvocationRuntimeAdmission);
  if (primitives && executable.documentSchemaVersion === 5) {
    const issues = validateWorkflowDraft(
      { executable, layout: emptyWorkflowLayout() },
      { controlRuntimeSupported: true, branchJoinRuntimeSupported: true },
    ).filter(
      (issue) =>
        issue.severity === "error" &&
        issue.code !== "workflow_schema_v5_runtime_unavailable" &&
        !issue.path.startsWith("layout"),
    );
    return issues.length
      ? `Workflow v5 graph is invalid: ${issues.map((issue) => issue.message).join(" ")}`
      : undefined;
  }
  const schemaVersions = isControlRuntimeAdmission(admission)
    ? CONTROL_EXECUTABLE_SCHEMA_VERSIONS
    : isInvocationRuntimeAdmission(admission)
      ? INVOCATION_EXECUTABLE_SCHEMA_VERSIONS
      : EXECUTABLE_SCHEMA_VERSIONS;
  const stepKinds = isControlRuntimeAdmission(admission)
    ? CONTROL_EXECUTABLE_STEP_KINDS
    : isInvocationRuntimeAdmission(admission)
      ? INVOCATION_EXECUTABLE_STEP_KINDS
      : EXECUTABLE_STEP_KINDS;
  if (!schemaVersions.has(candidate.documentSchemaVersion)) {
    return `Workflow execution does not support document schema version ${String(candidate.documentSchemaVersion)}.`;
  }
  if (!Array.isArray(candidate.steps)) {
    return "Workflow execution requires a valid step collection.";
  }
  const unsupported = candidate.steps.find((step) => !stepKinds.has(step.kind));
  if (unsupported) {
    return `Workflow execution does not support step ${String(unsupported.id ?? "unknown")} of kind ${String(unsupported.kind)}.`;
  }
  if (executable.documentSchemaVersion === 4) {
    const issues = validateWorkflowDraft(
      { executable, layout: emptyWorkflowLayout() },
      {
        controlRuntimeSupported: true,
        branchJoinRuntimeSupported: true,
      },
    ).filter((issue) => issue.severity === "error" && !issue.path.startsWith("layout"));
    if (issues.length)
      return `Workflow v4 graph is invalid: ${issues.map((issue) => issue.message).join(" ")}`;
  }
  return undefined;
}
