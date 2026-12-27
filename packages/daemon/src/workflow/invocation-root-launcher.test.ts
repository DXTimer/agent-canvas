import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type StartWorkflowExecutionRequest,
  type WorkflowActor,
  type WorkflowExecutableDocument,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createWorkflowExecutionStore } from "./execution-store";
import { createWorkflowInvocationOrchestrator } from "./invocation-orchestrator";
import { createWorkflowInvocationRootLauncher } from "./invocation-root-launcher";
import { createWorkflowInvocationStore } from "./invocation-store";
import { createWorkflowScheduler } from "./scheduler";
import { createWorkflowStore } from "./store";

const T0 = "2026-09-09T04:00:00.000Z";
const ACTOR: WorkflowActor = { kind: "human", id: "launcher-test" };
const EXECUTION = {
  contextId: "context-1",
  providerInstanceId: "provider-1",
  runtimeMode: "approval-required" as const,
};

function leaf(title: string): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 2,
    title,
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

function invoke(
  title: string,
  target: { workflowId: string; version: number; digest: string },
): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 3,
    title,
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      {
        id: "invoke-child",
        title: "Invoke child",
        kind: "invoke",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
        target,
        execution: { kind: "inherit_root" },
        inputBindings: [],
        outputBindings: [],
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

function repeat(
  title: string,
  target: { workflowId: string; version: number; digest: string },
): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 3,
    title,
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [{ id: "draft", schema: { type: "string" }, required: true }],
    outputs: [{ id: "status", schema: { type: "string" }, required: true }],
    steps: [
      {
        id: "repeat-child",
        title: "Repeat child",
        kind: "repeat",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [{ id: "draft", schema: { type: "string" }, required: true }],
        outputPorts: [{ id: "status", schema: { type: "string" }, required: true }],
        target,
        execution: { kind: "inherit_root" },
        inputBindings: [
          {
            workflowInputId: "draft",
            initial: { kind: "step_input", inputId: "draft" },
            subsequent: { kind: "step_input", inputId: "draft" },
          },
        ],
        outputBindings: [{ workflowOutputId: "status", stepOutputId: "status" }],
        until: { kind: "child_output_equals", outputId: "status", value: "done" },
        maxIterations: 2,
        timeoutMs: 60_000,
        onExhausted: "fail",
        onTimeout: "needs_attention",
      },
    ],
    dataBindings: [
      {
        id: "draft-to-repeat",
        source: { kind: "workflow_input", inputId: "draft" },
        target: { kind: "step_input", stepId: "repeat-child", inputId: "draft" },
      },
      {
        id: "repeat-to-output",
        source: { kind: "step_output", stepId: "repeat-child", outputId: "status" },
        target: { kind: "workflow_output", outputId: "status" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

function externalWait(): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 3,
    title: "Wait root",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [{ id: "fact", schema: { type: "string" }, required: true }],
    outputs: [],
    steps: [
      {
        id: "wait",
        title: "Wait",
        kind: "external_wait",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [{ id: "fact", schema: { type: "string" }, required: true }],
        outputPorts: [],
        eventContract: { capabilityId: "test.event", version: 1 },
        integrationId: "test-integration",
        predicates: [],
        correlation: { kind: "fact", factIdInputId: "fact" },
        causality: { kind: "run_started" },
        applicability: { kind: "immutable_context" },
        outputBindings: [],
        timeoutMs: 60_000,
        onTimeout: "fail",
      },
    ],
    dataBindings: [
      {
        id: "fact-to-wait",
        source: { kind: "workflow_input", inputId: "fact" },
        target: { kind: "step_input", stepId: "wait", inputId: "fact" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

function externalEventOnly(): WorkflowExecutableDocument {
  return {
    ...externalWait(),
    title: "External root",
    triggers: [
      {
        id: "webhook",
        kind: "external_event",
        eventContract: { capabilityId: "test.event", version: 1 },
        integrationId: "test-integration",
        predicates: [],
        inputBindings: [{ fieldId: "fact", inputId: "fact" }],
        runtimePolicy: {
          profile: { id: "default", version: 1 },
          context: { kind: "fixed", contextId: EXECUTION.contextId },
        },
        correlation: { kind: "event" },
        lateDelivery: { maxAgeMs: 60_000 },
      },
    ],
  };
}

function externalEventV2(): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 2,
    title: "External schema-v2 root",
    triggers: [
      {
        id: "webhook",
        kind: "external_event",
        eventContract: { capabilityId: "test.event", version: 1 },
        integrationId: "test-integration",
        predicates: [],
        inputBindings: [{ fieldId: "fact", inputId: "fact" }],
        runtimePolicy: {
          profile: { id: "default", version: 1 },
          context: { kind: "fixed", contextId: EXECUTION.contextId },
        },
        correlation: { kind: "event" },
        lateDelivery: { maxAgeMs: 60_000 },
      },
    ],
    inputs: [{ id: "fact", schema: { type: "string" }, required: true }],
    outputs: [],
    steps: [],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

const CONTROL_CATALOG = {
  read: () => ({
    eventContracts: [
      {
        capabilityId: "test.event",
        version: 1,
        fields: [],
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
  version: number,
  executable: WorkflowExecutableDocument,
) {
  const snapshot = canonicalWorkflowJson(executable);
  const digest = workflowExecutableDigest(executable);
  db.prepare(
    `INSERT OR IGNORE INTO workflow_records
     (id, title, active_version, created_by_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(workflowId, executable.title, version, canonicalWorkflowJson(ACTOR), T0, T0);
  db.prepare(
    `INSERT INTO workflow_versions
     (workflow_id, version, schema_version, digest, source_draft_revision,
      executable_json, activated_by_json, activated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
  ).run(
    workflowId,
    version,
    executable.documentSchemaVersion,
    digest,
    snapshot,
    canonicalWorkflowJson(ACTOR),
    T0,
  );
  db.prepare("UPDATE workflow_records SET active_version = ? WHERE id = ?").run(
    version,
    workflowId,
  );
  return { workflowId, version, digest };
}

function harness(controlCatalog?: typeof CONTROL_CATALOG) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const definitions = createWorkflowStore({ db, now: () => T0 });
  let id = 0;
  const runs = createWorkflowExecutionStore({
    db,
    now: () => T0,
    newId: () => `run-${++id}`,
  });
  const scheduler = createWorkflowScheduler({
    definitions,
    runs,
    outbox: definitions,
    actions: [],
    installedActionCapabilities: [],
    resolveAgentExecution: async () => {
      throw new Error("launcher test workflows contain no agent steps");
    },
    dispatchAgent: async () => {
      throw new Error("launcher test workflows contain no agent steps");
    },
    now: () => T0,
    newId: () => `scheduler-${++id}`,
    ownerId: "launcher-test-scheduler",
  });
  const invocations = createWorkflowInvocationStore({
    db,
    newFence: () => `fence-${++id}`,
    now: () => T0,
  });
  const orchestrator = createWorkflowInvocationOrchestrator({
    invocations,
    runs,
    scheduler,
    now: () => T0,
    ownerId: "launcher-test-orchestrator",
  });
  const preparedVersions: string[] = [];
  const observingScheduler = {
    ...scheduler,
    prepareSnapshot: async (...args: Parameters<typeof scheduler.prepareSnapshot>) => {
      preparedVersions.push(`${args[1].workflowId}@${args[1].version}`);
      return scheduler.prepareSnapshot(...args);
    },
  };
  const launcher = createWorkflowInvocationRootLauncher({
    definitions,
    scheduler: observingScheduler,
    orchestrator,
    controlCatalog,
    newId: () => `root-${++id}`,
  });
  return { db, definitions, runs, invocations, launcher, preparedVersions };
}

function request(workflowId: string, version = 1): StartWorkflowExecutionRequest {
  return { workflowId, version, inputs: {}, execution: EXECUTION };
}

test("launches the exact referenced child version rather than the active replacement", async () => {
  const h = harness();
  const childV1 = seedVersion(h.db, "child", 1, leaf("Child v1"));
  seedVersion(h.db, "child", 2, leaf("Child v2"));
  seedVersion(h.db, "root", 1, invoke("Root", childV1));

  const root = await h.launcher.start({
    request: request("root"),
    actor: ACTOR,
    runId: "root-run",
  });
  expect(root.status).toBe("succeeded");
  const reservation = h.invocations.list("root-run")[0]!;
  const child = h.runs.getRun(reservation.childRunId!)!;
  expect(child.versionSnapshot).toMatchObject({
    workflowId: "child",
    version: 1,
    digest: childV1.digest,
    executable: { title: "Child v1" },
  });
  expect(h.preparedVersions).toEqual(["root@1", "child@1"]);
  expect(h.runs.listRuns()).toHaveLength(2);
  h.db.close();
});

test("prepares and executes the complete recursive invocation closure", async () => {
  const h = harness();
  const leafVersion = seedVersion(h.db, "leaf", 1, leaf("Leaf"));
  const middleVersion = seedVersion(h.db, "middle", 1, invoke("Middle", leafVersion));
  seedVersion(h.db, "root", 1, invoke("Root", middleVersion));

  expect(
    (await h.launcher.start({ request: request("root"), actor: ACTOR, runId: "root-run" })).status,
  ).toBe("succeeded");
  expect(h.preparedVersions).toEqual(["root@1", "middle@1", "leaf@1"]);
  expect(h.runs.listRuns()).toHaveLength(3);
  expect(h.invocations.list("root-run")).toHaveLength(2);
  expect(h.invocations.list("root-run").every((item) => item.status === "succeeded")).toBe(true);
  h.db.close();
});

test("rejects an exact target digest mismatch before creating root state", async () => {
  const h = harness();
  seedVersion(h.db, "child", 1, leaf("Child"));
  seedVersion(
    h.db,
    "root",
    1,
    invoke("Root", { workflowId: "child", version: 1, digest: "tampered-digest" }),
  );

  await expect(
    h.launcher.start({ request: request("root"), actor: ACTOR, runId: "root-run" }),
  ).rejects.toThrow(/does not match exact version/u);
  expect(h.runs.listRuns()).toEqual([]);
  expect(h.invocations.list()).toEqual([]);
  h.db.close();
});

test("retains and resolves repeat targets recursively", async () => {
  const h = harness();
  const child = seedVersion(h.db, "child", 1, {
    ...leaf("Child"),
    inputs: [{ id: "draft", schema: { type: "string" }, required: true }],
    outputs: [{ id: "status", schema: { type: "string" }, required: true }],
  });
  seedVersion(h.db, "root", 1, repeat("Root", child));

  const root = await h.launcher.start({
    request: { ...request("root"), inputs: { draft: "first" } },
    actor: ACTOR,
    runId: "root-run",
  });
  expect(root.status).toBe("waiting_child");
  expect(root.steps[0]).toMatchObject({ stepId: "repeat-child", status: "waiting_child" });
  expect(h.preparedVersions).toEqual(["root@1", "child@1"]);
  const packs = h.invocations.getRootPacks("root-run")!;
  expect(JSON.parse(packs.closureJson).versions).toHaveLength(1);
  expect(JSON.parse(packs.resolutionJson).versions).toHaveLength(2);
  h.db.close();
});

test("seals credential-free trusted event authority for external waits", async () => {
  const h = harness(CONTROL_CATALOG);
  seedVersion(h.db, "root", 1, externalWait());

  const root = await h.launcher.start({
    request: { ...request("root"), inputs: { fact: "fact-1" } },
    actor: ACTOR,
    runId: "root-run",
  });
  expect(root.status).toBe("waiting_external");
  const closure = JSON.parse(h.invocations.getRootPacks("root-run")!.closureJson);
  expect(closure.eventContracts).toEqual(CONTROL_CATALOG.read().eventContracts);
  expect(closure.integrations).toEqual(CONTROL_CATALOG.read().integrations);
  h.db.close();
});

test("launches an external-only root with external-event purpose and provenance", async () => {
  const h = harness(CONTROL_CATALOG);
  seedVersion(h.db, "root", 1, externalEventOnly());

  const provenance = {
    kind: "herald_generic_webhook",
    version: 3,
    dispatch_id: "dispatch-1",
    trigger_id: "webhook",
  };
  const root = await h.launcher.start({
    request: { ...request("root"), inputs: { fact: "fact-1" } },
    actor: ACTOR,
    runId: "root-run",
    runPurpose: "external_event",
    triggerProvenance: provenance,
  });

  expect(root.status).toBe("waiting_external");
  expect(root.triggerProvenance).toMatchObject({ event: provenance });
  expect(JSON.parse(h.invocations.getRootPacks("root-run")!.resolutionJson)).toMatchObject({
    runPurpose: "external_event",
  });
  h.db.close();
});

test("launches a schema-v2 external root with external-event purpose and provenance", async () => {
  const h = harness(CONTROL_CATALOG);
  seedVersion(h.db, "root", 1, externalEventV2());

  const provenance = {
    kind: "herald_generic_webhook",
    version: 3,
    dispatch_id: "dispatch-v2",
    trigger_id: "webhook",
  };
  const root = await h.launcher.start({
    request: { ...request("root"), inputs: { fact: "fact-v2" } },
    actor: ACTOR,
    runId: "root-v2-run",
    runPurpose: "external_event",
    triggerProvenance: provenance,
  });

  expect(root.status).toBe("succeeded");
  expect(root.triggerProvenance).toMatchObject({ event: provenance });
  expect(JSON.parse(h.invocations.getRootPacks("root-v2-run")!.resolutionJson)).toMatchObject({
    runPurpose: "external_event",
  });
  h.db.close();
});

test("rejects an external wait when trusted event authority is absent", async () => {
  const h = harness();
  seedVersion(h.db, "root", 1, externalWait());
  await expect(
    h.launcher.start({
      request: { ...request("root"), inputs: { fact: "fact-1" } },
      actor: ACTOR,
      runId: "root-run",
    }),
  ).rejects.toThrow(/event contract test\.event@1 is unavailable/u);
  expect(h.runs.listRuns()).toEqual([]);
  h.db.close();
});
