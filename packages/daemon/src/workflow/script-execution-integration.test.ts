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
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createContentStore } from "../external-data/content-store";
import { createWorkflowScriptRuntime } from "./script-runtime";
import { createWorkflowExecutionStore } from "./execution-store";
import { createWorkflowStore } from "./store";
import { createWorkflowScheduler } from "./scheduler";
import { workflowPrimitivesRuntimeAdmission } from "./runtime-admission";
import { createWorkflowScriptChecks } from "./script-checks";
import { WORKFLOW_BUILTIN_CHECK_PROFILES } from "./script-check-profiles";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const work of cleanup.splice(0).reverse()) await work();
});
for (const mode of ["asset", "generated", "rejected"] as const)
  test(`real ${mode} script uses the fenced attempt, check gate and effect outbox`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "workflow-script-engine-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const db = new Database(":memory:");
    cleanup.push(() => db.close());
    initializeDaemonDatabase(db);
    const scripts = createWorkflowScriptRuntime({
      db,
      blobs: createContentStore({
        db,
        rootDir: join(directory, "content"),
        locationId: "local",
        now: () => new Date().toISOString(),
      }),
      dataDir: directory,
    });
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
    const reference = await scripts.publish(
      "calculate",
      `const inputs = await Bun.stdin.json(); console.log('engine script'); await Bun.write(process.env.WORKFLOW_OUTPUT_PATH, JSON.stringify({ answer: inputs.value + 1 }));`,
    );
    for (const profile of WORKFLOW_BUILTIN_CHECK_PROFILES) scripts.publishEnvironment(profile);
    const checks = createWorkflowScriptChecks({ db, scripts });
    const harness = await scripts.publish(
      "harness",
      mode === "rejected"
        ? "throw new Error('fixture failed');"
        : `
    const input = await Bun.stdin.json();
    const child = Bun.spawn(['bun', input.sourcePath], { stdin: new Blob([JSON.stringify({value:41})]), stdout:'pipe', stderr:'pipe', env:{ PATH:process.env.PATH, WORKFLOW_OUTPUT_PATH:'/output/checked.json' } });
    if (await child.exited !== 0) throw new Error(await new Response(child.stderr).text());
    const outputs = await Bun.file('/output/checked.json').json();
    await Bun.write(process.env.WORKFLOW_OUTPUT_PATH, JSON.stringify({passed:true,cases:[{name:'calculates',passed:outputs.answer===42,outputs}]}));
  `,
    );
    const executable: WorkflowExecutableDocumentV5 = {
      documentSchemaVersion: 5,
      title: "Script acceptance",
      triggers: [{ id: "manual", kind: "manual" }],
      inputs: [
        { id: "value", required: true, schema: { type: "number" } },
        ...(mode === "asset" ? [] : [{ id: "code", required: true, schema: { type: "object" } }]),
      ],
      outputs: [{ id: "answer", required: true, schema: { type: "number" } }],
      policies: { failureMode: "fail_fast" },
      primitives: {
        state: [],
        events: [],
        schedules: [],
        admission: { kind: "start_or_signal", maxPendingEvents: 100 },
      },
      steps: [
        {
          id: "calculate",
          title: "Calculate",
          kind: "script",
          inputPorts: [
            { id: "value", required: true, schema: { type: "number" } },
            ...(mode === "asset"
              ? []
              : [{ id: "code", required: true, schema: { type: "object" } }]),
          ],
          outputPorts: [{ id: "answer", required: true, schema: { type: "number" } }],
          dependsOn: [],
          dependencyJoin: { kind: "all" },
          script:
            mode === "asset" ? { kind: "asset", reference } : { kind: "input", inputId: "code" },
          ...(mode === "asset"
            ? {}
            : {
                generatedCheck: {
                  harness,
                  environment: { id: "workflow-check-bun", version: 1 },
                  fixtures: [],
                  cases: ["calculates"],
                },
              }),
          environment: { id: "bun", version: 1 },
          authority: { mode: "read_only" },
        },
      ],
      dataBindings: [
        ...(mode === "asset"
          ? []
          : [
              {
                id: "code",
                source: { kind: "workflow_input" as const, inputId: "code" },
                target: { kind: "step_input" as const, stepId: "calculate", inputId: "code" },
              },
            ]),
        {
          id: "in",
          source: { kind: "workflow_input", inputId: "value" },
          target: { kind: "step_input", stepId: "calculate", inputId: "value" },
        },
        {
          id: "out",
          source: { kind: "step_output", stepId: "calculate", outputId: "answer" },
          target: { kind: "workflow_output", outputId: "answer" },
          availability: { kind: "always" },
        },
      ],
    };
    const definitions = createWorkflowStore({ db });
    const runs = createWorkflowExecutionStore({ db, newId: randomUUID });
    const scheduler = createWorkflowScheduler({
      definitions,
      runs,
      outbox: definitions,
      actions: [],
      scriptRuntime: () => scripts,
      scriptChecks: () => checks,
      resolveAgentExecution: async () => {
        throw new Error("Script execution must not resolve an agent.");
      },
      dispatchAgent: async () => {
        throw new Error("Script execution must not start an agent session.");
      },
      newId: randomUUID,
      ownerId: "test",
    });
    const version = {
      workflowId: "script",
      version: 1,
      digest: workflowExecutableDigest(executable),
      sourceDraftRevision: 1,
      executableSnapshot: canonicalWorkflowJson(executable),
      executable,
    };
    const run = await scheduler.startSnapshot(
      {
        workflowId: "script",
        inputs: { value: 41, ...(mode === "asset" ? {} : { code: reference }) },
        execution: {
          contextId: "unused",
          providerInstanceId: "unused",
          runtimeMode: "approval-required",
        },
      },
      { kind: "human", id: "operator" },
      version,
      "script-run",
      {
        runtimeAdmission: workflowPrimitivesRuntimeAdmission(),
        triggerProvenance: { kind: "primitive_acceptance" },
        transactionPrecondition: () => undefined,
        transactionPostcondition: () => undefined,
      },
    );
    if (mode === "rejected") {
      expect(run.attempts[0]?.result).toMatchObject({ status: "unknown_completion" });
      expect(scripts.inspect(run.attempts[0]!.effectId)).toBeNull();
      expect(checks.list(`attempt:${run.attempts[0]!.attemptFence}`)[0]?.status).toBe("failed");
      return;
    }
    expect(run.attempts[0]?.result).toMatchObject({ status: "succeeded" });
    expect(run.status).toBe("succeeded");
    expect(run.outputs).toEqual({ answer: 42 });
    expect(run.attempts).toHaveLength(1);
    expect(run.attempts[0]?.attemptFence).toBeTruthy();
    if (mode === "generated")
      expect(checks.list(`attempt:${run.attempts[0]!.attemptFence}`)[0]).toMatchObject({
        status: "passed",
        result: { sourceDigest: reference.digest },
      });
    expect(db.prepare("SELECT status FROM workflow_effect_outbox").get()).toEqual({
      status: "completed",
    });
    await scheduler.reconcile(run.id);
    expect(runs.getRun(run.id)?.attempts).toHaveLength(1);
  }, 90_000);
