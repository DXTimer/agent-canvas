import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkflowExecutableDocumentV5 } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createContentStore } from "../external-data/content-store";
import { createWorkflowStore } from "./store";
import { createWorkflowScriptRuntime } from "./script-runtime";
import { createWorkflowScriptChecks } from "./script-checks";
import { WORKFLOW_BUILTIN_CHECK_PROFILES } from "./script-check-profiles";
import { createWorkflowAuthoringValidation } from "./authoring-validation";

test("unified readiness separates valid source, real isolated checks, setup requirements and provider evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "workflow-readiness-"));
  const db = new Database(":memory:");
  try {
    initializeDaemonDatabase(db);
    const now = () => new Date().toISOString();
    const blobs = createContentStore({
      db,
      rootDir: join(root, "content"),
      locationId: "test",
      now,
    });
    const scripts = createWorkflowScriptRuntime({ db, blobs, dataDir: root, now });
    const checks = createWorkflowScriptChecks({ db, scripts, now });
    const workflows = createWorkflowStore({
      db,
      controlRuntimeSupported: true,
      branchJoinRuntimeSupported: true,
    });
    const validation = createWorkflowAuthoringValidation({
      db,
      workflows,
      scripts,
      checks,
      dataDir: root,
      hostId: "host",
      blobPath: blobs.blobPath,
      bindings: () => [],
      preflight: () => [],
    });
    scripts.publishEnvironment({
      id: "host-bun",
      version: 1,
      runtime: "bun",
      execution: { kind: "host", executable: process.execPath, version: Bun.version },
      dependencies: { kind: "none" },
      network: "deny",
      timeoutMs: 10000,
      maxOutputBytes: 65536,
    });
    for (const profile of WORKFLOW_BUILTIN_CHECK_PROFILES) scripts.publishEnvironment(profile);
    const script = await scripts.publish(
      "production",
      "await Bun.write(process.env.WORKFLOW_OUTPUT_PATH,JSON.stringify({value:42}));",
    );
    const harness = await scripts.publish(
      "harness",
      `const x=await Bun.stdin.json(); const target='/output/production.json'; const child=Bun.spawn(['bun',x.sourcePath],{env:{PATH:process.env.PATH,WORKFLOW_OUTPUT_PATH:target}}); if(await child.exited)throw new Error('production failed'); const outputs=await Bun.file(target).json(); await Bun.write(process.env.WORKFLOW_OUTPUT_PATH,JSON.stringify({passed:true,cases:[{name:'value',passed:outputs.value===42,outputs}]}));`,
    );
    const ports = [{ id: "value", schema: { type: "number" }, required: true }];
    const document: WorkflowExecutableDocumentV5 = {
      documentSchemaVersion: 5,
      title: "Readiness",
      triggers: [{ kind: "manual", id: "manual" }],
      inputs: [],
      outputs: ports,
      steps: [
        {
          id: "compute",
          kind: "script",
          title: "Compute",
          inputPorts: [],
          outputPorts: ports,
          dependsOn: [],
          dependencyJoin: { kind: "all" },
          script: { kind: "asset", reference: script },
          environment: { id: "host-bun", version: 1 },
          authority: { mode: "read_only" },
        },
      ],
      dataBindings: [
        {
          id: "out",
          source: { kind: "step_output", stepId: "compute", outputId: "value" },
          availability: { kind: "always" },
          target: { kind: "workflow_output", outputId: "value" },
        },
      ],
      policies: { failureMode: "fail_fast" },
      primitives: {
        state: [],
        events: [],
        schedules: [],
        admission: { kind: "start_or_signal", maxPendingEvents: 10 },
      },
      scriptChecks: [
        {
          script,
          harness,
          environment: { id: "workflow-check-bun", version: 1 },
          fixtures: [],
          cases: ["value"],
        },
      ],
    };
    expect(validation.validate("owner", document).readiness).toMatchObject({
      definition: "valid",
      isolatedChecks: "pending",
      providerVerification: "unverified",
      readyToActivate: false,
    });
    await scripts.prepare({ id: "host-bun", version: 1 });
    const passed = await validation.runChecks("owner", document);
    expect(passed.issues).toEqual([]);
    expect(passed.readiness).toMatchObject({
      isolatedChecks: "passed",
      providerVerification: "unverified",
      readyToActivate: true,
    });
    const polling = structuredClone(document);
    polling.primitives.schedules.push({
      id: "poll",
      timing: { kind: "interval", everyMs: 60000, firstAt: now() },
      action: { kind: "script", script, environment: { id: "host-bun", version: 1 }, inputs: {} },
    });
    const pollingReadiness = validation.validate("owner", polling);
    expect(pollingReadiness.readiness.readyToActivate).toBe(false);
    const coverage = pollingReadiness.issues.find(
      (issue) => issue.code === "script_check_coverage_missing",
    );
    expect(coverage?.message).toContain("bounded_range_progress");
    expect(coverage?.message).toContain("late_equal_cursor");
    const step = document.steps[0]!;
    if (step.kind !== "script") throw new Error("Expected script");
    step.authority = { mode: "external_write", allowedIntegrationIds: ["github"] };
    step.credentials = [
      { integrationId: "github", field: "token", environmentVariable: "GITHUB_TOKEN" },
    ];
    const blocked = validation.validate("owner", document);
    expect(blocked.issues.some((issue) => issue.code === "connection_setup_required")).toBe(true);
    expect(blocked.readiness).toMatchObject({
      definition: "valid",
      isolatedChecks: "passed",
      readyToActivate: false,
    });
    // A handler may map a script's `result` port to the workflowResult output.
    // Authenticated reads in that handler do not turn it into release execution.
    const handler = structuredClone(document);
    const resultPort = { id: "result", schema: { type: "object" as const }, required: true };
    handler.inputs = [{ id: "events", schema: { type: "array" }, required: true }];
    handler.outputs = [{ ...resultPort, id: "workflowResult" }];
    handler.steps[0]!.outputPorts = [resultPort];
    handler.dataBindings = [
      {
        id: "result",
        source: { kind: "step_output", stepId: "compute", outputId: "result" },
        target: { kind: "workflow_output", outputId: "workflowResult" },
        availability: { kind: "always" },
      },
    ];
    delete handler.scriptChecks;
    const planner: WorkflowExecutableDocumentV5 = {
      ...structuredClone(document),
      outputs: [],
      dataBindings: [],
      localHandlers: [
        {
          id: "plan",
          title: "Plan",
          document: handler,
          layout: { steps: [], groups: [] },
          requirements: [],
        },
      ],
      steps: [
        {
          id: "plan",
          kind: "event_loop",
          title: "Plan",
          inputPorts: [],
          outputPorts: [],
          dependsOn: [],
          dependencyJoin: { kind: "all" },
          batchSize: 10,
          handlerBudget: { maxChildRuns: 10, timeoutMs: 10000 },
          completion: { kind: "approval" },
          handlers: [
            {
              eventType: "changed",
              eventsInputId: "events",
              target: { kind: "local", id: "plan" },
            },
          ],
        },
      ],
    };
    planner.primitives.events = [{ type: "changed", schema: { type: "object" } }];
    const handlerCoverage = validation
      .validate("planner", planner)
      .issues.filter((issue) => issue.code === "script_check_coverage_missing");
    expect(handlerCoverage).toHaveLength(1);
    expect(handlerCoverage[0]!.message).toContain("approval_refresh");
    expect(handlerCoverage[0]!.message).not.toContain("missing_frozen_inputs");
    planner.scriptChecks![0]!.cases = ["approval_refresh", "events_during_execution"];
    expect(
      validation
        .validate("planner", planner)
        .issues.filter((issue) => issue.code === "script_check_coverage_missing"),
    ).toEqual([]);
    const changed = await scripts.publish("production", "throw new Error('changed source');");
    step.script = { kind: "asset", reference: changed };
    expect(
      validation
        .validate("owner", document)
        .issues.some((issue) => issue.code === "script_check_required"),
    ).toBe(true);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
}, 90000);
