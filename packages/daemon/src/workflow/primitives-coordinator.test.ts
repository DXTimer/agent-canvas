import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type WorkflowExecutableDocumentV5,
  type WorkflowPortDefinition,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createContentStore } from "../external-data/content-store";
import { createWorkflowStore } from "./store";
import { createWorkflowExecutionStore } from "./execution-store";
import { createWorkflowScheduler } from "./scheduler";
import { createWorkflowInvocationStore } from "./invocation-store";
import {
  createWorkflowInvocationOrchestrator,
  inspectWorkflowInvocationStoredAuthority,
} from "./invocation-orchestrator";
import { createWorkflowInvocationRootLauncher } from "./invocation-root-launcher";
import { createWorkflowPrimitivesStore } from "./primitives-store";
import { createWorkflowPrimitivesCoordinator } from "./primitives-coordinator";
import { createWorkflowScriptRuntime } from "./script-runtime";
import { createWorkflowPrimitiveScriptAccess } from "./primitive-script-access";
import { createWorkflowPrimitiveDeploymentActions } from "./primitive-deployment-actions";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
const actor = { kind: "human" as const, id: "operator" };
const selection = {
  contextId: "unused",
  providerInstanceId: "unused",
  runtimeMode: "approval-required" as const,
};
const port = (id: string, type: string): WorkflowPortDefinition => ({
  id,
  required: true,
  schema: { type },
});
const empty = (): WorkflowExecutableDocumentV5 => ({
  documentSchemaVersion: 5,
  title: "Acceptance",
  triggers: [{ id: "manual", kind: "manual" }],
  inputs: [],
  outputs: [],
  steps: [],
  dataBindings: [],
  policies: { failureMode: "fail_fast", maxRunDurationMs: 60_000 },
  primitives: {
    state: [],
    events: [],
    schedules: [],
    admission: { kind: "start_or_signal", maxPendingEvents: 100 },
  },
});

test("real script handlers accumulate five events in one root, survive coordinator restart, freeze approval, and advance the backlog", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workflow-persistent-engine-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const db = new Database(join(directory, "test.sqlite"));
  cleanup.push(() => db.close());
  initializeDaemonDatabase(db);
  let clock = new Date().toISOString();
  const now = () => clock;
  const blobs = createContentStore({
    db,
    rootDir: join(directory, "content"),
    locationId: "local",
    now,
  });
  const store = createWorkflowPrimitivesStore({ db, now });
  const scripts = createWorkflowScriptRuntime({
    db,
    blobs,
    dataDir: directory,
    now,
    primitiveOperation: (execution, operation, request): Promise<unknown> =>
      access(execution, operation, request),
  });
  const access = createWorkflowPrimitiveScriptAccess({ db, store, scripts, blobs, now });
  scripts.publishEnvironment({
    id: "bun",
    version: 1,
    runtime: "bun",
    execution: { kind: "host", executable: process.execPath, version: Bun.version },
    dependencies: { kind: "none" },
    network: "deny",
    timeoutMs: 10000,
    maxOutputBytes: 65536,
  });
  const handlerSource = await scripts.publish(
    "handler",
    `
    import {workflowPrimitive} from './workflow.mjs';
    const input = await Bun.stdin.json();
    const context = await workflowPrimitive('context');
    const address = { workflowId: context.workflowId, scope: 'run', runId: context.runId, namespace: 'plan', key: context.key };
    const prior = await workflowPrimitive('state.read', {address});
    const changes = [...(prior?.value ?? []), ...input.events.filter(event => event.type === 'merged').map(event => event.payload.sha)];
    const artifact = input.workflowContext.artifacts.filter(a => a.name === 'plan').at(-1);
    await Bun.write(process.env.WORKFLOW_OUTPUT_PATH, JSON.stringify({workflowResult: {
      writes: [{address, expectedRevision: prior?.revision ?? 0, value: changes}],
      artifacts: [{name:'plan',expectedRevision:artifact?.revision??0,content:JSON.stringify(changes),mediaType:'application/json'}],
      approval: {question:'Release these changes?', inputs:{head:changes.at(-1)}, states:[{address,revision:(prior?.revision??0)+1}]}
    }}));
  `,
  );
  const releaseSource = await scripts.publish(
    "release",
    `
    import {workflowPrimitive} from './workflow.mjs';
    const input = await Bun.stdin.json();
    const context = await workflowPrimitive('context');
    const frozen = await workflowPrimitive('state.read', {address: context.snapshot.states[0].address});
    await workflowPrimitive('event.deliver', {workflowId:context.workflowId,key:context.key,eventId:'6',type:'merged',payload:{sha:'6'}});
    await Bun.write(process.env.WORKFLOW_OUTPUT_PATH,JSON.stringify({head:input.head,changes:frozen.value}));
  `,
  );
  const handler: WorkflowExecutableDocumentV5 = {
    ...empty(),
    inputs: [port("events", "array"), port("workflowContext", "object")],
    outputs: [port("workflowResult", "object")],
    steps: [
      {
        id: "handle",
        title: "Update plan",
        kind: "script",
        dependsOn: [],
        dependencyJoin: { kind: "all" },
        inputPorts: [port("events", "array"), port("workflowContext", "object")],
        outputPorts: [port("workflowResult", "object")],
        script: { kind: "asset", reference: handlerSource },
        environment: { id: "bun", version: 1 },
        authority: { mode: "read_only" },
      },
    ],
    dataBindings: [
      ...["events", "workflowContext"].map((id) => ({
        id,
        source: { kind: "workflow_input" as const, inputId: id },
        target: { kind: "step_input" as const, stepId: "handle", inputId: id },
      })),
      {
        id: "result",
        source: { kind: "step_output", stepId: "handle", outputId: "workflowResult" },
        target: { kind: "workflow_output", outputId: "workflowResult" },
        availability: { kind: "always" },
      },
    ],
  };
  const seed = (workflowId: string, executable: WorkflowExecutableDocumentV5) => {
    const digest = workflowExecutableDigest(executable);
    db.prepare(
      "INSERT INTO workflow_records(id,title,active_version,created_by_json,created_at,updated_at) VALUES(?,?,1,?,?,?)",
    ).run(workflowId, executable.title, canonicalWorkflowJson(actor), now(), now());
    db.prepare(
      "INSERT INTO workflow_versions(workflow_id,version,schema_version,digest,source_draft_revision,executable_json,activated_by_json,activated_at) VALUES(?,1,5,?,1,?,?,?)",
    ).run(
      workflowId,
      digest,
      canonicalWorkflowJson(executable),
      canonicalWorkflowJson(actor),
      now(),
    );
    return {
      workflowId,
      version: 1,
      digest,
      sourceDraftRevision: 1,
      executableSnapshot: canonicalWorkflowJson(executable),
      executable,
    };
  };
  const target = seed("handler", handler);
  const root: WorkflowExecutableDocumentV5 = {
    ...empty(),
    outputs: [port("head", "string"), port("changes", "array")],
    primitives: {
      ...empty().primitives,
      state: [
        { namespace: "plan", scope: "run", schema: { type: "array", items: { type: "string" } } },
      ],
      events: [
        {
          type: "merged",
          schema: {
            type: "object",
            properties: { sha: { type: "string" } },
            required: ["sha"],
            additionalProperties: false,
          },
        },
      ],
    },
    steps: [
      {
        id: "plan",
        title: "Plan release",
        kind: "event_loop",
        dependsOn: [],
        dependencyJoin: { kind: "all" },
        inputPorts: [],
        outputPorts: [port("head", "string")],
        handlers: ["merged", "workflow.state.changed"].map((eventType) => ({
          eventType,
          target: { workflowId: target.workflowId, version: target.version, digest: target.digest },
          eventsInputId: "events",
        })),
        batchSize: 100,
        completion: { kind: "approval" },
        handlerBudget: { timeoutMs: 30000, maxChildRuns: 10 },
      },
      {
        id: "release",
        title: "Execute frozen release",
        kind: "script",
        dependsOn: [{ stepId: "plan", availability: { kind: "always" } }],
        dependencyJoin: { kind: "all" },
        inputPorts: [port("head", "string")],
        outputPorts: [port("head", "string"), port("changes", "array")],
        script: { kind: "asset", reference: releaseSource },
        environment: { id: "bun", version: 1 },
        authority: { mode: "read_only" },
      },
    ],
    dataBindings: [
      {
        id: "head",
        source: { kind: "step_output", stepId: "plan", outputId: "head" },
        target: { kind: "step_input", stepId: "release", inputId: "head" },
        availability: { kind: "always" },
      },
      ...["head", "changes"].map((id) => ({
        id: `out-${id}`,
        source: { kind: "step_output" as const, stepId: "release", outputId: id },
        target: { kind: "workflow_output" as const, outputId: id },
        availability: { kind: "always" as const },
      })),
    ],
  };
  const rootVersion = seed("release", root);
  const definitions = createWorkflowStore({ db, now });
  const runs = createWorkflowExecutionStore({ db, now, newId: randomUUID });
  const scheduler = createWorkflowScheduler({
    definitions,
    runs,
    outbox: definitions,
    actions: [],
    scriptRuntime: () => scripts,
    resolveAgentExecution: async () => {
      throw new Error("No agent expected in this engine integration test.");
    },
    dispatchAgent: async () => {
      throw new Error("No agent expected.");
    },
    now,
    newId: randomUUID,
    ownerId: "acceptance",
  });
  const invocations = createWorkflowInvocationStore({ db, now, newFence: randomUUID });
  const orchestrator = createWorkflowInvocationOrchestrator({
    invocations,
    runs,
    scheduler,
    now,
    ownerId: "acceptance",
  });
  const launcher = createWorkflowInvocationRootLauncher({
    definitions,
    scheduler,
    orchestrator,
    newId: randomUUID,
  });
  const errors: unknown[] = [];
  const coordinator = () =>
    createWorkflowPrimitivesCoordinator({
      db,
      store,
      runs,
      scheduler,
      ownerId: "acceptance",
      launcher,
      controls: {
        reconcileRoot: (runId) => {
          inspectWorkflowInvocationStoredAuthority({
            root: runs.getRun(runId)!,
            packs: invocations.getRootPacks(runId)!,
          });
          return orchestrator.reconcile(runId);
        },
        cancelTree: orchestrator.cancelTree,
      },
      blobs,
      onError: (error) => errors.push(error),
    });
  let engine = coordinator();
  const deploymentOptions = {
    definitions,
    coordinator: engine,
    scripts,
    assertWritable: () => {},
    preflight: () => [],
  };
  const deploymentRequest = {
    version: 1,
    expectedDigest: rootVersion.digest,
    execution: selection,
    inputs: {},
    reason: "Accept the real script composition",
  };
  await expect(
    createWorkflowPrimitiveDeploymentActions({
      ...deploymentOptions,
      activationSupported: false,
    }).deploy("release", deploymentRequest, actor),
  ).rejects.toThrow("gated");
  const deployments = createWorkflowPrimitiveDeploymentActions(deploymentOptions);
  await expect(
    deployments.deploy("release", deploymentRequest, { kind: "agent", id: "author" }),
  ).rejects.toThrow("human activation");
  await expect(
    deployments.deploy(
      "release",
      { ...deploymentRequest, expectedDigest: `sha256:${"0".repeat(64)}` },
      actor,
    ),
  ).rejects.toThrow("digest");
  await expect(deployments.deploy("release", deploymentRequest, actor)).rejects.toThrow(
    "Prepare environment",
  );
  expect(engine.listDeployments("release")).toEqual([]);
  await scripts.prepare({ id: "bun", version: 1 });
  expect((await deployments.deploy("release", deploymentRequest, actor)).enabled).toBe(true);
  const statusRequest = {
    version: 1,
    expectedDigest: rootVersion.digest,
    enabled: false,
    reason: "Pause trigger processing",
  };
  await deployments.setEnabled("release", statusRequest, actor);
  const pausedReceipt = store.deliver({
    workflowId: "release",
    key: "paused-repo",
    eventId: "paused",
    type: "merged",
    payload: { sha: "paused" },
  });
  await engine.tick();
  expect(runs.getRun(pausedReceipt.runId!)).toBeUndefined();
  await deployments.setEnabled(
    "release",
    { ...statusRequest, enabled: true, reason: "Resume trigger processing" },
    actor,
  );
  await engine.tick();
  expect(store.approval(pausedReceipt.runId!)?.status).toBe("open");
  expect(
    db
      .prepare(
        "SELECT COUNT(*) AS count FROM workflow_primitive_audit WHERE action='deployment.changed'",
      )
      .get(),
  ).toEqual({ count: 3 });
  let rootId = "";
  for (let i = 1; i <= 5; i++) {
    const event = {
      workflowId: "release",
      key: "test/main",
      eventId: String(i),
      type: "merged",
      payload: { sha: String(i) },
    };
    const receipt = store.deliver(event);
    rootId ||= receipt.runId!;
    expect(receipt.runId).toBe(rootId);
    expect(store.deliver(event)).toEqual(receipt);
    await engine.tick();
    expect(errors).toEqual([]);
    expect(store.approval(rootId)?.status).toBe("open");
  }
  expect(store.listHandlerAttempts(rootId)).toHaveLength(5);
  const approval = store.approval(rootId)!;
  expect(approval.snapshot.artifacts[0]?.revision).toBe(5);
  engine = coordinator();
  clock = new Date(Date.parse(clock) + 7 * 24 * 3600000).toISOString();
  await engine.tick();
  expect(store.approval(rootId)).toEqual(approval);
  store.approve(rootId, approval.revision, approval.snapshotDigest, actor);
  const address = approval.snapshot.states[0]!.address;
  store.commit(
    {
      workflowId: "release",
      idempotencyKey: "later-human-edit",
      writes: [{ address, expectedRevision: 5, value: ["edited-after-approval"] }],
      emit: [],
      reason: "Exercise frozen state reads",
    },
    actor,
  );
  await engine.tick();
  expect(errors).toEqual([]);
  expect(runs.getRun(rootId)?.status).toBe("succeeded");
  expect(runs.getRun(rootId)?.outputs).toEqual({ head: "5", changes: ["1", "2", "3", "4", "5"] });
  await engine.tick();
  expect(errors).toEqual([]);
  const next = store
    .listInstances("release")
    .find((instance) => instance.runId !== rootId && instance.key === "test/main")!;
  expect(next.phase).toBe("planning");
  expect(store.approval(next.runId)?.snapshot.inputs).toEqual({ head: "6" });
}, 30000);
