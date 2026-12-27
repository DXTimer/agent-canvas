#!/usr/bin/env bun
/** Compiled daemon / public HTTP / real SQLite acceptance; no provider is invoked. */
import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");
const schemaV4 = process.argv.includes("--schema-v4");
const gitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
assert.equal(
  execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }).trim(),
  "",
  "acceptance requires a clean worktree",
);
const directory = mkdtempSync(join(tmpdir(), "workflow-control-daemon-"));
const origin = "http://127.0.0.1:5173";
const listener = createServer();
await new Promise((ready) => listener.listen(0, "127.0.0.1", ready));
const port = listener.address().port;
await new Promise((closed) => listener.close(closed));
const base = `http://127.0.0.1:${port}`;
let daemon;
const logs = [];
const evidence = {
  kind: "compiled-daemon-public-http",
  providerInvoked: false,
  publicSchemaVersion: schemaV4 ? 4 : 3,
  gitSha,
  binarySha256: createHash("sha256")
    .update(readFileSync(join(repo, "dist/agent-canvas-daemon")))
    .digest("hex"),
  directory,
  port,
  checks: [],
};

async function api(path, body) {
  const response = await fetch(`${base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { origin, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert(response.ok, `${path}: ${response.status} ${text}`);
  return JSON.parse(text);
}

async function startDaemon() {
  daemon = spawn(join(repo, "dist/agent-canvas-daemon"), [], {
    cwd: repo,
    env: {
      ...process.env,
      AGENT_CANVAS_DATA_DIR: directory,
      AGENT_CANVAS_DAEMON_PORT: String(port),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_ALLOWED_ROOTS: repo,
      AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: origin,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  daemon.stdout.on("data", (data) => logs.push(String(data)));
  daemon.stderr.on("data", (data) => logs.push(String(data)));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    assert(daemon.exitCode === null, logs.join(""));
    try {
      evidence.health = await api("/health");
      assert.equal(
        evidence.health.release.gitSha,
        gitSha,
        "compiled release must match the clean source commit",
      );
      return;
    } catch {
      await Bun.sleep(100);
    }
  }
  throw new Error(`Daemon did not become ready: ${logs.join("")}`);
}

async function stopDaemon() {
  if (!daemon || daemon.exitCode !== null) return;
  const child = daemon;
  const exited = new Promise((done) => child.once("exit", done));
  child.kill("SIGTERM");
  const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
  await exited;
  clearTimeout(kill);
}

const portSchema = { id: "status", schema: { type: "string" }, required: true };
const common = {
  title: "Control acceptance",
  triggers: [{ id: "manual", kind: "manual" }],
  inputs: [],
  outputs: [portSchema],
  policies: { failureMode: "fail_fast" },
};
const childDocument = {
  ...common,
  documentSchemaVersion: 2,
  steps: [
    {
      id: "result",
      title: "Result",
      kind: "decision",
      dependsOn: [],
      dependencyJoin: "all",
      inputPorts: [],
      outputPorts: [portSchema],
      question: "Result?",
      inputSchema: {
        type: "object",
        properties: { status: { type: "string" } },
        required: ["status"],
        additionalProperties: false,
      },
      outcomes: [
        { id: "continue", label: "Continue", response: "approve", runOutcome: "continue" },
        { id: "deny", label: "Deny", response: "deny", runOutcome: "fail" },
        { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
      ],
    },
  ],
  dataBindings: [
    {
      id: "result-output",
      source: { kind: "step_output", stepId: "result", outputId: "status" },
      target: { kind: "workflow_output", outputId: "status" },
    },
  ],
};
function executableDocument(document) {
  if (!schemaV4) return document;
  return {
    ...document,
    documentSchemaVersion: 4,
    steps: document.steps.map((step) => ({
      ...step,
      dependencyJoin: { kind: "all" },
      dependsOn: step.dependsOn.map((stepId) => ({ stepId, availability: { kind: "always" } })),
    })),
    dataBindings: document.dataBindings.map((binding) =>
      binding.source.kind === "step_output"
        ? { ...binding, availability: { kind: "always" } }
        : binding,
    ),
  };
}
async function activate(workflowId, executable) {
  await api("/api/workflows", { workflowId, executable });
  await api(`/api/workflows/${workflowId}/activate`, {
    expectedRevision: 0,
    expectedLayoutRevision: 0,
  });
  const detail = await api(`/api/workflows/${workflowId}`);
  const version = detail.versions.find((item) => item.version === detail.workflow.activeVersion);
  assert(version, "public activation returns an immutable version");
  return { workflowId, version: version.version, digest: version.digest };
}
const startRequest = {
  workflowId: "root",
  inputs: {},
  execution: {
    contextId: "decision-only-context",
    providerInstanceId: "unused-provider",
    runtimeMode: "approval-required",
  },
};

try {
  await startDaemon();
  const child = await activate("child", executableDocument(childDocument));
  const rootDocument = executableDocument({
    ...common,
    documentSchemaVersion: 3,
    steps: [
      {
        id: "repeat",
        title: "Repeat",
        kind: "repeat",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [portSchema],
        target: child,
        execution: { kind: "inherit_root" },
        inputBindings: [],
        outputBindings: [{ workflowOutputId: "status", stepOutputId: "status" }],
        until: { kind: "child_output_equals", outputId: "status", value: "done" },
        maxIterations: 2,
        timeoutMs: 120_000,
        onExhausted: "fail",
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
  });
  if (schemaV4) {
    rootDocument.inputs = [{ id: "route", schema: { type: "string" }, required: true }];
    startRequest.inputs = { route: "go" };
    const edge = (stepId) => ({ stepId, availability: { kind: "always" } });
    rootDocument.steps[0].dependsOn = [edge("branch")];
    rootDocument.steps.unshift({
      id: "branch",
      title: "Select route",
      kind: "branch",
      dependsOn: [],
      dependencyJoin: { kind: "all" },
      inputPorts: [],
      outputPorts: [],
      source: { kind: "workflow_input", inputId: "route" },
      outcomes: [
        { id: "go", label: "Go", match: { kind: "equals", value: "go" } },
        { id: "other", label: "Other", match: { kind: "default" } },
      ],
    });
    rootDocument.steps.push({
      id: "invoke",
      title: "Invoke after repeat",
      kind: "invoke",
      dependsOn: [edge("repeat")],
      dependencyJoin: { kind: "any", onExhausted: "fail" },
      inputPorts: [],
      outputPorts: [],
      target: child,
      execution: { kind: "inherit_root" },
      inputBindings: [],
      outputBindings: [],
    });
    rootDocument.steps.push({
      ...executableDocument(childDocument).steps[0],
      id: "final",
      dependsOn: [edge("invoke")],
      dependencyJoin: {
        kind: "selected",
        selector: { kind: "branch_outcome", stepId: "branch" },
        routes: [
          { outcomeId: "go", predecessorStepIds: ["invoke"] },
          { outcomeId: "other", predecessorStepIds: ["invoke"] },
        ],
        onSelectedNonSuccess: "fail",
      },
    });
  }
  await activate("root", rootDocument);
  let { run } = await api("/api/workflow-runs", startRequest);
  const rootId = run.id;
  assert.equal(run.control.repeats.length, 1);
  assert.equal(run.control.invocations.length, 1);
  const firstChildId = run.control.invocations[0].childRunId;
  evidence.checks.push(`public v${schemaV4 ? 4 : 3} activation and immediate repeat projection`);
  await stopDaemon();
  await startDaemon();
  run = (await api(`/api/workflow-runs/${rootId}`)).run;
  assert.equal(run.control.invocations.length, 1);
  assert.equal(run.control.invocations[0].childRunId, firstChildId);
  for (const result of ["again", "done"]) {
    const childId = run.control.invocations.at(-1).childRunId;
    const childRun = (await api(`/api/workflow-runs/${childId}`)).run;
    await api(`/api/workflow-runs/${childId}/decisions/${childRun.decisions[0].id}/respond`, {
      outcomeId: "continue",
      response: { status: result },
    });
    run = (await api(`/api/workflow-runs/${rootId}`)).run;
  }
  if (schemaV4) {
    assert.equal(run.control.invocations.length, 3);
    const invocation = run.control.invocations.find((item) => item.parentStepId === "invoke");
    assert(invocation, "ANY join admitted the exact invoke");
    const invoked = (await api(`/api/workflow-runs/${invocation.childRunId}`)).run;
    assert.equal(invoked.versionSnapshot.executable.documentSchemaVersion, 4);
    await api(`/api/workflow-runs/${invoked.id}/decisions/${invoked.decisions[0].id}/respond`, {
      outcomeId: "continue",
      response: { status: "done" },
    });
    run = (await api(`/api/workflow-runs/${rootId}`)).run;
    const decision = run.decisions.find(
      (item) => item.stepId === "final" && item.status === "open",
    );
    assert(decision, "SELECTED join admitted the final decision");
    run = (
      await api(`/api/workflow-runs/${rootId}/decisions/${decision.id}/respond`, {
        outcomeId: "continue",
        response: { status: "done" },
      })
    ).run;
    evidence.checks.push(
      "public V4 branch/ALL -> repeat V4 child -> ANY/invoke V4 child -> SELECTED/decision through one controller",
    );
  }
  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.outputs, { status: "done" });
  assert.equal(run.control.invocations.length, schemaV4 ? 3 : 2);
  evidence.checks.push(
    "nonterminal restart retained first reservation and second iteration completed",
  );
  await stopDaemon();
  await startDaemon();
  const terminal = (await api(`/api/workflow-runs/${rootId}`)).run;
  assert.equal(terminal.status, "succeeded");
  assert.deepEqual(terminal.control.invocations, run.control.invocations);
  evidence.checks.push("terminal restart created no additional invocation");
  const cancelled = (await api("/api/workflow-runs", startRequest)).run;
  const cancellation = (
    await api(`/api/workflow-runs/${cancelled.id}/cancel`, { reason: "acceptance cancellation" })
  ).run;
  assert.equal(cancellation.status, "cancelled");
  assert.equal(cancellation.control.repeats[0].status, "cancelled");
  assert.equal(cancellation.control.invocations[0].status, "cancelled");
  evidence.checks.push("public cancellation fenced repeat and child");
  if (schemaV4) {
    evidence.branchPrerequisiteRuns = [];
    for (const kind of ["all", "any", "selected", "guarded"]) {
      const document = structuredClone(rootDocument);
      const branch = document.steps.find((step) => step.kind === "branch");
      const gate = { ...executableDocument(childDocument).steps[0], id: "gate" };
      const selector = { ...structuredClone(branch), id: "selector" };
      branch.dependsOn = ["gate", "other"].map((stepId) => ({
        stepId,
        availability:
          kind === "guarded"
            ? {
                kind: "branch_outcome_selected",
                stepId: "selector",
                outcomeId: stepId === "gate" ? "go" : "other",
              }
            : { kind: "always" },
      }));
      branch.dependencyJoin =
        kind === "any"
          ? { kind: "any", onExhausted: "fail" }
          : kind === "selected"
            ? {
                kind: "selected",
                selector: { kind: "branch_outcome", stepId: "selector" },
                routes: [
                  { outcomeId: "go", predecessorStepIds: ["gate"] },
                  { outcomeId: "other", predecessorStepIds: ["other"] },
                ],
                onSelectedNonSuccess: "fail",
              }
            : { kind: "all" };
      document.steps.unshift(gate, { ...gate, id: "other" }, selector);
      const workflowId = `branch-prerequisite-${kind}`;
      await activate(workflowId, document);
      let gated = (await api("/api/workflow-runs", { ...startRequest, workflowId })).run;
      const id = gated.id;
      const blocked = (snapshot) => {
        assert.equal(snapshot.steps.find((step) => step.stepId === "branch").status, "pending");
        assert.equal(
          snapshot.decisions.find((decision) => decision.stepId === "gate").status,
          "open",
        );
        assert.equal(snapshot.control.invocations.length, 0);
        assert.equal(snapshot.control.repeats.length, 0);
      };
      blocked(gated);
      const before = structuredClone(gated);
      await stopDaemon();
      await startDaemon();
      gated = (await api(`/api/workflow-runs/${id}`)).run;
      blocked(gated);
      const respond = async (stepId) => {
        const decision = gated.decisions.find((item) => item.stepId === stepId);
        gated = (
          await api(`/api/workflow-runs/${id}/decisions/${decision.id}/respond`, {
            outcomeId: "continue",
            response: { status: "done" },
          })
        ).run;
      };
      if (kind !== "guarded") {
        await respond("other");
        if (kind !== "any") blocked(gated);
        assert.equal(gated.control.invocations.length, kind === "any" ? 1 : 0);
      }
      await respond("gate");
      assert.equal(gated.steps.find((step) => step.stepId === "branch").status, "succeeded");
      assert.equal(gated.control.invocations.length, 1);
      const after = structuredClone(gated);
      await stopDaemon();
      await startDaemon();
      gated = (await api(`/api/workflow-runs/${id}`)).run;
      assert.deepEqual(gated.control.invocations, after.control.invocations);
      const cancelledGate = (
        await api(`/api/workflow-runs/${id}/cancel`, {
          reason: "branch prerequisite acceptance cleanup",
        })
      ).run;
      assert.equal(cancelledGate.status, "cancelled");
      evidence.branchPrerequisiteRuns.push({
        kind,
        id,
        before,
        after,
        cancelled: cancelledGate.status,
      });
      evidence.checks.push(
        `public V4 ${kind} branch prerequisites block before approval across restart and dispatch one child after readiness`,
      );
    }
  }
  evidence.rootRunId = rootId;
  evidence.cancelledRunId = cancelled.id;
  evidence.status = "passed";
} catch (error) {
  evidence.status = "failed";
  evidence.error = String(error);
  throw error;
} finally {
  await stopDaemon();
  writeFileSync(join(directory, "daemon.log"), logs.join(""), { mode: 0o600 });
  writeFileSync(join(directory, "evidence.json"), JSON.stringify(evidence, null, 2), {
    mode: 0o600,
  });
  console.log(`Evidence: ${join(directory, "evidence.json")}`);
}
