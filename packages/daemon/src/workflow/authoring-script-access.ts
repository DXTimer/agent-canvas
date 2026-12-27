import type {
  WorkflowAuthoredExecutableDocument,
  WorkflowScriptReference,
} from "@agent-canvas/shared";

/** Only source assets reachable from the owning draft or explicitly published library. */
export function workflowAuthoringScriptReferences(
  document: WorkflowAuthoredExecutableDocument,
): WorkflowScriptReference[] {
  if (document.documentSchemaVersion !== 5) return [];
  const checks = [
    ...(document.scriptChecks ?? []),
    ...document.steps.flatMap((step) =>
      step.kind === "script" && step.generatedCheck ? [step.generatedCheck] : [],
    ),
  ];
  return [
    ...document.steps.flatMap((step) =>
      step.kind === "script" && step.script.kind === "asset" ? [step.script.reference] : [],
    ),
    ...document.primitives.schedules.flatMap((schedule) =>
      schedule.action.kind === "script" ? [schedule.action.script] : [],
    ),
    ...(document.scriptChecks ?? []).map((check) => check.script),
    ...checks.flatMap((check) => [
      check.harness,
      ...check.fixtures.map((fixture) => fixture.reference),
    ]),
    ...(document.localHandlers ?? []).flatMap((handler) =>
      workflowAuthoringScriptReferences(handler.document),
    ),
  ];
}
