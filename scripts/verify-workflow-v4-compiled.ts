/** Compile this fixture with `bun build --compile` to exercise the production
 * execution store in a standalone process. Seeded v4 runs are internal fixtures;
 * public activation and provider execution remain separate acceptance gates. */
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { Database } from "bun:sqlite";
import {
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type WorkflowExecutionVersionSnapshot,
  type WorkflowActionResult,
} from "../packages/shared/src";
import {
  validateWorkflowBranchJoinContract,
  type WorkflowExecutableDocumentV4,
  type WorkflowExecutableStepV4,
  type WorkflowAvailabilityGuard,
} from "../packages/shared/src/workflow-branch-join-contract";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { createWorkflowExecutionStore } from "../packages/daemon/src/workflow/execution-store";

const AT = "2026-09-12T00:00:00.000Z";
const LATER = "2026-09-12T00:02:00.000Z";
const actor = { kind: "system" as const, id: "v4-compiled-acceptance" };
const stringSchema = { type: "string" };
const routeSchema = { type: "string", enum: ["docs", "code"] };
const port = (id: string, required = true, schema = stringSchema) => ({ id, required, schema });
const edge = (stepId: string, availability: WorkflowAvailabilityGuard = { kind: "always" }) => ({
  stepId,
  availability,
});
const action = (
  id: string,
  dependsOn: WorkflowExecutableStepV4["dependsOn"] = [],
): Extract<WorkflowExecutableStepV4, { kind: "action" }> => ({
  id,
  title: id,
  kind: "action",
  capability: { capabilityId: `acceptance.${id}`, version: 1 },
  dependsOn,
  dependencyJoin: { kind: "all" },
  inputPorts: [],
  outputPorts: [port("value")],
});
const branchGuard = (outcomeId: string): WorkflowAvailabilityGuard => ({
  kind: "branch_outcome_selected",
  stepId: "route",
  outcomeId,
});
const selectedGuard = (stepId: string, predecessorStepId: string): WorkflowAvailabilityGuard => ({
  kind: "join_predecessor_selected",
  stepId,
  predecessorStepId,
});
const outputBinding = (
  id: string,
  source: string,
  target: string,
  availability: WorkflowAvailabilityGuard = { kind: "always" },
) => ({
  id,
  source: { kind: "step_output" as const, stepId: source, outputId: "value" },
  availability,
  target: { kind: "step_input" as const, stepId: target, inputId: source },
});

export function v4Document(kind: "routed" | "any" = "routed"): WorkflowExecutableDocumentV4 {
  if (kind === "any")
    return {
      documentSchemaVersion: 4,
      title: "ANY production port",
      triggers: [{ id: "manual", kind: "manual" }],
      inputs: [],
      outputs: [port("result")],
      steps: [
        {
          ...action("join", [edge("a"), edge("b")]),
          dependencyJoin: { kind: "any", onExhausted: "fail" },
          inputPorts: [port("a", false), port("b", false)],
        },
        action("a"),
        action("b"),
      ],
      dataBindings: [
        outputBinding("a-join", "a", "join", selectedGuard("join", "a")),
        outputBinding("b-join", "b", "join", selectedGuard("join", "b")),
        {
          id: "result",
          source: { kind: "step_output", stepId: "join", outputId: "value" },
          availability: { kind: "always" },
          target: { kind: "workflow_output", outputId: "result" },
        },
      ],
      policies: { failureMode: "continue_independent" },
    };
  return {
    documentSchemaVersion: 4,
    title: "Branch ALL SELECTED production port",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [port("route", true, routeSchema), port("payload")],
    outputs: [port("result")],
    // Deliberately reverse the dependencies to require fixed-point advancement.
    steps: [
      { ...action("final", [edge("package")]), inputPorts: [port("package")] },
      {
        ...action("package", [edge("docs"), edge("unit"), edge("security")]),
        inputPorts: [port("docs", false), port("unit", false), port("security", false)],
        dependencyJoin: {
          kind: "selected",
          selector: { kind: "branch_outcome", stepId: "route" },
          routes: [
            { outcomeId: "docs", predecessorStepIds: ["docs"] },
            { outcomeId: "code", predecessorStepIds: ["unit", "security"] },
          ],
          onSelectedNonSuccess: "fail",
        },
      },
      ...["docs", "unit", "security"].map((id) => ({
        ...action(id, [edge("route", branchGuard(id === "docs" ? "docs" : "code"))]),
        inputPorts: [port("payload")],
      })),
      {
        id: "route",
        title: "Route",
        kind: "branch",
        dependsOn: [],
        dependencyJoin: { kind: "all" },
        inputPorts: [],
        outputPorts: [],
        source: { kind: "workflow_input", inputId: "route" },
        outcomes: [
          { id: "docs", label: "Docs", match: { kind: "equals", value: "docs" } },
          { id: "code", label: "Code", match: { kind: "equals", value: "code" } },
        ],
      },
    ],
    dataBindings: [
      ...["docs", "unit", "security"].flatMap((id) => [
        {
          id: `payload-${id}`,
          source: { kind: "workflow_input" as const, inputId: "payload" },
          target: { kind: "step_input" as const, stepId: id, inputId: "payload" },
        },
        outputBinding(`${id}-package`, id, "package", selectedGuard("package", id)),
      ]),
      outputBinding("package-final", "package", "final"),
      {
        id: "docs-result",
        source: { kind: "step_output", stepId: "docs", outputId: "value" },
        availability: branchGuard("docs"),
        target: { kind: "workflow_output", outputId: "result" },
      },
      {
        id: "code-result",
        source: { kind: "step_output", stepId: "final", outputId: "value" },
        availability: branchGuard("code"),
        target: { kind: "workflow_output", outputId: "result" },
      },
    ],
    policies: { failureMode: "continue_independent" },
  };
}

function producerDocument(
  kind: "action" | "agent" | "decision" | "invoke" | "repeat" | "external_wait",
): WorkflowExecutableDocumentV4 {
  const document = v4Document();
  const common = {
    id: "producer",
    title: "producer",
    dependsOn: [],
    dependencyJoin: { kind: "all" as const },
    inputPorts: [],
    outputPorts: [port("route", true, routeSchema)],
  };
  const invocation = {
    target: { workflowId: "child", version: 1, digest: "pinned-child" },
    execution: { kind: "inherit_root" as const },
    inputBindings: [],
    outputBindings: [{ workflowOutputId: "route", stepOutputId: "route" }],
  };
  const producer: WorkflowExecutableStepV4 =
    kind === "action"
      ? { ...common, kind, capability: { capabilityId: "acceptance.producer", version: 1 } }
      : kind === "agent"
        ? {
            ...common,
            kind,
            objective: "Return route",
            execution: {
              profileId: "fixture",
              context: { kind: "run_default" },
              capabilityReferences: [],
              skillReferences: [],
              mcpReferences: [],
              authority: { mode: "read_only" },
              limits: { timeoutMs: 1000 },
              resultContract: { acceptance: "accept_valid_report" },
            },
          }
        : kind === "decision"
          ? {
              ...common,
              kind,
              question: "Route?",
              inputSchema: {
                type: "object",
                properties: { route: routeSchema },
                required: ["route"],
              },
              outcomes: [
                { id: "continue", label: "Continue", response: "approve", runOutcome: "continue" },
                { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
              ],
            }
          : kind === "invoke"
            ? { ...common, kind, ...invocation }
            : kind === "repeat"
              ? {
                  ...common,
                  kind,
                  ...invocation,
                  maxIterations: 2,
                  timeoutMs: 1000,
                  onExhausted: "fail",
                  onTimeout: "needs_attention",
                  until: { kind: "child_output_equals", outputId: "route", value: "code" },
                }
              : {
                  ...common,
                  kind,
                  inputPorts: [port("fact")],
                  eventContract: { capabilityId: "test.event", version: 1 },
                  integrationId: "fixture",
                  predicates: [],
                  correlation: { kind: "fact", factIdInputId: "fact" },
                  causality: { kind: "run_started" },
                  applicability: { kind: "immutable_context" },
                  outputBindings: [{ fieldId: "route", stepOutputId: "route" }],
                  timeoutMs: 1000,
                  onTimeout: "needs_attention",
                };
  return {
    ...document,
    inputs: kind === "external_wait" ? [...document.inputs, port("fact")] : document.inputs,
    dataBindings:
      kind === "external_wait"
        ? [
            ...document.dataBindings,
            {
              id: "producer-fact",
              source: { kind: "workflow_input", inputId: "fact" },
              target: { kind: "step_input", stepId: "producer", inputId: "fact" },
            },
          ]
        : document.dataBindings,
    steps: [
      ...document.steps.map((step) =>
        step.kind === "branch"
          ? {
              ...step,
              dependsOn: [edge("producer")],
              source: { kind: "step_output" as const, stepId: "producer", outputId: "route" },
            }
          : step,
      ),
      producer,
    ],
  };
}

function digest(value: unknown) {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}
export function seedV4(
  db: Database,
  document: WorkflowExecutableDocumentV4,
  runId = "run",
  inputs: Record<string, unknown> = {
    route: "code",
    payload: "durable-input",
    fact: "fixture-fact",
  },
) {
  assert.deepEqual(
    validateWorkflowBranchJoinContract(document),
    [],
    "fixture must satisfy the pinned v4 contract",
  );
  const executableDigest = workflowExecutableDigest(
    document as unknown as WorkflowExecutionVersionSnapshot["executable"],
  );
  const snapshot = {
    workflowId: "v4-fixture",
    version: 1,
    digest: executableDigest,
    sourceDraftRevision: 0,
    executableSnapshot: canonicalWorkflowJson(document),
    executable: document,
  };
  db.prepare(
    `INSERT INTO workflow_execution_runs (id, workflow_id, workflow_version, workflow_digest, status, version_snapshot_json, resolved_executions_json, resolved_action_executions_json, inputs_json, outputs_json, started_by_json, created_at, updated_at)
    VALUES (?, 'v4-fixture', 1, ?, 'running', ?, ?, ?, ?, '{}', ?, ?, ?)`,
  ).run(
    runId,
    executableDigest,
    canonicalWorkflowJson(snapshot),
    canonicalWorkflowJson({ producer: { capabilities: [] } }),
    canonicalWorkflowJson({
      producer: {
        capability: {
          recovery: {
            retrySafety: "manual_only",
            reconciliation: { kind: "registered", reconcilerId: "fixture", version: 1 },
          },
        },
      },
    }),
    canonicalWorkflowJson(inputs),
    canonicalWorkflowJson(actor),
    AT,
    AT,
  );
  for (const [ordinal, step] of document.steps.entries())
    db.prepare(
      `INSERT INTO workflow_execution_steps (run_id, step_id, ordinal, kind, status, attempt, inputs_json, outputs_json, updated_at) VALUES (?, ?, ?, ?, 'pending', 0, '{}', '{}', ?)`,
    ).run(runId, step.id, ordinal, step.kind, AT);
  return snapshot as unknown as WorkflowExecutionVersionSnapshot;
}

function runtime(path: string) {
  const db = new Database(path);
  initializeDaemonDatabase(db);
  const store = createWorkflowExecutionStore({ db, now: () => AT, newId: randomUUID });
  const succeed = (
    stepId: string,
    outputs: Record<string, unknown> = { value: `${stepId}-value` },
  ) => {
    const dispatch = store.listDispatches("run").find((entry) => entry.step.stepId === stepId);
    assert.ok(dispatch, `dispatch for ${stepId}`);
    const result: WorkflowActionResult = {
      status: "succeeded",
      summary: "deterministic fixture",
      outputs,
    };
    return store.applyActionOutcome({
      runId: "run",
      stepId,
      attempt: dispatch.attempt.attempt,
      attemptFence: dispatch.attempt.attemptFence!,
      effectId: dispatch.effect.id,
      resultDigest: digest(result),
      result,
      observedAt: AT,
    });
  };
  const step = (id: string) => store.getRun("run")!.steps.find((entry) => entry.stepId === id)!;
  const counts = () =>
    db
      .prepare(
        `SELECT step_id, COUNT(*) AS count FROM workflow_execution_attempts WHERE run_id = 'run' GROUP BY step_id ORDER BY step_id`,
      )
      .all();
  return { db, store, succeed, step, counts };
}

export const V4_CASES = [
  "routed",
  "any",
  "action",
  "agent",
  "decision",
  "invoke",
  "repeat",
  "external_wait",
  "cancel",
  "rollback",
  "stale",
  "timeout",
  "recovery",
  "missing-input",
  "fail-fast",
  "decision-cancel",
  "invoke-failed",
  "repeat-failed",
  "external-wait-failed",
  "paused-failure",
  "recovery-failed",
  "any-unknown",
  "any-cancelled",
  "missing-output",
  "binding-only",
  "guarded-all",
  "guarded-all-distinct",
  "guarded-implicit",
  "invoke-attention",
  "repeat-attention",
  "external-wait-attention",
  "attention-cancel",
  "attention-inert",
  "any-binding-extra",
  "any-extra-inactive-succeeded",
  "any-extra-inactive-pending",
  "any-extra-inactive-failed",
  "any-extra-inactive-unknown",
  "any-extra-active-pending",
  "selected-extra-inactive-succeeded",
  "selected-extra-inactive-pending",
  "selected-extra-inactive-failed",
  "selected-extra-active-pending",
] as const;
export type V4Case = (typeof V4_CASES)[number];

export function runV4Case(name: V4Case, path: string) {
  const { db, store, succeed, step, counts } = runtime(path);
  let assertions = 0;
  const eq = (actual: unknown, expected: unknown) => {
    assert.deepEqual(actual, expected);
    assertions++;
  };
  const throws = (operation: () => unknown, pattern: RegExp) => {
    assert.throws(operation, pattern);
    assertions++;
  };
  try {
    const specialProducer: Partial<Record<V4Case, Parameters<typeof producerDocument>[0]>> = {
      "decision-cancel": "decision",
      "invoke-failed": "invoke",
      "repeat-failed": "repeat",
      "external-wait-failed": "external_wait",
      "paused-failure": "action",
      "recovery-failed": "action",
      "invoke-attention": "invoke",
      "repeat-attention": "repeat",
      "external-wait-attention": "external_wait",
      "attention-cancel": "invoke",
      "attention-inert": "invoke",
    };
    const producerKind =
      specialProducer[name] ??
      (["action", "agent", "decision", "invoke", "repeat", "external_wait"].includes(name)
        ? (name as Parameters<typeof producerDocument>[0])
        : name === "timeout"
          ? "agent"
          : name === "recovery"
            ? "action"
            : undefined);
    let document = producerKind
      ? producerDocument(producerKind)
      : v4Document(
          name.startsWith("any") ||
            name === "rollback" ||
            name === "stale" ||
            name === "missing-output"
            ? "any"
            : "routed",
        );
    if (name === "fail-fast") document = { ...document, policies: { failureMode: "fail_fast" } };
    if (name.includes("-extra-")) {
      const target = name.startsWith("any-") ? "join" : "package";
      const predecessor = name.includes("-active-")
        ? name.startsWith("any-")
          ? "b"
          : "unit"
        : name.startsWith("any-")
          ? "a"
          : "docs";
      document = {
        ...document,
        steps: [
          ...document.steps.map((step) =>
            step.id === target && step.kind !== "branch"
              ? { ...step, inputPorts: [...step.inputPorts, port("extra", false)] }
              : step,
          ),
          action("extra"),
        ],
        dataBindings: [
          ...document.dataBindings,
          outputBinding(`extra-${target}`, "extra", target, selectedGuard(target, predecessor)),
        ],
      };
    }
    if (name === "any-binding-extra")
      document = {
        ...document,
        steps: [
          ...document.steps.map((step) =>
            step.id === "join" && step.kind !== "branch"
              ? { ...step, inputPorts: [...step.inputPorts, port("extra")] }
              : step,
          ),
          action("extra"),
        ],
        dataBindings: [...document.dataBindings, outputBinding("extra-join", "extra", "join")],
      };
    if (
      ["binding-only", "guarded-all", "guarded-all-distinct", "guarded-implicit"].includes(name)
    ) {
      const guarded = name !== "binding-only";
      document = {
        ...document,
        outputs: [],
        steps: [
          {
            ...action(
              "consumer",
              name.startsWith("guarded-all") ? [edge("route"), edge("a"), edge("b")] : [],
            ),
            inputPorts: [
              port("value", name !== "guarded-all-distinct"),
              ...(name === "guarded-all-distinct" ? [port("inactive", false)] : []),
            ],
          },
          action("a"),
          ...(guarded ? [action("b"), document.steps.find((step) => step.kind === "branch")!] : []),
        ],
        dataBindings: (guarded ? ["a", "b"] : ["a"]).map((id, index) => ({
          ...outputBinding(
            `${id}-consumer`,
            id,
            "consumer",
            guarded ? branchGuard(index === 0 ? "code" : "docs") : { kind: "always" },
          ),
          target: {
            kind: "step_input" as const,
            stepId: "consumer",
            inputId: name === "guarded-all-distinct" && id === "b" ? "inactive" : "value",
          },
        })),
      };
    }
    const snapshot = seedV4(db, document);
    // Public creation remains denied; the internal fixture cannot grant admission.
    throws(
      () =>
        store.createRun({
          runId: "public-denied",
          versionSnapshot: snapshot,
          resolvedExecutions: {},
          inputs: { route: "code", payload: "x" },
          startedBy: actor,
          createdAt: AT,
        }),
      /schema version 4/,
    );
    eq(store.getRun("public-denied"), undefined);
    if (name.includes("-extra-")) {
      const any = name.startsWith("any-");
      const target = any ? "join" : "package";
      const active = name.includes("-active-");
      for (const id of any ? ["b", "a"] : ["unit", "security", "docs"])
        db.prepare(
          "UPDATE workflow_execution_steps SET status = 'succeeded', outputs_json = ?, completed_at = ? WHERE step_id = ?",
        ).run(canonicalWorkflowJson({ value: id }), AT, id);
      if (name.endsWith("-succeeded"))
        db.prepare(
          "UPDATE workflow_execution_steps SET status = 'succeeded', outputs_json = ?, completed_at = ? WHERE step_id = 'extra'",
        ).run('{"value":"extra"}', AT);
      else if (name.endsWith("-failed") || name.endsWith("-unknown"))
        db.prepare("UPDATE workflow_execution_steps SET status = ? WHERE step_id = 'extra'").run(
          name.endsWith("-failed") ? "failed" : "needs_attention",
        );
      store.advanceRun("run", AT);
      const decision = () =>
        db
          .prepare(
            "SELECT decision_json, declared_predecessor_ids_json, selected_binding_ids_json FROM workflow_branch_join_decisions WHERE join_step_id = ?",
          )
          .get(target);
      const selected = decision();
      eq(Boolean(selected), true);
      const expected = any ? { b: "b" } : { unit: "unit", security: "security" };
      if (active) {
        eq(step(target).status, "pending");
        store.advanceRun("run", AT);
        eq(decision(), selected);
        succeed("extra", { value: "extra" });
      }
      eq(step(target).status, "running");
      eq(step(target).inputs, active ? { ...expected, extra: "extra" } : expected);
      eq(decision(), selected);
      store.advanceRun("run", AT);
      eq(store.listDispatches("run").filter((item) => item.step.stepId === target).length, 1);
      eq(decision(), selected);
      return { name, assertions };
    }
    if (name === "any-binding-extra") {
      store.advanceRun("run", AT);
      succeed("b");
      eq(step("join").status, "pending");
      succeed("extra");
      eq(step("join").inputs, { b: "b-value", extra: "extra-value" });
      eq(step("join").status, "running");
      store.advanceRun("run", AT);
      eq(store.listDispatches("run").filter((item) => item.step.stepId === "join").length, 1);
      return { name, assertions };
    }
    if (
      ["binding-only", "guarded-all", "guarded-all-distinct", "guarded-implicit"].includes(name)
    ) {
      if (name.startsWith("guarded-all")) {
        // Exact reviewer reproduction: both sources are authoritative before the selector runs.
        db.prepare(
          "UPDATE workflow_execution_steps SET status = 'succeeded', outputs_json = ?, completed_at = ? WHERE step_id IN ('a', 'b')",
        ).run('{"value":"selected-value"}', AT);
        store.advanceRun("run", AT);
      } else {
        store.advanceRun("run", AT);
        eq(step("consumer").status, "pending");
        eq(step("a").status, "running");
        succeed("a", { value: "selected-value" });
      }
      eq(step("consumer").inputs, { value: "selected-value" });
      eq(step("consumer").status, "running");
      store.advanceRun("run", AT);
      eq(store.listDispatches("run").filter((item) => item.step.stepId === "consumer").length, 1);
      succeed("consumer");
      eq(step("consumer").status, "succeeded");
      return { name, assertions };
    }
    if (name.endsWith("-attention") || name.startsWith("attention-")) {
      store.advanceRun("run", AT);
      const unknown = name === "invoke-attention" || name.startsWith("attention-");
      if (unknown) {
        store.applyInvocationOutcome({
          runId: "run",
          stepId: "producer",
          observedAt: AT,
          transactionReconcile: () => ({
            status: "unknown_completion",
            reason: "Await authoritative child",
          }),
        });
      } else {
        db.transaction(() =>
          store.applyControlStepTransitionInTransaction({
            runId: "run",
            stepId: "producer",
            observedAt: AT,
            controllerKind: name === "repeat-attention" ? "repeat" : "external_wait",
            disposition: "needs_attention",
            reason: "Await authoritative controller",
          }),
        )();
      }
      store.advanceRun("run", AT);
      eq(step("route").status, "needs_attention");
      const beforeCounts = counts();
      store.advanceRun("run", AT);
      eq(counts(), beforeCounts);
      eq(step("route").status, "needs_attention");
      if (name === "attention-cancel") {
        store.cancelRun("run", "Cancel uncertain producer", actor, AT);
        store.advanceRun("run", AT);
        eq(step("route").status, "cancelled");
        eq(store.getRun("run")!.status, "cancelled");
        return { name, assertions };
      }
      if (name === "attention-inert") {
        db.prepare(
          `INSERT INTO workflow_branch_selections
          (run_id, branch_step_id, decision_kind, selection_fence, outcome_id, source_value_json,
           source_value_digest, decision_json, decision_digest, imported_inert, created_at)
          VALUES ('run', 'route', 'selected', 'imported-fence', 'code', '"code"', 'imported-source', '{}', 'imported-digest', 1, ?)`,
        ).run(AT);
      }
      if (unknown) {
        store.applyInvocationOutcome({
          runId: "run",
          stepId: "producer",
          observedAt: AT,
          transactionReconcile: () => ({ status: "succeeded", outputs: { route: "code" } }),
        });
      } else {
        db.transaction(() =>
          store.applyControlStepTransitionInTransaction({
            runId: "run",
            stepId: "producer",
            observedAt: AT,
            controllerKind: name === "repeat-attention" ? "repeat" : "external_wait",
            disposition: "succeed",
            outputs: { route: "code" },
          }),
        )();
      }
      if (name === "attention-inert") {
        eq(step("route").status, "needs_attention");
        eq(step("unit").status, "needs_attention");
        eq(counts(), beforeCounts);
        store.advanceRun("run", AT);
        eq(counts(), beforeCounts);
        eq(
          db
            .prepare(
              "SELECT imported_inert, decision_digest FROM workflow_branch_selections WHERE branch_step_id = 'route'",
            )
            .get(),
          { imported_inert: 1, decision_digest: "imported-digest" },
        );
        return { name, assertions };
      }
      eq(step("route").status, "succeeded");
      eq(step("unit").status, "running");
      eq(step("security").status, "running");
      eq(step("docs").status, "skipped");
      const resumedCounts = counts();
      store.advanceRun("run", AT);
      eq(counts(), resumedCounts);
      return { name, assertions };
    }
    if (name === "missing-output") {
      db.prepare(
        "UPDATE workflow_execution_steps SET status = 'succeeded', completed_at = ? WHERE run_id = 'run' AND step_id = 'a'",
      ).run(AT);
      throws(() => store.advanceRun("run", AT), /Selected bindings are unavailable/);
      eq(db.prepare("SELECT COUNT(*) AS n FROM workflow_branch_join_decisions").get(), { n: 0 });
      eq(counts(), []);
      return { name, assertions };
    }
    if (name === "stale") {
      db.prepare(
        "UPDATE workflow_execution_runs SET workflow_digest = 'stale' WHERE id = 'run'",
      ).run();
      throws(() => store.advanceRun("run", AT), /Pinned schema-v4/);
      eq(counts(), []);
      return { name, assertions };
    }
    if (name === "missing-input" || name === "fail-fast")
      db.prepare("UPDATE workflow_execution_runs SET inputs_json = ? WHERE id = 'run'").run(
        canonicalWorkflowJson({ route: "code" }),
      );
    if (name === "cancel") {
      db.exec("BEGIN IMMEDIATE");
      store.cancelRunInTransaction("run", "cancel before readiness", actor, AT);
      db.exec("ROLLBACK");
      eq(store.getRun("run")!.status, "running");
      eq(db.prepare("SELECT COUNT(*) AS n FROM workflow_branch_selections").get(), { n: 0 });
      db.exec("BEGIN IMMEDIATE");
      store.cancelRunInTransaction("run", "cancel before readiness", actor, AT);
      db.exec("COMMIT");
      store.cancelRun("run", "duplicate", actor, AT);
      eq(store.getRun("run")!.status, "cancelled");
      eq(counts(), []);
      eq(db.prepare("SELECT decision_kind FROM workflow_branch_selections").all(), [
        { decision_kind: "cancelled" },
      ]);
      eq(db.prepare("SELECT decision_kind FROM workflow_branch_join_decisions").all(), [
        { decision_kind: "cancelled" },
      ]);
      return { name, assertions };
    }
    store.advanceRun("run", AT);
    if (name === "fail-fast") {
      eq(store.getRun("run")!.status, "failed");
      eq(counts(), []);
      eq(step("security").status, "cancelled");
      return { name, assertions };
    }
    if (name === "missing-input") {
      eq(step("unit").status, "failed");
      eq(step("security").status, "failed");
      eq(counts(), []);
      return { name, assertions };
    }
    if (name === "rollback") {
      db.exec(
        "CREATE TRIGGER reject_join BEFORE INSERT ON workflow_effect_outbox WHEN NEW.step_id = 'join' BEGIN SELECT RAISE(ABORT, 'fixture ready write rejected'); END",
      );
      throws(() => succeed("b"), /fixture ready write rejected/);
      eq(step("b").status, "running");
      eq(step("join").status, "pending");
      eq(db.prepare("SELECT COUNT(*) AS n FROM workflow_branch_join_decisions").get(), { n: 0 });
      eq(db.prepare("SELECT COUNT(*) AS n FROM workflow_step_completion_orders").get(), { n: 0 });
      db.exec("DROP TRIGGER reject_join");
      succeed("b");
      eq(step("join").inputs, { b: "b-value" });
      return { name, assertions };
    }
    if (name === "any-unknown" || name === "any-cancelled") {
      const dispatch = store.listDispatches("run").find((entry) => entry.step.stepId === "a")!;
      const result: WorkflowActionResult = {
        status: "unknown_completion",
        summary: "unknown",
        outputs: { value: "must-not-leak" },
        error: "unknown",
      };
      store.applyActionOutcome({
        runId: "run",
        stepId: "a",
        attempt: 1,
        attemptFence: dispatch.attempt.attemptFence!,
        effectId: dispatch.effect.id,
        resultDigest: digest(result),
        result,
        observedAt: AT,
      });
      succeed("b");
      eq(step("join").inputs, { b: "b-value" });
      if (name === "any-cancelled") {
        const before = counts();
        store.cancelRun("run", "cancel after winner", actor, AT);
        store.advanceRun("run", LATER);
        eq(counts(), before);
        eq(step("join").status, "cancelled");
        eq(db.prepare("SELECT winner_step_id FROM workflow_branch_join_decisions").get(), {
          winner_step_id: "b",
        });
      } else {
        succeed("join");
        eq(step("join").status, "succeeded");
      }
      return { name, assertions };
    }
    if (name === "any") {
      succeed("b");
      succeed("a");
      eq(step("join").inputs, { b: "b-value" });
      eq(
        db
          .prepare(
            "SELECT step_id, completion_order FROM workflow_step_completion_orders ORDER BY completion_order",
          )
          .all(),
        [
          { step_id: "b", completion_order: 1 },
          { step_id: "a", completion_order: 2 },
        ],
      );
      const before = counts();
      store.advanceRun("run", AT);
      eq(counts(), before);
      succeed("join");
      eq(store.getRun("run")!.outputs, { result: "join-value" });
      eq(store.getRun("run")!.status, "succeeded");
      return { name, assertions };
    }
    if (producerKind) {
      eq(step("route").status, "pending");
      eq(step("unit").status, "pending");
      if (name === "decision-cancel") {
        store.respondDecision({
          runId: "run",
          decisionId: store.getRun("run")!.decisions[0]!.id,
          outcomeId: "cancel",
          response: { route: "code" },
          actor,
          resolvedAt: AT,
        });
        eq(store.getRun("run")!.status, "cancelled");
        eq(counts(), []);
        eq(db.prepare("SELECT decision_kind FROM workflow_branch_selections").get(), {
          decision_kind: "cancelled",
        });
        return { name, assertions };
      }
      if (name === "invoke-failed" || name === "repeat-failed" || name === "external-wait-failed") {
        if (producerKind === "invoke")
          store.applyInvocationOutcome({
            runId: "run",
            stepId: "producer",
            observedAt: AT,
            transactionReconcile: () => ({ status: "failed", error: "fixture failure" }),
          });
        else {
          db.exec("BEGIN IMMEDIATE");
          store.applyControlStepTransitionInTransaction({
            runId: "run",
            stepId: "producer",
            controllerKind: producerKind as "repeat" | "external_wait",
            disposition: "fail",
            reason: "fixture failure",
            observedAt: AT,
          });
          db.exec("COMMIT");
        }
        eq(step("producer").status, "failed");
        eq(step("route").status, "skipped");
        eq(step("unit").status, "skipped");
        eq(counts(), []);
        return { name, assertions };
      }
      if (name === "timeout") {
        store.expireDue(LATER);
        eq(step("producer").status, "failed");
        eq(step("route").status, "skipped");
        eq(step("unit").status, "skipped");
        return { name, assertions };
      }
      if (name === "recovery" || name === "paused-failure" || name === "recovery-failed") {
        const dispatch = store.listDispatches("run")[0]!;
        const result: WorkflowActionResult = {
          status: "unknown_completion",
          summary: "unknown",
          outputs: {},
          error: "unknown",
        };
        store.applyActionOutcome({
          runId: "run",
          stepId: "producer",
          attempt: 1,
          attemptFence: dispatch.attempt.attemptFence!,
          effectId: dispatch.effect.id,
          resultDigest: digest(result),
          result,
          observedAt: AT,
        });
        const success: WorkflowActionResult = {
          status: "succeeded",
          summary: "reconciled",
          outputs: { route: "code" },
        };
        if (name === "paused-failure") {
          store.failPausedAttempt({
            runId: "run",
            stepId: "producer",
            attempt: 1,
            attemptFence: dispatch.attempt.attemptFence!,
            effectId: dispatch.effect.id,
            idempotencyKey: "fail-paused",
            actor,
            reason: "confirmed failure",
            at: AT,
          });
          eq(step("producer").status, "failed");
          eq(step("route").status, "skipped");
          eq(step("unit").status, "skipped");
          return { name, assertions };
        }
        store.applyReconciliation({
          target: {
            runId: "run",
            stepId: "producer",
            attempt: 1,
            attemptFence: dispatch.attempt.attemptFence!,
            effectId: dispatch.effect.id,
            idempotencyKey: "reconcile",
            actor,
            reason: "authoritative result",
            at: AT,
          },
          reconciler: { id: "fixture", version: 1 },
          receipt: {
            kind: "reconciliation",
            source: "fixture",
            observedAt: AT,
            reference: "fixture-receipt",
            digest: digest(success),
          },
          resolution:
            name === "recovery-failed"
              ? {
                  outcome: "confirmed_failed",
                  failure: {
                    class: "known_terminal",
                    code: "fixture_failed",
                    message: "confirmed failure",
                    evidence: [],
                  },
                }
              : {
                  outcome: "confirmed_succeeded",
                  resultDigest: digest(success),
                  result: success,
                },
        });
        if (name === "recovery-failed") {
          eq(step("producer").status, "failed");
          eq(step("route").status, "skipped");
          eq(step("unit").status, "skipped");
          return { name, assertions };
        }
      } else if (producerKind === "action") succeed("producer", { route: "code" });
      else if (producerKind === "agent") {
        const dispatch = store.listDispatches("run")[0]!;
        store.attachAgentExecution({
          runId: "run",
          stepId: "producer",
          attempt: 1,
          effectId: dispatch.effect.id,
          executorId: "fixture-agent",
          attemptFence: "fixture-agent-fence",
          at: AT,
        });
        const result = {
          version: 1 as const,
          status: "succeeded" as const,
          summary: "fixture",
          outputs: { route: "code" },
        };
        store.applyAgentOutcome({
          executionId: "fixture-agent",
          runId: "run",
          stepId: "producer",
          attempt: 1,
          attemptFence: "fixture-agent-fence",
          effectId: dispatch.effect.id,
          resultDigest: digest(result),
          outcome: "succeeded",
          result,
          observedAt: AT,
        });
      } else if (producerKind === "decision") {
        store.respondDecision({
          runId: "run",
          decisionId: store.getRun("run")!.decisions[0]!.id,
          outcomeId: "continue",
          response: { route: "code" },
          actor,
          resolvedAt: AT,
        });
      } else if (producerKind === "invoke") {
        store.applyInvocationOutcome({
          runId: "run",
          stepId: "producer",
          observedAt: AT,
          transactionReconcile: () => ({ status: "succeeded", outputs: { route: "code" } }),
        });
      } else {
        db.exec("BEGIN IMMEDIATE");
        store.applyControlStepTransitionInTransaction({
          runId: "run",
          stepId: "producer",
          controllerKind: producerKind,
          disposition: "succeed",
          outputs: { route: "code" },
          observedAt: AT,
        });
        db.exec("COMMIT");
      }
    }
    eq(step("route").status, "succeeded");
    eq(step("docs").status, "skipped");
    eq(step("unit").inputs, { payload: "durable-input" });
    succeed("security");
    eq(step("package").status, "pending");
    succeed("unit");
    eq(step("package").inputs, { unit: "unit-value", security: "security-value" });
    succeed("package");
    eq(step("final").inputs, { package: "package-value" });
    succeed("final");
    eq(store.getRun("run")!.outputs, { result: "final-value" });
    eq(store.getRun("run")!.status, "succeeded");
    eq(
      counts().every((row) => (row as { count: number }).count === 1),
      true,
    );
    eq(db.prepare("SELECT COUNT(*) AS n FROM workflow_effect_outbox WHERE run_id = 'run'").get(), {
      n: counts().length,
    });
    eq(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM workflow_execution_attempts a LEFT JOIN workflow_effect_outbox e ON e.id = a.effect_id WHERE a.run_id = 'run' AND e.id IS NULL",
        )
        .get(),
      { n: 0 },
    );
    eq(db.prepare("SELECT COUNT(*) AS n FROM workflow_branch_selections").get(), { n: 1 });
    eq(db.prepare("SELECT COUNT(*) AS n FROM workflow_branch_join_decisions").get(), { n: 1 });
    const before = counts();
    store.advanceRun("run", LATER);
    eq(counts(), before);
    return { name, assertions };
  } finally {
    db.close();
  }
}

function restartPhase(path: string, phase: string) {
  const { db, store, succeed, step, counts } = runtime(path);
  try {
    if (phase === "prepare") {
      seedV4(db, v4Document("any"));
      store.advanceRun("run", AT);
      succeed("b");
      assert.deepEqual(step("join").inputs, { b: "b-value" });
    } else {
      const before = counts();
      store.advanceRun("run", LATER);
      assert.deepEqual(counts(), before);
      assert.deepEqual(step("join").inputs, { b: "b-value" });
      succeed("a");
      succeed("join");
      assert.equal(store.getRun("run")!.status, "succeeded");
      assert.deepEqual(
        db.prepare("SELECT COUNT(*) AS n FROM workflow_branch_join_decisions").get(),
        { n: 1 },
      );
      assert.equal(
        counts().every((row) => (row as { count: number }).count === 1),
        true,
      );
    }
  } finally {
    db.close();
  }
}

async function compiledDaemonJourney(executable: string, directory: string) {
  const dataDir = join(directory, "daemon-data");
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(join(dataDir, "agent-canvas.sqlite"));
  initializeDaemonDatabase(db);
  const asDecisions = (document: WorkflowExecutableDocumentV4): WorkflowExecutableDocumentV4 => ({
    ...document,
    steps: document.steps.map(
      (step): WorkflowExecutableStepV4 =>
        step.kind === "branch"
          ? step
          : {
              id: step.id,
              title: step.title,
              kind: "decision",
              dependsOn: step.dependsOn,
              dependencyJoin: step.dependencyJoin,
              inputPorts: step.inputPorts,
              outputPorts: step.outputPorts,
              question: "Deterministic harness completion",
              inputSchema: {
                type: "object",
                properties: { value: stringSchema },
                required: ["value"],
              },
              outcomes: [
                { id: "continue", label: "Continue", response: "approve", runOutcome: "continue" },
              ],
            },
    ),
  });
  seedV4(db, asDecisions(v4Document("any")), "daemon-any");
  seedV4(db, asDecisions(v4Document()), "daemon-routed");
  seedV4(db, asDecisions(v4Document()), "daemon-cancel");
  const portNumber = await new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolvePort(port));
    });
  });
  const base = `http://127.0.0.1:${portNumber}`;
  const origin = "http://127.0.0.1:5173";
  const logs: string[] = [];
  let daemon: ReturnType<typeof spawn> | undefined;
  const request = async (path: string, body?: Record<string, unknown>) => {
    const response = await fetch(`${base}${path}`, {
      method: body ? "POST" : "GET",
      headers: { origin, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const content = await response.text();
    assert.equal(response.ok, true, `${path}: ${response.status} ${content}`);
    return JSON.parse(content);
  };
  const waitFor = async (condition: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (await condition()) return;
      await Bun.sleep(100);
    }
    throw new Error(`Compiled daemon did not reach expected state: ${logs.join("")}`);
  };
  const start = async () => {
    daemon = spawn(executable, [], {
      env: {
        ...process.env,
        AGENT_CANVAS_DATA_DIR: dataDir,
        AGENT_CANVAS_DAEMON_PORT: String(portNumber),
        AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
        AGENT_CANVAS_ALLOWED_ROOTS: process.cwd(),
        AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: origin,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    daemon.stdout?.on("data", (data) => logs.push(String(data)));
    daemon.stderr?.on("data", (data) => logs.push(String(data)));
    await waitFor(async () => {
      if (daemon?.exitCode !== null) throw new Error(logs.join(""));
      try {
        return (await fetch(`${base}/health`)).ok;
      } catch {
        return false;
      }
    });
  };
  const stop = async () => {
    if (!daemon || daemon.exitCode !== null) return;
    const child = daemon;
    const stopped = new Promise<void>((done) => child.once("exit", () => done()));
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    await stopped;
    clearTimeout(timer);
  };
  const stepRow = (runId: string, id: string) =>
    db
      .prepare(
        "SELECT status, inputs_json FROM workflow_execution_steps WHERE run_id = ? AND step_id = ?",
      )
      .get(runId, id) as { status: string; inputs_json: string };
  const respond = async (runId: string, stepId: string) => {
    await waitFor(() => stepRow(runId, stepId).status === "waiting_human");
    const row = db
      .prepare(
        "SELECT id FROM workflow_execution_decisions WHERE run_id = ? AND step_id = ? AND status = 'open'",
      )
      .get(runId, stepId) as { id: string };
    return request(`/api/workflow-runs/${runId}/decisions/${row.id}/respond`, {
      outcomeId: "continue",
      response: { value: `${stepId}-value` },
    });
  };
  try {
    await start();
    await respond("daemon-any", "b");
    assert.deepEqual(JSON.parse(stepRow("daemon-any", "join").inputs_json), { b: "b-value" });
    await stop();
    await start();
    assert.deepEqual(JSON.parse(stepRow("daemon-any", "join").inputs_json), { b: "b-value" });
    await respond("daemon-any", "a");
    const any = await respond("daemon-any", "join");
    assert.equal(any.run.status, "succeeded");
    assert.deepEqual(any.run.outputs, { result: "join-value" });
    await respond("daemon-routed", "security");
    await respond("daemon-routed", "unit");
    assert.deepEqual(JSON.parse(stepRow("daemon-routed", "package").inputs_json), {
      security: "security-value",
      unit: "unit-value",
    });
    assert.equal(stepRow("daemon-routed", "docs").status, "skipped");
    await respond("daemon-routed", "package");
    const routed = await respond("daemon-routed", "final");
    assert.equal(routed.run.status, "succeeded");
    assert.deepEqual(routed.run.outputs, { result: "final-value" });
    const cancelled = await request("/api/workflow-runs/daemon-cancel/cancel", {
      reason: "compiled harness cancellation",
    });
    assert.equal(cancelled.run.status, "cancelled");
    assert.deepEqual(
      db
        .prepare(
          "SELECT decision_kind FROM workflow_branch_join_decisions WHERE run_id = 'daemon-cancel'",
        )
        .get(),
      { decision_kind: "cancelled" },
    );
    assert.deepEqual(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM workflow_branch_join_decisions WHERE run_id = 'daemon-any'",
        )
        .get(),
      { n: 1 },
    );
    assert.deepEqual(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM workflow_execution_decisions WHERE run_id = 'daemon-any' AND step_id = 'join'",
        )
        .get(),
      { n: 1 },
    );
    assert.deepEqual(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name = 'workflow_step_completion_order_on_success'",
        )
        .get(),
      { n: 1 },
    );
    return {
      executable,
      httpBoundary: true,
      restart: true,
      branchAllAnySelected: true,
      cancellation: true,
      dataDir,
      providerBacked: false,
    };
  } finally {
    await stop();
    writeFileSync(join(directory, "daemon.log"), logs.join(""));
    db.close();
  }
}

if (import.meta.main) {
  const [mode, path] = process.argv.slice(2);
  if (mode === "prepare" || mode === "resume") restartPhase(path!, mode);
  else {
    const directory = resolve(path ?? `.tmp/v4-compiled-${randomUUID()}`);
    mkdirSync(directory, { recursive: true });
    const results = V4_CASES.map((name) => runV4Case(name, join(directory, `${name}.sqlite`)));
    for (const phase of ["prepare", "resume"]) {
      const child = spawnSync(process.execPath, [phase, join(directory, "restart.sqlite")], {
        encoding: "utf8",
      });
      assert.equal(child.status, 0, child.stderr);
    }
    const daemon = process.argv[4]
      ? await compiledDaemonJourney(resolve(process.argv[4]), directory)
      : undefined;
    const evidence = {
      sourceHead: spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim(),
      executableDigest: createHash("sha256").update(readFileSync(process.execPath)).digest("hex"),
      daemonExecutableDigest: process.argv[4]
        ? createHash("sha256")
            .update(readFileSync(resolve(process.argv[4])))
            .digest("hex")
        : undefined,
      daemon,
      kind: "compiled-daemon-runtime-harness",
      providerBacked: false,
      publicV4Admission: false,
      executable: process.execPath,
      results,
      assertions: results.reduce((sum, result) => sum + result.assertions, 0),
      restart: "passed across two processes",
      directory,
    };
    writeFileSync(join(directory, "evidence.json"), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify(evidence, null, 2));
  }
}
