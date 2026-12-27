import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type WorkflowAuthoredExecutableDocument,
  type WorkflowActor,
  type WorkflowExecutableDocument,
  type WorkflowTriggerReceipt,
} from "@agent-canvas/shared";
import {
  upgradeWorkflowDocumentV3ToV4,
  type WorkflowExecutableDocumentV4,
} from "../../../shared/src/workflow-branch-join-contract";
import { initializeDaemonDatabase } from "../db/schema";
import { migrateWorkflowBranchJoinSelection0060 } from "../db/workflow-branch-join-selection-migration";
import { createWorkflowControlProductionBridge } from "./control-runtime-production";
import { createWorkflowControlRuntimeLifecycle } from "./control-runtime-lifecycle";
import { createWorkflowExecutionActions } from "./execution-actions";
import { createWorkflowExecutionProfileStore } from "./execution-profile-store";
import { createWorkflowExecutionStore } from "./execution-store";
import { createWorkflowInvocationExecutionController } from "./invocation-execution-controller";
import { createWorkflowInvocationOrchestrator } from "./invocation-orchestrator";
import { createWorkflowInvocationRootLauncher } from "./invocation-root-launcher";
import { createWorkflowInvocationStore } from "./invocation-store";
import { createWorkflowScheduler, type WorkflowActionRegistration } from "./scheduler";
import { workflowCapabilityDigest } from "./execution-dependencies";
import { preflightStandaloneWorkflowDraft } from "./preflight";
import { createWorkflowStore } from "./store";

const T0 = "2026-09-09T08:00:00.000Z";
const T1 = "2026-09-09T08:00:01.000Z";
const T2 = "2026-09-09T08:00:02.000Z";
const ACTOR: WorkflowActor = { kind: "human", id: "control-production-test" };
const EXECUTION = {
  contextId: "context-1",
  providerInstanceId: "provider-1",
  runtimeMode: "approval-required" as const,
};

function childDocument(): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 2,
    title: "Repeat child",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [{ id: "status", schema: { type: "string" }, required: true }],
    steps: [
      {
        id: "result",
        title: "Choose result",
        kind: "decision",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [{ id: "status", schema: { type: "string" }, required: true }],
        question: "Result?",
        inputSchema: {
          type: "object",
          properties: { status: { type: "string" } },
          required: ["status"],
          additionalProperties: false,
        },
        outcomes: [
          { id: "continue", label: "Continue", response: "approve", runOutcome: "continue" },
          { id: "fail", label: "Fail", response: "deny", runOutcome: "fail" },
        ],
      },
    ],
    dataBindings: [
      {
        id: "status-output",
        source: { kind: "step_output", stepId: "result", outputId: "status" },
        target: { kind: "workflow_output", outputId: "status" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

function repeatDocument(
  target: { workflowId: string; version: number; digest: string },
  options: { maxIterations?: number; onExhausted?: "fail" | "needs_attention" } = {},
): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 3,
    title: "Repeat root",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [{ id: "status", schema: { type: "string" }, required: true }],
    steps: [
      {
        id: "repeat",
        title: "Repeat",
        kind: "repeat",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [{ id: "status", schema: { type: "string" }, required: true }],
        target,
        execution: { kind: "inherit_root" },
        inputBindings: [],
        outputBindings: [{ workflowOutputId: "status", stepOutputId: "status" }],
        until: { kind: "child_output_equals", outputId: "status", value: "done" },
        maxIterations: options.maxIterations ?? 2,
        timeoutMs: 60_000,
        onExhausted: options.onExhausted ?? "fail",
        onTimeout: "needs_attention",
      },
    ],
    dataBindings: [
      {
        id: "repeat-output",
        source: { kind: "step_output", stepId: "repeat", outputId: "status" },
        target: { kind: "workflow_output", outputId: "status" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

function waitDocument(onTimeout: "fail" | "needs_attention"): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 3,
    title: "Wait root",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [{ id: "fact", schema: { type: "string" }, required: true }],
    outputs: [{ id: "head", schema: { type: "string" }, required: true }],
    steps: [
      {
        id: "wait",
        title: "Wait",
        kind: "external_wait",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [{ id: "fact", schema: { type: "string" }, required: true }],
        outputPorts: [{ id: "head", schema: { type: "string" }, required: true }],
        eventContract: { capabilityId: "test.event", version: 1 },
        integrationId: "test-integration",
        predicates: [{ fieldId: "action", operator: "equals", value: "done" }],
        correlation: { kind: "fact", factIdInputId: "fact" },
        causality: { kind: "run_started" },
        applicability: { kind: "immutable_context" },
        outputBindings: [{ fieldId: "head", stepOutputId: "head" }],
        timeoutMs: 1_000,
        onTimeout,
      },
    ],
    dataBindings: [
      {
        id: "fact-input",
        source: { kind: "workflow_input", inputId: "fact" },
        target: { kind: "step_input", stepId: "wait", inputId: "fact" },
      },
      {
        id: "head-output",
        source: { kind: "step_output", stepId: "wait", outputId: "head" },
        target: { kind: "workflow_output", outputId: "head" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

const CONTROL_CATALOG = {
  read: () => ({
    eventContracts: [
      {
        capabilityId: "test.event",
        version: 1,
        fields: [
          { id: "action", schema: { type: "string" } },
          { id: "head", schema: { type: "string" } },
        ],
      },
    ],
    integrations: [
      {
        integrationId: "test-integration",
        definitionId: "test",
        definitionVersion: 1,
        bindingDigest: "sha256:test-binding",
        eventContracts: [{ capabilityId: "test.event", version: 1 }],
        contextBindings: [],
      },
    ],
  }),
};

function seedVersion(
  db: Database,
  workflowId: string,
  executable: WorkflowAuthoredExecutableDocument,
) {
  const digest = workflowExecutableDigest(executable);
  db.prepare(
    `INSERT INTO workflow_records
     (id, title, active_version, created_by_json, created_at, updated_at)
     VALUES (?, ?, 1, ?, ?, ?)`,
  ).run(workflowId, executable.title, canonicalWorkflowJson(ACTOR), T0, T0);
  db.prepare(
    `INSERT INTO workflow_versions
     (workflow_id, version, schema_version, digest, source_draft_revision,
      executable_json, activated_by_json, activated_at)
     VALUES (?, 1, ?, ?, 0, ?, ?, ?)`,
  ).run(
    workflowId,
    executable.documentSchemaVersion,
    digest,
    canonicalWorkflowJson(executable),
    canonicalWorkflowJson(ACTOR),
    T0,
  );
  return { workflowId, version: 1, digest };
}

function harness(
  databasePath = ":memory:",
  actions: WorkflowActionRegistration[] = [],
  initialSequence = 0,
) {
  const db = new Database(databasePath);
  initializeDaemonDatabase(db);
  migrateWorkflowBranchJoinSelection0060(db);
  let sequence = initialSequence;
  let currentTime = T0;
  const definitions = createWorkflowStore({ db, now: () => currentTime });
  const runs = createWorkflowExecutionStore({
    db,
    now: () => currentTime,
    newId: () => `run-${++sequence}`,
  });
  const scheduler = createWorkflowScheduler({
    definitions,
    runs,
    outbox: definitions,
    actions,
    installedActionCapabilities: actions.map((action) => action.definition),
    resolveAgentExecution: async () => {
      throw new Error("test workflows contain no agent steps");
    },
    dispatchAgent: async () => {
      throw new Error("test workflows contain no agent steps");
    },
    now: () => currentTime,
    newId: () => `scheduler-${++sequence}`,
    ownerId: "control-production-scheduler",
  });
  const invocations = createWorkflowInvocationStore({
    db,
    newFence: () => `fence-${++sequence}`,
    now: () => currentTime,
  });
  const orchestrator = createWorkflowInvocationOrchestrator({
    invocations,
    runs,
    scheduler,
    now: () => currentTime,
    ownerId: "control-production-orchestrator",
  });
  const launcher = createWorkflowInvocationRootLauncher({
    definitions,
    scheduler,
    orchestrator,
    controlCatalog: CONTROL_CATALOG,
    newId: () => `root-${++sequence}`,
  });
  const bridge = createWorkflowControlProductionBridge({
    db,
    runs,
    invocations,
    orchestrator,
    now: () => currentTime,
  });
  return {
    db,
    definitions,
    runs,
    scheduler,
    invocations,
    launcher,
    orchestrator,
    bridge,
    at: (value: string) => {
      currentTime = value;
    },
  };
}

function executionController(
  h: ReturnType<typeof harness>,
  controls: Parameters<
    typeof createWorkflowInvocationExecutionController
  >[0]["controls"] = h.bridge,
) {
  return createWorkflowInvocationExecutionController({
    definitions: h.definitions,
    runs: h.runs,
    invocations: h.invocations,
    launcher: h.launcher,
    orchestrator: h.orchestrator,
    controls,
  });
}

function mountedActions(h: ReturnType<typeof harness>) {
  const backgroundErrors: unknown[] = [];
  const lifecycle = createWorkflowControlRuntimeLifecycle({
    bridge: h.bridge,
    runs: h.runs,
    onBackgroundError: (error) => backgroundErrors.push(error),
  });
  const actions = createWorkflowExecutionActions({
    store: h.runs,
    scheduler: h.scheduler,
    agentExecutions: { list: () => [] },
    profiles: createWorkflowExecutionProfileStore({ db: h.db }),
    getProviderInstance: () => undefined,
    assertLocalWritable: () => undefined,
    invocations: executionController(h, lifecycle),
  });
  return { actions, lifecycle, backgroundErrors };
}

function v4(document: WorkflowExecutableDocument): WorkflowExecutableDocumentV4 {
  return upgradeWorkflowDocumentV3ToV4({
    executable: {
      ...document,
      documentSchemaVersion: 3,
      steps: document.steps.map((step) =>
        step.kind === "decision"
          ? {
              ...step,
              outcomes: [
                ...step.outcomes,
                { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
              ],
            }
          : step,
      ),
    },
    upgradedBy: ACTOR,
    upgradedAt: T0,
  }).document;
}

function composedV4(target: {
  workflowId: string;
  version: number;
  digest: string;
}): WorkflowExecutableDocumentV4 {
  const repeated = v4(repeatDocument(target)).steps[0]!;
  const wait = v4(waitDocument("fail")).steps[0]!;
  const decision = v4(childDocument()).steps[0]!;
  const edge = (stepId: string) => ({ stepId, availability: { kind: "always" as const } });
  return {
    ...v4(childDocument()),
    title: "Composed public v4",
    outputs: [],
    inputs: [
      { id: "route", schema: { type: "string" }, required: true },
      { id: "fact", schema: { type: "string" }, required: true },
    ],
    steps: [
      {
        id: "branch",
        title: "Choose route",
        kind: "branch",
        dependsOn: [],
        dependencyJoin: { kind: "all" },
        inputPorts: [],
        outputPorts: [],
        source: { kind: "workflow_input", inputId: "route" },
        outcomes: [
          { id: "go", label: "Go", match: { kind: "equals", value: "go" } },
          { id: "stop", label: "Stop", match: { kind: "default" } },
        ],
      },
      {
        ...repeated,
        dependsOn: [
          {
            stepId: "branch",
            availability: { kind: "branch_outcome_selected", stepId: "branch", outcomeId: "go" },
          },
        ],
      },
      {
        ...decision,
        id: "unused",
        dependsOn: [
          {
            stepId: "branch",
            availability: { kind: "branch_outcome_selected", stepId: "branch", outcomeId: "stop" },
          },
        ],
      },
      {
        id: "invoke",
        title: "Invoke after winner",
        kind: "invoke",
        inputPorts: [],
        outputPorts: [],
        dependsOn: [edge("repeat"), edge("unused")],
        dependencyJoin: { kind: "any", onExhausted: "fail" },
        target,
        execution: { kind: "inherit_root" },
        inputBindings: [],
        outputBindings: [],
      },
      {
        ...wait,
        dependsOn: [edge("invoke"), edge("unused")],
        dependencyJoin: {
          kind: "selected",
          selector: { kind: "branch_outcome", stepId: "branch" },
          routes: [
            { outcomeId: "go", predecessorStepIds: ["invoke"] },
            { outcomeId: "stop", predecessorStepIds: ["unused"] },
          ],
          onSelectedNonSuccess: "fail",
        },
      },
      {
        ...decision,
        id: "final",
        dependsOn: [edge("invoke"), edge("wait")],
        dependencyJoin: { kind: "all" },
      },
    ],
    dataBindings: [
      {
        id: "fact",
        source: { kind: "workflow_input", inputId: "fact" },
        target: { kind: "step_input", stepId: "wait", inputId: "fact" },
      },
    ],
  };
}

test("public v4 activation and the single mounted controller compose branch, ANY, SELECTED and ALL with v4 repeat/invoke children, wait and decisions", async () => {
  const h = harness();
  try {
    const child = seedVersion(h.db, "child", v4(childDocument()));
    const document = composedV4(child);
    h.definitions.createWorkflowDraft({ workflowId: "root", executable: document, actor: ACTOR });
    const activation = {
      workflowId: "root",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      actor: ACTOR,
      preflightIssues: [],
    };
    expect(() => h.definitions.activateWorkflowDraft(activation)).toThrow(
      "cannot be publicly activated",
    );
    const enabled = createWorkflowStore({
      db: h.db,
      controlRuntimeSupported: true,
      branchJoinRuntimeSupported: true,
      readControlCatalog: CONTROL_CATALOG.read,
    });
    enabled.activateWorkflowDraft(activation);
    const { actions, lifecycle, backgroundErrors } = mountedActions(h);
    const started = await actions.startRun(
      { workflowId: "root", inputs: { route: "go", fact: "fact-1" }, execution: EXECUTION },
      ACTOR,
    );
    expect(started.run.status).toBe("waiting_child");
    const rootId = started.run.id;
    for (const status of ["again", "done", "done"]) {
      const reservation = h.invocations
        .list(rootId)
        .find(
          (item) => item.childRunId && h.runs.getRun(item.childRunId)?.status === "waiting_human",
        );
      expect(reservation).toBeDefined();
      const childRun = h.runs.getRun(reservation!.childRunId!)!;
      expect(childRun.versionSnapshot.executable.documentSchemaVersion).toBe(4);
      await actions.respondDecision(
        childRun.id,
        childRun.decisions[0]!.id,
        { outcomeId: "continue", response: { status } },
        ACTOR,
      );
      await lifecycle.recover();
    }
    expect(h.invocations.list(rootId)).toHaveLength(3);
    expect(h.bridge.store.listRepeats(rootId)[0]?.completedIterations).toBe(2);
    expect(h.runs.getRun(rootId)?.status).toBe("waiting_external");
    expect(h.bridge.store.listWaits(rootId)).toHaveLength(1);
    insertReceipt(h.db, RECEIPT);
    h.db.exec("BEGIN IMMEDIATE");
    const matchedWaits = h.bridge.store.matchReceiptAgainstOpenWaits(RECEIPT);
    h.db.exec("COMMIT");
    lifecycle.onMatchedWaits(matchedWaits.map((wait) => wait.id));
    await lifecycle.recover();
    const ready = (await actions.getRun(rootId)).run;
    const final = ready.decisions.find(
      (item) => item.stepId === "final" && item.status === "open",
    )!;
    expect(final).toBeDefined();
    const finished = await actions.respondDecision(
      rootId,
      final.id,
      { outcomeId: "continue", response: { status: "done" } },
      ACTOR,
    );
    expect(finished.run.status).toBe("succeeded");
    expect(finished.run.attempts).toHaveLength(0);
    await lifecycle.recover();
    await lifecycle.recover();
    expect(h.invocations.list(rootId)).toHaveLength(3);
    expect(backgroundErrors).toEqual([]);
  } finally {
    h.db.close();
  }
});

test.each(["all", "any", "selected"] as const)(
  "public v4 %s action dispatch retains only the selected producer's durable provenance",
  async (joinKind) => {
    const calls: string[] = [];
    const port = { id: "value", schema: { type: "string" }, required: true };
    const objectSchema = (withValue: boolean) => ({
      type: "object",
      properties: withValue ? { value: { type: "string" } } : {},
      required: withValue ? ["value"] : [],
      additionalProperties: false,
    });
    const registrations = ["produce", "consume"].map((id): WorkflowActionRegistration => {
      const definition: WorkflowActionRegistration["definition"] = {
        capabilityId: id,
        version: 1,
        title: id,
        handler: { id, version: 1 },
        effect: "read",
        retry: { maxAttempts: 1 },
        access: { runPurposes: ["manual"], evaluationModes: [], requiresTrustedContext: true },
        profile: { requirement: "forbidden" },
        inputSchema: objectSchema(id === "consume"),
        outputSchema: objectSchema(true),
        inputSources:
          id === "consume"
            ? [
                {
                  inputId: "value",
                  source: { kind: "action", capabilityId: "produce", version: 1 },
                },
              ]
            : [],
      };
      return {
        definition,
        resolve: async ({ request, runPurpose }) => ({
          capability: { ...definition, digest: workflowCapabilityDigest(definition) },
          context: { hostId: "local", contextId: request.execution.contextId },
          runPurpose,
        }),
        execute: async ({ stepId, inputs, sourceActionBindings }) => {
          calls.push(stepId);
          if (id === "consume") {
            expect(inputs).toEqual({ value: "left" });
            expect(Object.keys(sourceActionBindings ?? {})).toEqual(["left-input"]);
            expect(sourceActionBindings?.["left-input"]?.sourceStepId).toBe("left");
          }
          return {
            status: "succeeded",
            summary: stepId,
            outputs: { value: id === "produce" ? stepId : inputs.value },
            artifacts: [],
            evidence: [],
          };
        },
      };
    });
    const h = harness(":memory:", registrations);
    try {
      const branch = composedV4({ workflowId: "unused", version: 1, digest: "unused" }).steps[0]!;
      const producer = (id: string, outcomeId: string) => ({
        id,
        kind: "action" as const,
        title: id,
        capability: { capabilityId: "produce", version: 1 },
        inputPorts: [],
        outputPorts: [port],
        dependencyJoin: { kind: "all" as const },
        dependsOn: [
          {
            stepId: "branch",
            availability: { kind: "branch_outcome_selected" as const, stepId: "branch", outcomeId },
          },
        ],
      });
      const document: WorkflowExecutableDocumentV4 = {
        ...v4(childDocument()),
        outputs: [],
        inputs: [{ id: "route", schema: { type: "string" }, required: true }],
        steps: [
          branch,
          producer("left", "go"),
          producer("right", "stop"),
          {
            id: "target",
            kind: "action",
            title: "Consume",
            capability: { capabilityId: "consume", version: 1 },
            inputPorts: [port],
            outputPorts: [port],
            dependsOn: ["left", "right"].map((stepId) => ({
              stepId,
              availability:
                joinKind === "all"
                  ? {
                      kind: "branch_outcome_selected" as const,
                      stepId: "branch",
                      outcomeId: stepId === "left" ? "go" : "stop",
                    }
                  : { kind: "always" as const },
            })),
            dependencyJoin:
              joinKind === "all"
                ? { kind: "all" }
                : joinKind === "any"
                  ? { kind: "any", onExhausted: "fail" }
                  : {
                      kind: "selected",
                      selector: { kind: "branch_outcome", stepId: "branch" },
                      routes: [
                        { outcomeId: "go", predecessorStepIds: ["left"] },
                        { outcomeId: "stop", predecessorStepIds: ["right"] },
                      ],
                      onSelectedNonSuccess: "fail",
                    },
          },
        ],
        dataBindings: ["left", "right"].map((stepId) => ({
          id: `${stepId}-input`,
          source: { kind: "step_output", stepId, outputId: "value" },
          target: { kind: "step_input", stepId: "target", inputId: "value" },
          availability:
            joinKind === "all"
              ? {
                  kind: "branch_outcome_selected",
                  stepId: "branch",
                  outcomeId: stepId === "left" ? "go" : "stop",
                }
              : { kind: "join_predecessor_selected", stepId: "target", predecessorStepId: stepId },
        })),
      };
      const { draft } = h.definitions.createWorkflowDraft({
        workflowId: "root",
        executable: document,
        actor: ACTOR,
      });
      const preflightIssues = preflightStandaloneWorkflowDraft({
        draft,
        hostId: "local",
        contexts: [],
        providerInstances: [],
        installedActionCapabilities: registrations.map((registration) => registration.definition),
      });
      expect(preflightIssues).toEqual([]);
      createWorkflowStore({
        db: h.db,
        controlRuntimeSupported: true,
        branchJoinRuntimeSupported: true,
      }).activateWorkflowDraft({
        workflowId: "root",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        actor: ACTOR,
        preflightIssues,
      });
      const mounted = mountedActions(h);
      const started = await mounted.actions.startRun(
        { workflowId: "root", inputs: { route: "go" }, execution: EXECUTION },
        ACTOR,
      );
      await h.scheduler.reconcile(started.run.id);
      expect(h.runs.getRun(started.run.id)?.status).toBe("succeeded");
      expect(calls).toEqual(["left", "target"]);
      await h.scheduler.reconcile(started.run.id);
      expect(calls).toEqual(["left", "target"]);
    } finally {
      h.db.close();
    }
  },
);

test.each([
  "missing_child",
  "invalid_join",
  "unknown_wait",
  "nonmanual_root",
  "invalid_v4_child",
  "unreachable_wait_anchor",
] as const)(
  "public v4 activation rejects %s without activating or starting anything",
  (failure) => {
    const h = harness();
    try {
      const childDocumentV4 = v4(childDocument());
      if (failure === "invalid_v4_child")
        childDocumentV4.steps = [
          {
            ...childDocumentV4.steps[0]!,
            dependsOn: [{ stepId: "missing", availability: { kind: "always" } }],
          },
        ];
      const child = seedVersion(h.db, "child", childDocumentV4);
      const document = composedV4(
        failure === "missing_child" ? { ...child, workflowId: "absent" } : child,
      );
      if (failure === "invalid_join")
        document.steps = document.steps.map((step) =>
          step.id === "wait"
            ? {
                ...step,
                dependencyJoin: {
                  kind: "selected",
                  selector: { kind: "branch_outcome", stepId: "branch" },
                  routes: [],
                  onSelectedNonSuccess: "fail",
                },
              }
            : step,
        );
      if (failure === "unknown_wait")
        document.steps = document.steps.map((step) =>
          step.kind === "external_wait" ? { ...step, integrationId: "absent" } : step,
        );
      if (failure === "unreachable_wait_anchor")
        document.steps = document.steps.map((step) =>
          step.kind === "external_wait"
            ? { ...step, causality: { kind: "dependency_completed", stepId: "unused" } }
            : step,
        );
      if (failure === "nonmanual_root")
        document.triggers = [
          ...document.triggers,
          {
            id: "external",
            kind: "external_event",
            eventContract: { capabilityId: "test.event", version: 1 },
            integrationId: "test-integration",
            predicates: [],
            inputBindings: [],
            runtimePolicy: {
              profile: { id: "unused", version: 1 },
              context: { kind: "fixed", contextId: "context-1" },
            },
            correlation: { kind: "event" },
            lateDelivery: { maxAgeMs: 60_000 },
          },
        ];
      h.definitions.createWorkflowDraft({ workflowId: "root", executable: document, actor: ACTOR });
      const definitions = createWorkflowStore({
        db: h.db,
        controlRuntimeSupported: true,
        branchJoinRuntimeSupported: true,
        readControlCatalog: CONTROL_CATALOG.read,
      });
      expect(() =>
        definitions.activateWorkflowDraft({
          workflowId: "root",
          expectedRevision: 0,
          expectedLayoutRevision: 0,
          actor: ACTOR,
          preflightIssues: [],
        }),
      ).toThrow();
      expect(definitions.getWorkflow("root")?.activeVersion).toBeUndefined();
      expect(h.runs.listRuns()).toHaveLength(0);
      expect(h.invocations.getRootPacks("root")).toBeUndefined();
    } finally {
      h.db.close();
    }
  },
);

test("public v4 ANY wait does not park without a controller while its distinct causal anchor is unfinished", async () => {
  const h = harness();
  try {
    const document = v4(waitDocument("fail"));
    const decision = v4(childDocument()).steps[0]!;
    document.steps = [
      { ...decision, id: "fast" },
      { ...decision, id: "anchor" },
      ...document.steps.map((step) =>
        step.kind === "external_wait"
          ? {
              ...step,
              dependsOn: ["fast", "anchor"].map((stepId) => ({
                stepId,
                availability: { kind: "always" as const },
              })),
              dependencyJoin: { kind: "any" as const, onExhausted: "fail" as const },
              causality: { kind: "dependency_completed" as const, stepId: "anchor" },
            }
          : step,
      ),
    ];
    h.definitions.createWorkflowDraft({ workflowId: "root", executable: document, actor: ACTOR });
    createWorkflowStore({
      db: h.db,
      controlRuntimeSupported: true,
      branchJoinRuntimeSupported: true,
      readControlCatalog: CONTROL_CATALOG.read,
    }).activateWorkflowDraft({
      workflowId: "root",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      actor: ACTOR,
      preflightIssues: [],
    });
    const { actions, lifecycle } = mountedActions(h);
    const { run } = await actions.startRun(
      { workflowId: "root", inputs: { fact: "fact-1" }, execution: EXECUTION },
      ACTOR,
    );
    await actions.respondDecision(
      run.id,
      run.decisions.find((item) => item.stepId === "fast")!.id,
      { outcomeId: "continue", response: { status: "done" } },
      ACTOR,
    );
    expect(h.runs.getRun(run.id)?.steps.find((item) => item.stepId === "wait")?.status).toBe(
      "pending",
    );
    expect(h.bridge.store.listWaits(run.id)).toHaveLength(0);
    h.at(T1);
    await actions.respondDecision(
      run.id,
      run.decisions.find((item) => item.stepId === "anchor")!.id,
      { outcomeId: "continue", response: { status: "done" } },
      ACTOR,
    );
    await lifecycle.recover();
    expect(h.runs.getRun(run.id)?.status).toBe("waiting_external");
    expect(h.bridge.store.listWaits(run.id)).toHaveLength(1);
    expect(h.bridge.store.listWaits(run.id)[0]?.notBeforeAt).toBe(T1);
  } finally {
    h.db.close();
  }
});

test.each(["recover", "cancel"] as const)(
  "public v4 ANY wait with an unknown causal invoke anchor preserves %s across reopen",
  async (outcome) => {
    const directory = mkdtempSync(join(tmpdir(), "workflow-v4-unknown-anchor-"));
    const path = join(directory, "workflow.sqlite");
    let h = harness(path);
    try {
      const target = seedVersion(h.db, "child", v4(childDocument()));
      const document = v4(waitDocument("fail"));
      document.steps = [
        { ...v4(childDocument()).steps[0]!, id: "fast" },
        {
          id: "anchor",
          title: "Anchor child",
          kind: "invoke",
          inputPorts: [],
          outputPorts: [],
          dependsOn: [],
          dependencyJoin: { kind: "all" },
          target,
          execution: { kind: "inherit_root" },
          inputBindings: [],
          outputBindings: [],
        },
        ...document.steps.map((step) =>
          step.kind === "external_wait"
            ? {
                ...step,
                dependsOn: ["fast", "anchor"].map((stepId) => ({
                  stepId,
                  availability: { kind: "always" as const },
                })),
                dependencyJoin: { kind: "any" as const, onExhausted: "fail" as const },
                causality: { kind: "dependency_completed" as const, stepId: "anchor" },
              }
            : step,
        ),
      ];
      h.definitions.createWorkflowDraft({ workflowId: "root", executable: document, actor: ACTOR });
      createWorkflowStore({
        db: h.db,
        controlRuntimeSupported: true,
        branchJoinRuntimeSupported: true,
        readControlCatalog: CONTROL_CATALOG.read,
      }).activateWorkflowDraft({
        workflowId: "root",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        actor: ACTOR,
        preflightIssues: [],
      });
      let mounted = mountedActions(h);
      const { run } = await mounted.actions.startRun(
        { workflowId: "root", inputs: { fact: "fact-1" }, execution: EXECUTION },
        ACTOR,
      );
      const invocation = h.invocations.list(run.id)[0]!;
      // Inject only the unknown boundary observation; this is not provider acceptance.
      h.runs.applyInvocationOutcome({
        runId: run.id,
        stepId: "anchor",
        observedAt: T0,
        transactionReconcile: () => ({
          status: "unknown_completion",
          reason: "interrupted child boundary",
        }),
      });
      await mounted.actions.respondDecision(
        run.id,
        run.decisions.find((item) => item.stepId === "fast")!.id,
        { outcomeId: "continue", response: { status: "done" } },
        ACTOR,
      );
      expect(h.runs.getRun(run.id)?.steps.find((item) => item.stepId === "wait")).toMatchObject({
        status: "needs_attention",
        summary: "branch_join_wait:unknown_completion",
      });
      expect(h.bridge.store.listWaits(run.id)).toHaveLength(0);
      h.db.close();
      h = harness(path);
      mounted = mountedActions(h);
      await mounted.lifecycle.recover();
      expect(h.bridge.store.listWaits(run.id)).toHaveLength(0);
      if (outcome === "cancel") {
        await mounted.actions.cancelRun(run.id, "cancel unknown causal anchor", ACTOR);
      } else {
        h.at(T1);
        const child = h.runs.getRun(invocation.childRunId!)!;
        await mounted.actions.respondDecision(
          child.id,
          child.decisions[0]!.id,
          { outcomeId: "continue", response: { status: "done" } },
          ACTOR,
        );
        await mounted.lifecycle.recover();
        expect(h.runs.getRun(run.id)?.steps.find((item) => item.stepId === "anchor")?.status).toBe(
          "succeeded",
        );
      }
      const waits = h.bridge.store.listWaits(run.id);
      expect(waits).toHaveLength(outcome === "recover" ? 1 : 0);
      if (outcome === "recover") expect(waits[0]?.notBeforeAt).toBe(T1);
      expect(h.runs.getRun(run.id)?.status).toBe(
        outcome === "recover" ? "waiting_external" : "cancelled",
      );
      const snapshot = canonicalWorkflowJson(h.runs.getRun(run.id));
      h.db.close();
      h = harness(path);
      h.at(T1);
      await mountedActions(h).lifecycle.recover();
      await mountedActions(h).lifecycle.recover();
      expect(canonicalWorkflowJson(h.runs.getRun(run.id))).toBe(snapshot);
      expect(h.bridge.store.listWaits(run.id)).toEqual(waits);
      expect(h.invocations.list(run.id)).toHaveLength(1);
    } finally {
      h.db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test.each(["all", "any", "selected", "guarded"] as const)(
  "public v4 branch honors %s human prerequisites before and after reopen",
  async (kind) => {
    const directory = mkdtempSync(join(tmpdir(), "workflow-v4-branch-gate-"));
    const path = join(directory, "workflow.sqlite");
    let h = harness(path);
    try {
      const target = seedVersion(h.db, "child", v4(childDocument()));
      const document = v4(repeatDocument(target));
      const selector = { ...composedV4(target).steps[0]!, id: "selector" };
      const gate = { ...v4(childDocument()).steps[0]!, id: "gate" };
      const branch = {
        ...composedV4(target).steps[0]!,
        dependsOn: ["gate", "other"].map((stepId) => ({
          stepId,
          availability:
            kind === "guarded"
              ? {
                  kind: "branch_outcome_selected" as const,
                  stepId: "selector",
                  outcomeId: stepId === "gate" ? "go" : "stop",
                }
              : { kind: "always" as const },
        })),
        dependencyJoin:
          kind === "any"
            ? { kind: "any" as const, onExhausted: "fail" as const }
            : kind === "selected"
              ? {
                  kind: "selected" as const,
                  selector: { kind: "branch_outcome" as const, stepId: "selector" },
                  routes: [
                    { outcomeId: "go", predecessorStepIds: ["gate"] },
                    { outcomeId: "stop", predecessorStepIds: ["other"] },
                  ],
                  onSelectedNonSuccess: "fail" as const,
                }
              : { kind: "all" as const },
      };
      document.inputs = [{ id: "route", schema: { type: "string" }, required: true }];
      document.outputs = [];
      document.dataBindings = [];
      document.steps = [
        gate,
        { ...gate, id: "other" },
        selector,
        branch,
        ...document.steps.map((step) => ({
          ...step,
          dependsOn: [
            {
              stepId: "branch",
              availability: {
                kind: "branch_outcome_selected" as const,
                stepId: "branch",
                outcomeId: "go",
              },
            },
          ],
        })),
      ];
      h.definitions.createWorkflowDraft({ workflowId: "root", executable: document, actor: ACTOR });
      createWorkflowStore({
        db: h.db,
        controlRuntimeSupported: true,
        branchJoinRuntimeSupported: true,
        readControlCatalog: CONTROL_CATALOG.read,
      }).activateWorkflowDraft({
        workflowId: "root",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        actor: ACTOR,
        preflightIssues: [],
      });
      const { run } = await mountedActions(h).actions.startRun(
        { workflowId: "root", inputs: { route: "go" }, execution: EXECUTION },
        ACTOR,
      );
      expect(run.decisions.find((item) => item.stepId === "gate")?.status).toBe("open");
      expect(run.steps.find((item) => item.stepId === "branch")?.status).toBe("pending");
      expect(h.invocations.list(run.id)).toHaveLength(0);
      h.db.close();
      // Reopened test adapters must not reuse their deterministic generated IDs.
      h = harness(path, [], 1000);
      let mounted = mountedActions(h);
      await mounted.lifecycle.recover();
      expect(h.runs.getRun(run.id)?.steps.find((item) => item.stepId === "branch")?.status).toBe(
        "pending",
      );
      expect(h.invocations.list(run.id)).toHaveLength(0);
      // ANY may choose the second authored predecessor; SELECTED/guarded must wait for gate.
      if (kind !== "guarded") {
        await mounted.actions.respondDecision(
          run.id,
          run.decisions.find((item) => item.stepId === "other")!.id,
          { outcomeId: "continue", response: { status: "done" } },
          ACTOR,
        );
        expect(h.invocations.list(run.id)).toHaveLength(kind === "any" ? 1 : 0);
      }
      await mounted.actions.respondDecision(
        run.id,
        run.decisions.find((item) => item.stepId === "gate")!.id,
        { outcomeId: "continue", response: { status: "done" } },
        ACTOR,
      );
      expect(h.runs.getRun(run.id)?.steps.find((item) => item.stepId === "branch")?.status).toBe(
        "succeeded",
      );
      const invocations = h.invocations.list(run.id);
      expect(invocations).toHaveLength(1);
      const selections = h.db
        .prepare("SELECT * FROM workflow_branch_join_decisions WHERE run_id = ?")
        .all(run.id);
      h.db.close();
      h = harness(path, [], 2000);
      mounted = mountedActions(h);
      await mounted.lifecycle.recover();
      await mounted.lifecycle.recover();
      expect(h.invocations.list(run.id)).toEqual(invocations);
      expect(
        h.db.prepare("SELECT * FROM workflow_branch_join_decisions WHERE run_id = ?").all(run.id),
      ).toEqual(selections);
    } finally {
      h.db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test("public v4 repeat child cancellation survives database reopen without redispatch", async () => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-v4-public-cancel-"));
  const path = join(directory, "workflow.sqlite");
  let h = harness(path);
  try {
    const child = seedVersion(h.db, "child", v4(childDocument()));
    seedVersion(h.db, "root", composedV4(child));
    const started = await mountedActions(h).actions.startRun(
      { workflowId: "root", inputs: { route: "go", fact: "fact-1" }, execution: EXECUTION },
      ACTOR,
    );
    const reservation = h.invocations.list(started.run.id)[0]!;
    expect(h.runs.getRun(reservation.childRunId!)?.status).toBe("waiting_human");
    h.db.close();
    h = harness(path);
    const mounted = mountedActions(h);
    await mounted.lifecycle.recover();
    expect(h.invocations.list(started.run.id)).toHaveLength(1);
    expect(h.invocations.list(started.run.id)[0]?.childRunId).toBe(reservation.childRunId);
    await mounted.actions.cancelRun(started.run.id, "cancel reopened V4 tree", ACTOR);
    expect(h.runs.getRun(started.run.id)?.status).toBe("cancelled");
    expect(h.runs.getRun(reservation.childRunId!)?.status).toBe("cancelled");
    h.db.close();
    h = harness(path);
    await mountedActions(h).lifecycle.recover();
    expect(h.invocations.list(started.run.id)).toHaveLength(1);
    expect(h.runs.getRun(started.run.id)?.status).toBe("cancelled");
    expect(h.runs.getRun(reservation.childRunId!)?.status).toBe("cancelled");
  } finally {
    h.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("public v4 wait match is repaired once after reopen and cannot be started through the unmounted scheduler", async () => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-v4-public-wait-"));
  const path = join(directory, "workflow.sqlite");
  let h = harness(path);
  try {
    const document = v4(waitDocument("fail"));
    h.definitions.createWorkflowDraft({ workflowId: "root", executable: document, actor: ACTOR });
    createWorkflowStore({
      db: h.db,
      controlRuntimeSupported: true,
      branchJoinRuntimeSupported: true,
      readControlCatalog: CONTROL_CATALOG.read,
    }).activateWorkflowDraft({
      workflowId: "root",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      actor: ACTOR,
      preflightIssues: [],
    });
    const request = { workflowId: "root", inputs: { fact: "fact-1" }, execution: EXECUTION };
    await expect(h.scheduler.start(request, ACTOR)).rejects.toThrow("schema version 4");
    expect(h.runs.listRuns()).toHaveLength(0);
    const started = await mountedActions(h).actions.startRun(request, ACTOR);
    const wait = h.bridge.store.listWaits(started.run.id)[0]!;
    insertReceipt(h.db, RECEIPT);
    h.db.exec("BEGIN IMMEDIATE");
    h.bridge.store.matchReceiptAgainstOpenWaits(RECEIPT);
    h.db.exec("COMMIT");
    h.db.close();
    h = harness(path);
    h.at(T2);
    await mountedActions(h).lifecycle.recover();
    expect(h.runs.getRun(started.run.id)?.status).toBe("succeeded");
    expect(h.runs.getRun(started.run.id)?.outputs).toEqual({ head: "abc123" });
    expect(h.bridge.store.listWaits(started.run.id)[0]?.id).toBe(wait.id);
    const completed = canonicalWorkflowJson(h.runs.getRun(started.run.id));
    await mountedActions(h).lifecycle.recover();
    expect(canonicalWorkflowJson(h.runs.getRun(started.run.id))).toBe(completed);
  } finally {
    h.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["succeeded", "failed", "cancelled"] as const)(
  "recovery omits a synchronized %s repeat root on every subsequent scan",
  async (status) => {
    const h = await startRepeat();
    try {
      if (status === "cancelled") {
        await h.bridge.cancelTree({ runId: "root-run", reason: "terminal test", actor: ACTOR });
      } else {
        await resolveActiveChild(h, status === "succeeded" ? "continue" : "fail", "done");
      }
      expect(h.runs.getRun("root-run")?.status).toBe(status);
      expect(h.bridge.store.listRepeats("root-run")[0]?.resumeState).toBe("eligible");
      const full = h.runs.listRuns();
      const expected = full.map((run) => ({
        id: run.id,
        status: run.status,
        invocationRoot: run.triggerProvenance?.kind === "workflow_invocation_root",
        steps: run.steps.map((step) => ({ stepId: step.stepId, status: step.status })),
      }));
      expect(h.runs.listControlRecoveryRuns()).toEqual(expected);
      expect(h.runs.listRunIdsByStatus([status])).toEqual(
        full.filter((run) => run.status === status).map((run) => run.id),
      );
      expect(h.runs.listRunIdsByStatus([])).toEqual([]);
      h.runs.listRuns = () => {
        throw new Error("Recovery must not load historical execution payloads.");
      };
      let reconciliations = 0;
      const lifecycle = createWorkflowControlRuntimeLifecycle({
        runs: h.runs,
        bridge: {
          ...h.bridge,
          reconcileRoot: async (id) => {
            reconciliations += 1;
            return h.bridge.reconcileRoot(id);
          },
        },
        onBackgroundError: (error) => {
          throw error;
        },
      });
      await lifecycle.recover();
      await lifecycle.recover();
      expect(reconciliations).toBe(0);
    } finally {
      h.db.close();
    }
  },
);

test.each(["matched", "timed_out"] as const)(
  "recovery repairs an outstanding %s wait once and then stops reconciling its root",
  async (status) => {
    const h = harness();
    try {
      seedVersion(h.db, "root", waitDocument("fail"));
      const { actions } = mountedActions(h);
      const started = await actions.startRun(
        { workflowId: "root", inputs: { fact: "fact-1" }, execution: EXECUTION },
        ACTOR,
      );
      if (status === "matched") {
        insertReceipt(h.db, RECEIPT);
        h.db.exec("BEGIN IMMEDIATE");
        h.bridge.store.matchReceiptAgainstOpenWaits(RECEIPT);
        h.db.exec("COMMIT");
        expect(h.bridge.store.listWaits(started.run.id)[0]?.status).toBe("matched");
      }
      expect(h.runs.getRun(started.run.id)?.steps[0]?.status).toBe("waiting_external");
      h.at(T2);
      let reconciliations = 0;
      const lifecycle = createWorkflowControlRuntimeLifecycle({
        runs: h.runs,
        bridge: {
          ...h.bridge,
          reconcileRoot: async (id) => {
            reconciliations += 1;
            return h.bridge.reconcileRoot(id);
          },
        },
        onBackgroundError: (error) => {
          throw error;
        },
      });
      await lifecycle.recover();
      expect(reconciliations).toBe(1);
      expect(h.runs.getRun(started.run.id)?.status).toBe(
        status === "matched" ? "succeeded" : "failed",
      );
      await lifecycle.recover();
      await lifecycle.recover();
      expect(reconciliations).toBe(1);
    } finally {
      h.db.close();
    }
  },
);

test("mounted queue serializes reconciliation with cancellation and survives a failed operation", async () => {
  const h = await startRepeat();
  try {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const events: string[] = [];
    const lifecycle = createWorkflowControlRuntimeLifecycle({
      runs: h.runs,
      onBackgroundError: (error) => {
        throw error;
      },
      bridge: {
        ...h.bridge,
        reconcileRoot: async () => {
          events.push("reconcile");
          entered();
          await held;
          throw new Error("injected reconciliation failure");
        },
        cancelTree: async (cancel) => {
          events.push("cancel");
          return h.bridge.cancelTree(cancel);
        },
      },
    });
    const reconciliation = lifecycle
      .reconcileRoot("root-run")
      .catch((error: Error) => error.message);
    await started;
    const cancellation = lifecycle.cancelTree({
      runId: "root-run",
      reason: "queued cancel",
      actor: ACTOR,
    });
    expect(events).toEqual(["reconcile"]);
    expect(h.runs.getRun("root-run")?.status).toBe("waiting_child");
    release();
    expect(await reconciliation).toBe("injected reconciliation failure");
    expect((await cancellation).status).toBe("cancelled");
    expect(events).toEqual(["reconcile", "cancel"]);
  } finally {
    h.db.close();
  }
});

test("mounted admission also runs an upgraded v3 workflow before a control step is added", async () => {
  const h = harness();
  try {
    seedVersion(h.db, "root", { ...childDocument(), documentSchemaVersion: 3 });
    const { actions } = mountedActions(h);
    const started = await actions.startRun(
      { workflowId: "root", inputs: {}, execution: EXECUTION },
      ACTOR,
    );
    expect(started.run.status).toBe("waiting_human");
    const finished = await actions.respondDecision(
      started.run.id,
      started.run.decisions[0]!.id,
      {
        outcomeId: "continue",
        response: { status: "done" },
      },
      ACTOR,
    );
    expect(finished.run.status).toBe("succeeded");
  } finally {
    h.db.close();
  }
});

test("mounted v3 activation and public actions start, advance, and cancel a repeat", async () => {
  const h = harness();
  try {
    const child = seedVersion(h.db, "child", childDocument());
    h.definitions.createWorkflowDraft({
      workflowId: "root",
      executable: repeatDocument(child),
      actor: ACTOR,
    });
    const activation = {
      workflowId: "root",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      actor: ACTOR,
      preflightIssues: [],
    };
    expect(() => h.definitions.activateWorkflowDraft(activation)).toThrow("not enabled");
    createWorkflowStore({ db: h.db, controlRuntimeSupported: true }).activateWorkflowDraft(
      activation,
    );
    const { actions, lifecycle, backgroundErrors } = mountedActions(h);
    const started = await actions.startRun(
      { workflowId: "root", inputs: {}, execution: EXECUTION },
      ACTOR,
    );
    const rootId = started.run.id;
    expect(started.run.control?.repeats).toHaveLength(1);
    expect(started.run.control?.invocations).toHaveLength(1);
    const childRun = h.runs.getRun(started.run.control!.invocations[0]!.childRunId)!;
    h.at(T1);
    await actions.respondDecision(
      childRun.id,
      childRun.decisions[0]!.id,
      {
        outcomeId: "continue",
        response: { status: "again" },
      },
      ACTOR,
    );
    expect(actions.getRun(rootId).run.control?.invocations).toHaveLength(2);
    await actions.cancelRun(rootId, "cancel from public actions", ACTOR);
    await lifecycle.recover();
    expect(actions.getRun(rootId).run.status).toBe("cancelled");
    expect(h.bridge.store.listRepeats(rootId)[0]?.status).toBe("cancelled");
    expect(backgroundErrors).toEqual([]);
  } finally {
    h.db.close();
  }
});

test("mounted activation refuses an external trigger until trigger-root authority is supported", () => {
  const h = harness();
  try {
    const child = seedVersion(h.db, "child", childDocument());
    const document = repeatDocument(child);
    document.triggers = [
      {
        id: "external",
        kind: "external_event",
        eventContract: { capabilityId: "test.event", version: 1 },
        integrationId: "test-integration",
        predicates: [],
        inputBindings: [],
        runtimePolicy: {
          profile: { id: "unused", version: 1 },
          context: { kind: "fixed", contextId: "context-1" },
        },
        correlation: { kind: "event" },
        lateDelivery: { maxAgeMs: 60_000 },
      },
    ];
    h.definitions.createWorkflowDraft({ workflowId: "root", executable: document, actor: ACTOR });
    const enabled = createWorkflowStore({ db: h.db, controlRuntimeSupported: true });
    expect(() =>
      enabled.activateWorkflowDraft({
        workflowId: "root",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        actor: ACTOR,
        preflightIssues: [],
      }),
    ).toThrow("require a manual trigger");
    expect(enabled.getWorkflow("root")?.activeVersion).toBeUndefined();
  } finally {
    h.db.close();
  }
});

test("mounted receipt callback folds a durable wait match and duplicate callbacks are inert", async () => {
  const h = harness();
  try {
    seedVersion(h.db, "root", waitDocument("fail"));
    const { actions, lifecycle, backgroundErrors } = mountedActions(h);
    const started = await actions.startRun(
      {
        workflowId: "root",
        inputs: { fact: "fact-1" },
        execution: EXECUTION,
      },
      ACTOR,
    );
    expect(started.run.control?.waits[0]?.status).toBe("open");
    insertReceipt(h.db, RECEIPT);
    h.db.exec("BEGIN IMMEDIATE");
    const matched = h.bridge.store.matchReceiptAgainstOpenWaits(RECEIPT);
    h.db.exec("COMMIT");
    const ids = matched.map((wait) => wait.id);
    lifecycle.onMatchedWaits(ids);
    lifecycle.onMatchedWaits(ids);
    await lifecycle.recover();
    expect(actions.getRun(started.run.id).run).toMatchObject({
      status: "succeeded",
      outputs: { head: "abc123" },
    });
    expect(h.runs.getRun(started.run.id)?.attempts).toHaveLength(0);
    expect(backgroundErrors).toEqual([]);
  } finally {
    h.db.close();
  }
});

test("mounted startup replays a committed match after database reopen and expires an idle wait", async () => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-control-mounted-restart-"));
  const databasePath = join(directory, "workflow.sqlite");
  let h: ReturnType<typeof harness> | undefined;
  try {
    h = harness(databasePath);
    seedVersion(h.db, "root", waitDocument("fail"));
    const mounted = mountedActions(h);
    const started = await mounted.actions.startRun(
      { workflowId: "root", inputs: { fact: "fact-1" }, execution: EXECUTION },
      ACTOR,
    );
    seedVersion(h.db, "idle-root", waitDocument("fail"));
    const idle = await mounted.actions.startRun(
      { workflowId: "idle-root", inputs: { fact: "unmatched" }, execution: EXECUTION },
      ACTOR,
    );
    insertReceipt(h.db, RECEIPT);
    h.db.exec("BEGIN IMMEDIATE");
    h.bridge.store.matchReceiptAgainstOpenWaits(RECEIPT);
    h.db.exec("COMMIT");
    expect(h.runs.getRun(started.run.id)?.status).toBe("waiting_external");
    h.db.close();
    h = harness(databasePath);
    h.at(T2);
    const reopened = mountedActions(h);
    await reopened.lifecycle.recover();
    expect(reopened.actions.getRun(started.run.id).run.status).toBe("succeeded");
    expect(reopened.actions.getRun(idle.run.id).run.status).toBe("failed");
    expect(reopened.backgroundErrors).toEqual([]);
  } finally {
    h?.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

async function startRepeat(options?: Parameters<typeof repeatDocument>[1]) {
  const h = harness();
  const child = seedVersion(h.db, "child", childDocument());
  seedVersion(h.db, "root", repeatDocument(child, options));
  await h.launcher.start({
    request: { workflowId: "root", version: 1, inputs: {}, execution: EXECUTION },
    actor: ACTOR,
    runId: "root-run",
  });
  await h.bridge.reconcileRoot("root-run");
  return h;
}

async function resolveActiveChild(
  h: Awaited<ReturnType<typeof startRepeat>>,
  outcomeId: "continue" | "fail",
  status: string,
) {
  const reservation = h.invocations.list("root-run").at(-1)!;
  const child = h.runs.getRun(reservation.childRunId!)!;
  h.runs.respondDecision({
    runId: child.id,
    decisionId: child.decisions[0]!.id,
    outcomeId,
    response: { status },
    actor: ACTOR,
    resolvedAt: T1,
  });
  await h.bridge.reconcileRoot("root-run");
}

function insertReceipt(db: Database, receipt: WorkflowTriggerReceipt) {
  db.prepare(
    `INSERT INTO workflow_trigger_receipts
     (id, event_capability_id, event_contract_version, integration_id, fact_id,
      fact_digest, fields_json, actor_json, observed_at, accepted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    receipt.id,
    receipt.contract.capabilityId,
    receipt.contract.version,
    receipt.integrationId,
    receipt.factId,
    receipt.factDigest,
    canonicalWorkflowJson(receipt.fields),
    canonicalWorkflowJson(receipt.actor),
    receipt.observedAt,
    receipt.acceptedAt,
  );
  db.prepare(
    `INSERT INTO workflow_trigger_receipt_ingress_authority
     (receipt_id, definition_id, definition_version, binding_digest, recorded_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    receipt.id,
    receipt.ingressAuthority!.definitionId,
    receipt.ingressAuthority!.definitionVersion,
    receipt.ingressAuthority!.bindingDigest,
    receipt.acceptedAt,
  );
}

const RECEIPT: WorkflowTriggerReceipt = {
  id: "receipt-1",
  contract: { capabilityId: "test.event", version: 1 },
  integrationId: "test-integration",
  ingressAuthority: {
    definitionId: "test",
    definitionVersion: 1,
    bindingDigest: "sha256:test-binding",
  },
  factId: "fact-1",
  factDigest: "sha256:fact-1",
  fields: { action: "done", head: "abc123" },
  actor: { kind: "system", id: "test-event-adapter" },
  observedAt: T1,
  acceptedAt: T1,
};

test("repeat success and failure atomically transition the parked generic step", async () => {
  const success = await startRepeat();
  await resolveActiveChild(success, "continue", "done");
  expect(success.runs.getRun("root-run")).toMatchObject({
    status: "succeeded",
    outputs: { status: "done" },
    steps: [{ status: "succeeded", outputs: { status: "done" } }],
  });
  expect(success.bridge.controller.project("root-run").repeats[0]?.status).toBe("succeeded");
  const projectionController = createWorkflowInvocationExecutionController({
    definitions: success.definitions,
    runs: success.runs,
    invocations: success.invocations,
    launcher: success.launcher,
    orchestrator: success.orchestrator,
    controls: success.bridge,
  });
  expect(
    projectionController.handlesStart({
      workflowId: "root",
      version: 1,
      inputs: {},
      execution: EXECUTION,
    }),
  ).toBe(true);
  expect(
    projectionController.projectRun(success.runs.getRun("root-run")!).control?.repeats,
  ).toEqual([
    expect.objectContaining({ runId: "root-run", stepId: "repeat", status: "succeeded" }),
  ]);
  success.db.close();

  const failed = await startRepeat();
  await resolveActiveChild(failed, "fail", "ignored");
  expect(failed.runs.getRun("root-run")).toMatchObject({
    status: "failed",
    steps: [{ status: "failed", error: "child_failed" }],
  });
  expect(failed.bridge.controller.project("root-run").repeats[0]?.status).toBe("failed");
  failed.db.close();
});

test("repeat attention is terminal generically while continue remains parked without attempts", async () => {
  const attention = await startRepeat({ maxIterations: 1, onExhausted: "needs_attention" });
  await resolveActiveChild(attention, "continue", "again");
  expect(attention.runs.getRun("root-run")).toMatchObject({
    status: "needs_attention",
    steps: [{ status: "needs_attention", attempt: 0, error: "repeat_exhausted" }],
    attempts: [],
  });
  attention.db.close();

  const continuing = await startRepeat({ maxIterations: 2 });
  await resolveActiveChild(continuing, "continue", "again");
  expect(continuing.runs.getRun("root-run")).toMatchObject({
    status: "waiting_child",
    steps: [{ status: "waiting_child", attempt: 0 }],
    attempts: [],
  });
  expect(continuing.invocations.list("root-run")).toHaveLength(2);
  expect(continuing.bridge.controller.project("root-run").repeats[0]).toMatchObject({
    status: "running",
    startedIterations: 2,
    completedIterations: 1,
  });
  continuing.db.close();
});

test.each(["fail", "needs_attention"] as const)(
  "external wait timeout %s atomically transitions the parked generic step",
  async (onTimeout) => {
    const h = harness();
    seedVersion(h.db, "root", waitDocument(onTimeout));
    await h.launcher.start({
      request: {
        workflowId: "root",
        version: 1,
        inputs: { fact: "fact-1" },
        execution: EXECUTION,
      },
      actor: ACTOR,
      runId: "root-run",
    });
    await h.bridge.reconcileRoot("root-run");
    h.at(T2);
    await h.bridge.reconcileRoot("root-run");
    expect(h.runs.getRun("root-run")?.steps[0]).toMatchObject({
      status: onTimeout === "fail" ? "failed" : "needs_attention",
      error: "control_timeout",
      attempt: 0,
    });
    expect(h.bridge.controller.project("root-run").waits[0]?.status).toBe(
      onTimeout === "fail" ? "timed_out" : "needs_attention",
    );
    h.db.close();
  },
);

test("external wait success and injected sink failure preserve atomicity", async () => {
  const h = harness();
  seedVersion(h.db, "root", waitDocument("fail"));
  await h.launcher.start({
    request: {
      workflowId: "root",
      version: 1,
      inputs: { fact: "fact-1" },
      execution: EXECUTION,
    },
    actor: ACTOR,
    runId: "root-run",
  });
  await h.bridge.reconcileRoot("root-run");
  insertReceipt(h.db, RECEIPT);
  h.at(T1);
  const original = h.runs.applyControlStepTransitionInTransaction;
  h.runs.applyControlStepTransitionInTransaction = (transition) => {
    original(transition);
    throw new Error("injected production sink failure");
  };
  expect(() => h.bridge.controller.matchDurableReceipt(RECEIPT)).toThrow(
    "injected production sink failure",
  );
  expect(h.bridge.controller.project("root-run").waits[0]?.status).toBe("open");
  expect(h.runs.getRun("root-run")?.steps[0]?.status).toBe("waiting_external");
  expect(
    h.db.prepare("SELECT COUNT(*) AS count FROM workflow_step_completion_orders").get(),
  ).toEqual({ count: 0 });

  h.runs.applyControlStepTransitionInTransaction = original;
  expect(h.bridge.controller.matchDurableReceipt(RECEIPT)[0]).toMatchObject({
    disposition: "succeed",
    applied: true,
  });
  expect(h.runs.getRun("root-run")).toMatchObject({
    status: "succeeded",
    outputs: { head: "abc123" },
    steps: [{ status: "succeeded", outputs: { head: "abc123" }, attempt: 0 }],
    attempts: [],
  });
  expect(h.db.prepare("SELECT run_id, step_id FROM workflow_step_completion_orders").all()).toEqual(
    [{ run_id: "root-run", step_id: "wait" }],
  );
  h.db.close();
});

test("0060 success trigger preserves exact no-row fencing and rolls the controller back", async () => {
  const h = harness();
  seedVersion(h.db, "root", waitDocument("fail"));
  await h.launcher.start({
    request: {
      workflowId: "root",
      version: 1,
      inputs: { fact: "fact-1" },
      execution: EXECUTION,
    },
    actor: ACTOR,
    runId: "root-run",
  });
  await h.bridge.reconcileRoot("root-run");
  insertReceipt(h.db, RECEIPT);
  h.db.exec(`
    CREATE TRIGGER suppress_control_success
    BEFORE UPDATE OF status ON workflow_execution_steps
    WHEN OLD.run_id = 'root-run' AND OLD.step_id = 'wait' AND NEW.status = 'succeeded'
    BEGIN
      SELECT RAISE(IGNORE);
    END;
  `);

  expect(() => h.bridge.controller.matchDurableReceipt(RECEIPT)).toThrow(
    /lost its successful transition race/u,
  );
  expect(h.bridge.store.listWaits("root-run")[0]?.status).toBe("open");
  expect(h.runs.getRun("root-run")?.steps[0]?.status).toBe("waiting_external");
  expect(
    h.db.prepare("SELECT COUNT(*) AS count FROM workflow_step_completion_orders").get(),
  ).toEqual({ count: 0 });
  h.db.close();
});

test("repeat cancellation durably fences its child and remains acknowledged on controller restart", async () => {
  const h = await startRepeat();
  const repeat = h.bridge.store.listRepeats("root-run")[0]!;
  const invocationId = repeat.activeInvocationId!;
  const childRunId = h.invocations.get(invocationId)!.childRunId!;

  expect(
    await h.bridge.controller.cancelRepeat({ id: repeat.id, reason: "operator cancelled" }),
  ).toMatchObject({ disposition: "fail", applied: true, childCancellationId: invocationId });
  expect(h.invocations.get(invocationId)?.status).toBe("cancelled");
  expect(h.runs.getRun(childRunId)?.status).toBe("cancelled");
  expect(h.bridge.invocationAuthority.isCancellationDurable(invocationId)).toBe(true);
  expect(h.runs.getRun("root-run")?.steps[0]).toMatchObject({
    status: "failed",
    error: "operator cancelled",
  });

  const restarted = createWorkflowControlProductionBridge({
    db: h.db,
    runs: h.runs,
    invocations: h.invocations,
    orchestrator: createWorkflowInvocationOrchestrator({
      invocations: h.invocations,
      runs: h.runs,
      scheduler: h.scheduler,
      now: () => T2,
      ownerId: "control-production-restarted",
    }),
    now: () => T2,
  });
  expect(await restarted.controller.recoverStartup()).toEqual([]);
  expect(restarted.invocationAuthority.isCancellationDurable(invocationId)).toBe(true);
  h.db.close();
});

test("execution cancellation atomically closes an open wait and stays inert after database reopen", async () => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-control-wait-cancel-"));
  const databasePath = join(directory, "workflow.sqlite");
  let h: ReturnType<typeof harness> | undefined;
  try {
    h = harness(databasePath);
    seedVersion(h.db, "root", waitDocument("fail"));
    await h.launcher.start({
      request: {
        workflowId: "root",
        version: 1,
        inputs: { fact: "fact-1" },
        execution: EXECUTION,
      },
      actor: ACTOR,
      runId: "root-run",
    });
    await h.bridge.reconcileRoot("root-run");

    const controller = executionController(h);
    expect(
      await controller.cancelIfInvocation("root-run", "operator cancelled", ACTOR),
    ).toMatchObject({ id: "root-run", status: "cancelled" });
    expect(h.bridge.store.listWaits("root-run")[0]).toMatchObject({
      status: "cancelled",
      terminalReason: "operator cancelled",
    });
    expect(h.bridge.store.listRecoverableWaits()).toEqual([]);
    expect(
      await controller.cancelIfInvocation("root-run", "operator cancelled", ACTOR),
    ).toMatchObject({ id: "root-run", status: "cancelled" });
    h.db.close();
    h = undefined;

    const reopened = harness(databasePath);
    h = reopened;
    reopened.at(T2);
    expect(await reopened.bridge.controller.recoverStartup()).toEqual([]);
    expect(reopened.bridge.store.listWaits("root-run")[0]?.status).toBe("cancelled");
    expect(reopened.runs.getRun("root-run")).toMatchObject({ status: "cancelled" });
  } finally {
    h?.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("execution cancellation rolls back control and generic rows together on a durable-write failure", async () => {
  const h = harness();
  seedVersion(h.db, "root", waitDocument("fail"));
  await h.launcher.start({
    request: {
      workflowId: "root",
      version: 1,
      inputs: { fact: "fact-1" },
      execution: EXECUTION,
    },
    actor: ACTOR,
    runId: "root-run",
  });
  await h.bridge.reconcileRoot("root-run");
  const original = h.runs.cancelRunInTransaction;
  h.runs.cancelRunInTransaction = (runId, reason, actor, at) => {
    original(runId, reason, actor, at);
    throw new Error("injected atomic cancellation failure");
  };

  await expect(
    executionController(h).cancelIfInvocation("root-run", "operator cancelled", ACTOR),
  ).rejects.toThrow("injected atomic cancellation failure");
  expect(h.bridge.store.listWaits("root-run")[0]?.status).toBe("open");
  expect(h.runs.getRun("root-run")).toMatchObject({
    status: "waiting_external",
    steps: [{ status: "waiting_external" }],
  });

  h.runs.cancelRunInTransaction = original;
  expect(
    await executionController(h).cancelIfInvocation("root-run", "operator cancelled", ACTOR),
  ).toMatchObject({ status: "cancelled" });
  expect(h.bridge.store.listRecoverableWaits()).toEqual([]);
  h.db.close();
});

test("repeat execution cancellation survives post-commit cleanup failure and retries after reopen", async () => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-control-repeat-cancel-"));
  const databasePath = join(directory, "workflow.sqlite");
  let h: ReturnType<typeof harness> | undefined;
  try {
    h = harness(databasePath);
    const child = seedVersion(h.db, "child", childDocument());
    seedVersion(h.db, "root", repeatDocument(child));
    await h.launcher.start({
      request: { workflowId: "root", version: 1, inputs: {}, execution: EXECUTION },
      actor: ACTOR,
      runId: "root-run",
    });
    await h.bridge.reconcileRoot("root-run");
    const repeat = h.bridge.store.listRepeats("root-run")[0]!;
    const invocationId = repeat.activeInvocationId!;
    const childRunId = h.invocations.get(invocationId)!.childRunId!;
    let rejectCleanup = true;
    const flakyBridge = createWorkflowControlProductionBridge({
      db: h.db,
      runs: h.runs,
      invocations: h.invocations,
      orchestrator: {
        startOrReconcileReservation: h.orchestrator.startOrReconcileReservation,
        reconcile: h.orchestrator.reconcile,
        cancelTree: async (cancel) => {
          if (rejectCleanup) {
            rejectCleanup = false;
            throw new Error("injected scheduler cancellation failure");
          }
          return h!.orchestrator.cancelTree(cancel);
        },
      },
      now: () => T1,
    });

    await expect(
      executionController(h, flakyBridge).cancelIfInvocation(
        "root-run",
        "operator cancelled",
        ACTOR,
      ),
    ).rejects.toThrow("injected scheduler cancellation failure");
    expect(flakyBridge.store.listRepeats("root-run")[0]?.status).toBe("cancelled");
    expect(h.invocations.get(invocationId)?.status).toBe("cancelled");
    expect(h.runs.getRun(childRunId)?.status).toBe("cancelled");
    expect(flakyBridge.invocationAuthority.isCancellationDurable(invocationId)).toBe(true);
    h.db.close();
    h = undefined;

    const reopened = harness(databasePath);
    h = reopened;
    reopened.at(T2);
    expect(
      await executionController(reopened).cancelIfInvocation(
        "root-run",
        "operator cancelled",
        ACTOR,
      ),
    ).toMatchObject({ status: "cancelled" });
    expect(await reopened.bridge.controller.recoverStartup()).toEqual([]);
    expect(reopened.bridge.store.listRepeats("root-run")[0]?.status).toBe("cancelled");
    expect(reopened.bridge.invocationAuthority.isCancellationDurable(invocationId)).toBe(true);
  } finally {
    h?.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  { outcomeId: "continue", result: "done", terminalStatus: "succeeded" },
  { outcomeId: "fail", result: "ignored", terminalStatus: "failed" },
] as const)(
  "a $terminalStatus repeat child result wins the cancellation race without corrupting its reservation",
  async ({ outcomeId, result, terminalStatus }) => {
    const directory = mkdtempSync(join(tmpdir(), `workflow-control-${terminalStatus}-race-`));
    const databasePath = join(directory, "workflow.sqlite");
    let h: ReturnType<typeof harness> | undefined;
    try {
      h = harness(databasePath);
      const childVersion = seedVersion(h.db, "child", childDocument());
      seedVersion(h.db, "root", repeatDocument(childVersion));
      await h.launcher.start({
        request: { workflowId: "root", version: 1, inputs: {}, execution: EXECUTION },
        actor: ACTOR,
        runId: "root-run",
      });
      await h.bridge.reconcileRoot("root-run");
      const repeat = h.bridge.store.listRepeats("root-run")[0]!;
      const invocationId = repeat.activeInvocationId!;
      const reservation = h.invocations.get(invocationId)!;
      const childRunId = reservation.childRunId!;
      const child = h.runs.getRun(childRunId)!;
      h.runs.respondDecision({
        runId: childRunId,
        decisionId: child.decisions[0]!.id,
        outcomeId,
        response: { status: result },
        actor: ACTOR,
        resolvedAt: T1,
      });
      expect(h.runs.getRun(childRunId)?.status).toBe(terminalStatus);
      expect(h.invocations.get(invocationId)?.status).toBe("child_attached");
      h.at(T2);

      expect(
        await executionController(h).cancelIfInvocation("root-run", "operator cancelled", ACTOR),
      ).toMatchObject({ status: "cancelled" });
      expect(h.bridge.store.listRepeats("root-run")[0]?.status).toBe("cancelled");
      expect(h.invocations.get(invocationId)?.status).toBe(terminalStatus);
      expect(h.runs.getRun(childRunId)?.status).toBe(terminalStatus);
      expect(
        executionController(h)
          .projectRun(h.runs.getRun("root-run")!)
          .control?.invocations.find((item) => item.id === invocationId),
      ).toMatchObject({ status: terminalStatus, childRunId });
      h.db.close();
      h = undefined;

      const reopened = harness(databasePath);
      h = reopened;
      reopened.at(T2);
      expect(
        await executionController(reopened).cancelIfInvocation(
          "root-run",
          "operator cancelled",
          ACTOR,
        ),
      ).toMatchObject({ status: "cancelled" });
      expect(reopened.invocations.get(invocationId)?.status).toBe(terminalStatus);
      expect(reopened.runs.getRun(childRunId)?.status).toBe(terminalStatus);
      expect(
        executionController(reopened)
          .projectRun(reopened.runs.getRun("root-run")!)
          .control?.invocations.find((item) => item.id === invocationId),
      ).toMatchObject({ status: terminalStatus, childRunId });
      expect(await reopened.bridge.controller.recoverStartup()).toEqual([]);
    } finally {
      h?.db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test("a precommitted wait match remains a retryable obligation across failure, deadline, and restart", async () => {
  const h = harness();
  seedVersion(h.db, "root", waitDocument("fail"));
  await h.launcher.start({
    request: {
      workflowId: "root",
      version: 1,
      inputs: { fact: "fact-1" },
      execution: EXECUTION,
    },
    actor: ACTOR,
    runId: "root-run",
  });
  await h.bridge.reconcileRoot("root-run");
  insertReceipt(h.db, RECEIPT);
  h.db.exec("BEGIN IMMEDIATE");
  expect(h.bridge.store.matchReceiptAgainstOpenWaits(RECEIPT)).toHaveLength(1);
  h.db.exec("COMMIT");
  expect(h.bridge.store.listWaits("root-run")[0]?.status).toBe("matched");
  expect(h.runs.getRun("root-run")?.steps[0]?.status).toBe("waiting_external");

  const original = h.runs.applyControlStepTransitionInTransaction;
  h.runs.applyControlStepTransitionInTransaction = (transition) => {
    original(transition);
    throw new Error("injected obligation transition failure");
  };
  expect(() => h.bridge.repairTerminalTransitions("root-run")).toThrow(
    "injected obligation transition failure",
  );
  expect(h.bridge.store.listWaits("root-run")[0]?.status).toBe("matched");
  expect(h.runs.getRun("root-run")?.steps[0]?.status).toBe("waiting_external");

  h.runs.applyControlStepTransitionInTransaction = original;
  h.at(T2);
  const restarted = createWorkflowControlProductionBridge({
    db: h.db,
    runs: h.runs,
    invocations: h.invocations,
    orchestrator: createWorkflowInvocationOrchestrator({
      invocations: h.invocations,
      runs: h.runs,
      scheduler: h.scheduler,
      now: () => T2,
      ownerId: "matched-wait-restart",
    }),
    now: () => T2,
  });
  await restarted.reconcileRoot("root-run");
  expect(restarted.store.listWaits("root-run")[0]).toMatchObject({
    status: "matched",
    matchedReceiptId: RECEIPT.id,
  });
  expect(h.runs.getRun("root-run")).toMatchObject({
    status: "succeeded",
    outputs: { head: "abc123" },
    steps: [{ status: "succeeded", outputs: { head: "abc123" } }],
  });
  h.db.close();
});
