import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeDaemonDatabase } from "../db/schema";
import { createContentStore } from "../external-data/content-store";
import { createWorkflowScriptRuntime } from "./script-runtime";
import { createWorkflowScriptChecks } from "./script-checks";
import { validateWorkflowHandlerResult } from "@agent-canvas/shared";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "workflow-checks-"));
  cleanups.push(() => rm(directory, { force: true, recursive: true }));
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  initializeDaemonDatabase(db);
  const blobs = createContentStore({
    db,
    rootDir: join(directory, "content"),
    locationId: "test",
    now: () => new Date().toISOString(),
  });
  const scripts = createWorkflowScriptRuntime({ db, blobs, dataDir: directory });
  const checks = createWorkflowScriptChecks({ db, scripts });
  return { db, scripts, checks };
}
const nodeImage = "node@sha256:48e4b67d85f87bd551df43704e24d252f56cc5f8e9718841aace50f19948f0f9";
const profiles = {
  node: { executable: "node", image: nodeImage },
  bun: {
    executable: "bun",
    image: "oven/bun@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4",
  },
  python3: {
    executable: "python3",
    image: "python@sha256:83ff1d245a3d57d04152252d3ef9cb361494d0b3395abd65a5ebe91c401c8e83",
  },
  bash: { executable: "/bin/bash", image: nodeImage },
  sh: { executable: "/bin/sh", image: nodeImage },
};
const contract = { outputPorts: [{ id: "value", schema: { type: "number" }, required: true }] };
const jsProgram = `import {writeFileSync} from 'node:fs'; console.log('production ran'); writeFileSync(process.env.WORKFLOW_OUTPUT_PATH,JSON.stringify({value:42}));`;
function jsHarness(executable: string) {
  return `
const {readFileSync,writeFileSync,existsSync}=require('node:fs');
const {spawnSync}=require('node:child_process');
const input=JSON.parse(readFileSync(${executable.startsWith("/bin/") ? "process.argv[2]" : "0"},'utf8'));
if (existsSync('/Users') || process.env.GITHUB_TOKEN || process.env.WORKFLOW_RPC_DIR) throw new Error('Unexpected host access');
const target='/output/production-result.json';
const result=spawnSync(${JSON.stringify(executable)},[input.sourcePath],{env:{PATH:process.env.PATH,WORKFLOW_OUTPUT_PATH:target},encoding:'utf8'});
console.log(result.stdout); if(result.status!==0) throw new Error(result.stderr);
const outputs=JSON.parse(readFileSync(target,'utf8'));
writeFileSync(process.env.WORKFLOW_OUTPUT_PATH,JSON.stringify({passed:true,cases:[{name:'fixture',passed:outputs.value===42,outputs}]}));
`;
}

for (const runtime of ["node", "bun", "python3", "bash", "sh"] as const)
  test(`isolated check executes exact ${runtime} source in a real digest-pinned Docker container`, async () => {
    const { scripts, checks } = await fixture();
    const profile = profiles[runtime];
    scripts.publishEnvironment({
      id: "check",
      version: 1,
      runtime,
      execution: { kind: "container", engine: "docker", ...profile },
      dependencies: { kind: "none" },
      network: "deny",
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    });
    const program =
      runtime === "python3"
        ? `import os,json\nprint('production ran')\njson.dump({'value':42},open(os.environ['WORKFLOW_OUTPUT_PATH'],'w'))\n`
        : runtime === "bash" || runtime === "sh"
          ? `echo 'production ran'\nprintf '{"value":42}' > "$WORKFLOW_OUTPUT_PATH"\n`
          : jsProgram;
    const harnessSource =
      runtime === "python3"
        ? `import sys,json,os,subprocess\nx=json.load(sys.stdin)\ntarget='/output/production-result.json'\np=subprocess.run(['python3',x['sourcePath']],env={'PATH':os.environ['PATH'],'WORKFLOW_OUTPUT_PATH':target},capture_output=True,text=True)\nprint(p.stdout)\nassert p.returncode==0,p.stderr\ny=json.load(open(target))\njson.dump({'passed':True,'cases':[{'name':'fixture','passed':y['value']==42,'outputs':y}]},open(os.environ['WORKFLOW_OUTPUT_PATH'],'w'))\n`
        : runtime === "bash" || runtime === "sh"
          ? `cat > /output/input.json\nnode - /output/input.json <<'HARNESS'\n${jsHarness(profile.executable)}\nHARNESS\n`
          : jsHarness(profile.executable)
              .replace(
                "const {readFileSync,writeFileSync,existsSync}=require('node:fs');",
                "import {readFileSync,writeFileSync,existsSync} from 'node:fs';",
              )
              .replace(
                "const {spawnSync}=require('node:child_process');",
                "import {spawnSync} from 'node:child_process';",
              );
    const script = await scripts.publish("production", program);
    const harness = await scripts.publish("harness", harnessSource);
    const request = {
      script,
      harness,
      environment: { id: "check", version: 1 },
      fixtures: [],
      cases: ["fixture"],
    };
    const receipt = await checks.run("owner", request, contract);
    expect(receipt.result?.diagnostic).toBeUndefined();
    expect(receipt.status).toBe("passed");
    expect(receipt.result?.sourceDigest).toBe(script.digest);
    expect(receipt.result?.providerVerification).toBe("unverified");
    expect(await checks.run("owner", request, contract)).toEqual(receipt);
    const changed = await scripts.publish(
      "production",
      `${program}\n#changed`.replace(
        "#changed",
        runtime === "python3" || runtime === "bash" || runtime === "sh" ? "#changed" : "//changed",
      ),
    );
    expect(checks.find("owner", { ...request, script: changed }, contract)).toBeUndefined();
  }, 120_000);

test("unavailable isolation is blocked and never runs a host check", async () => {
  const { scripts, checks, db } = await fixture();
  scripts.publishEnvironment({
    id: "host",
    version: 1,
    runtime: "bun",
    execution: { kind: "host", executable: process.execPath, version: Bun.version },
    dependencies: { kind: "none" },
    network: "deny",
    timeoutMs: 1000,
    maxOutputBytes: 1024,
  });
  const script = await scripts.publish("production", jsProgram);
  const receipt = await checks.run(
    "owner",
    {
      script,
      harness: script,
      fixtures: [],
      cases: ["fixture"],
      environment: { id: "host", version: 1 },
    },
    contract,
  );
  expect(receipt.status).toBe("blocked");
  expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_script_executions").get()).toEqual({
    count: 0,
  });
});

test("engine protocol checks reject invented state operations even when the fixture harness claims success", async () => {
  const { scripts, checks } = await fixture();
  scripts.publishEnvironment({
    id: "check",
    version: 1,
    runtime: "bun",
    execution: { kind: "container", engine: "docker", ...profiles.bun },
    dependencies: { kind: "none" },
    network: "deny",
    timeoutMs: 10000,
    maxOutputBytes: 65536,
  });
  const script = await scripts.publish("production", jsProgram);
  const harness = await scripts.publish(
    "harness",
    `await Bun.write(process.env.WORKFLOW_OUTPUT_PATH, JSON.stringify({passed:true,cases:[{name:'fixture',passed:true,outputs:{value:42},primitiveCalls:[{operation:'commit',request:{}}]}]}));`,
  );
  const receipt = await checks.run(
    "owner",
    { script, harness, environment: { id: "check", version: 1 }, fixtures: [], cases: ["fixture"] },
    { ...contract, primitiveCallsRequired: true },
  );
  expect(receipt.status).toBe("failed");
  expect(receipt.result?.diagnostic).toContain("unknown runtime primitive commit");
}, 90000);

test("shared handler protocol rejects continueWith and missing frozen inputs in approval mode", () => {
  const step = {
    completion: { kind: "approval" as const },
    outputPorts: [{ id: "commit", schema: { type: "string" }, required: true }],
  };
  expect(() =>
    validateWorkflowHandlerResult({ workflowResult: { continueWith: { commit: "head" } } }, step),
  ).toThrow("omit continueWith");
  expect(() =>
    validateWorkflowHandlerResult(
      { workflowResult: { approval: { question: "Approve", states: [], inputs: {} } } },
      step,
    ),
  ).toThrow("commit");
  expect(
    validateWorkflowHandlerResult(
      {
        workflowResult: {
          approval: { question: "Approve", states: [], inputs: { commit: "frozen" } },
        },
      },
      step,
    ).complete,
  ).toBe(false);
  const result = {
    workflowResult: {
      writes: [
        {
          address: {
            workflowId: "owner",
            scope: "run",
            runId: "run",
            namespace: "plan",
            key: "current",
          },
          expectedRevision: 0,
          value: {},
        },
      ],
    },
  };
  expect(() => validateWorkflowHandlerResult(result, step, [])).toThrow("state requirement plan");
  expect(() =>
    validateWorkflowHandlerResult(result, step, [
      {
        scope: "run",
        namespace: "plan",
        schema: {
          type: "object",
          properties: { commit: { type: "string" } },
          required: ["commit"],
        },
      },
    ]),
  ).toThrow("commit");
});

test("failed fixture diagnostics identify the case and its assertion instead of a schema error", async () => {
  const { scripts, checks } = await fixture();
  scripts.publishEnvironment({
    id: "check",
    version: 1,
    runtime: "bun",
    execution: { kind: "container", engine: "docker", ...profiles.bun },
    dependencies: { kind: "none" },
    network: "deny",
    timeoutMs: 10000,
    maxOutputBytes: 65536,
  });
  const script = await scripts.publish("production", jsProgram);
  const harness = await scripts.publish(
    "harness",
    `await Bun.write(process.env.WORKFLOW_OUTPUT_PATH,JSON.stringify({passed:false,cases:[{name:'fixture',passed:false,message:'EACCES: fixture CLI cannot execute from /tmp'}]}));`,
  );
  const receipt = await checks.run(
    "owner",
    { script, harness, environment: { id: "check", version: 1 }, fixtures: [], cases: ["fixture"] },
    contract,
  );
  expect(receipt.status).toBe("failed");
  expect(receipt.result?.diagnostic).toContain("fixture: EACCES");
  expect(receipt.result?.diagnostic).not.toContain("must return");
}, 90000);

test("fixture CLI adapters execute from managed output while production bytes remain read-only", async () => {
  const { scripts, checks } = await fixture();
  scripts.publishEnvironment({
    id: "check",
    version: 1,
    runtime: "bun",
    execution: { kind: "container", engine: "docker", ...profiles.bun },
    dependencies: { kind: "none" },
    network: "deny",
    timeoutMs: 10000,
    maxOutputBytes: 65536,
  });
  const script = await scripts.publish(
    "production",
    `const p=Bun.spawnSync([process.env.WORKFLOW_CLI_PATH,'context','{}']);if(p.exitCode!==0)throw new Error(p.stderr.toString());await Bun.write(process.env.WORKFLOW_OUTPUT_PATH,p.stdout);`,
  );
  const harness = await scripts.publish(
    "harness",
    `import {chmodSync} from 'node:fs';const input=await Bun.stdin.json();const cli='/output/fixture-cli';await Bun.write(cli,'#!/usr/bin/env bun\\nconsole.log(JSON.stringify({value:42}));');chmodSync(cli,0o755);const p=Bun.spawnSync(['bun',input.sourcePath],{env:{PATH:process.env.PATH,WORKFLOW_CLI_PATH:cli,WORKFLOW_OUTPUT_PATH:'/output/production.json'}});if(p.exitCode!==0)throw new Error(p.stderr.toString());const outputs=await Bun.file('/output/production.json').json();await Bun.write(process.env.WORKFLOW_OUTPUT_PATH,JSON.stringify({passed:true,cases:[{name:'fixture',passed:outputs.value===42,outputs,primitiveCalls:[{operation:'context',request:{}}]}]}));`,
  );
  const receipt = await checks.run(
    "owner",
    { script, harness, environment: { id: "check", version: 1 }, fixtures: [], cases: ["fixture"] },
    { ...contract, primitiveCallsRequired: true },
  );
  expect(receipt.result?.diagnostic).toBeUndefined();
  expect(receipt.status).toBe("passed");
}, 90000);

test("real isolated checks retain failures, timeouts, cancellation, and explicit retry history", async () => {
  const { scripts, checks, db } = await fixture();
  scripts.publishEnvironment({
    id: "quick",
    version: 1,
    runtime: "node",
    execution: { kind: "container", engine: "docker", executable: "node", image: nodeImage },
    dependencies: { kind: "none" },
    network: "deny",
    timeoutMs: 1000,
    maxOutputBytes: 64 * 1024,
  });
  scripts.publishEnvironment({
    id: "cancel",
    version: 1,
    runtime: "node",
    execution: { kind: "container", engine: "docker", executable: "node", image: nodeImage },
    dependencies: { kind: "none" },
    network: "deny",
    timeoutMs: 30_000,
    maxOutputBytes: 64 * 1024,
  });
  const script = await scripts.publish("production", jsProgram);
  const failure = await scripts.publish("failure", "throw new Error('fixture assertion failed');");
  const failureRequest = {
    script,
    harness: failure,
    environment: { id: "quick", version: 1 },
    fixtures: [],
    cases: ["fixture"],
  };
  const failed = await checks.run("owner", failureRequest, contract);
  expect(failed.status).toBe("failed");
  const retried = await checks.retry("owner", failed.id);
  expect(retried.id).not.toBe(failed.id);
  expect(checks.get(failed.id)).toEqual(failed);
  expect(retried.status).toBe("failed");
  const waiting = await scripts.publish(
    "waiting",
    "console.log('waiting'); await new Promise(resolve=>setTimeout(resolve,60000));",
  );
  const timedOut = await checks.run("owner", { ...failureRequest, harness: waiting }, contract);
  expect(timedOut.status).toBe("failed");
  expect(timedOut.result?.execution).toMatchObject({ timedOut: true });
  expect(timedOut.result?.diagnostic).toContain("timeout");
  const run = checks.run(
    "owner",
    { ...failureRequest, harness: waiting, environment: { id: "cancel", version: 1 } },
    contract,
  );
  let running: ReturnType<typeof checks.get>;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    running = checks.list("owner").find((check) => check.status === "running");
    const execution = running?.executionId
      ? (scripts.inspect(running.executionId) as { state?: string } | undefined)
      : undefined;
    if (execution?.state === "running") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(running).toBeDefined();
  expect(() => checks.cancel("another-owner", running!.id)).toThrow("outside");
  checks.cancel("owner", running!.id);
  expect((await run).status).toBe("cancelled");
  expect(checks.list("owner")).toHaveLength(4);
  expect(
    (
      db
        .prepare("SELECT COUNT(*) AS count FROM workflow_script_executions WHERE state='running'")
        .get() as { count: number }
    ).count,
  ).toBe(0);
}, 90_000);

test("restart repairs an executed check whose completion receipt could not be committed", async () => {
  const { scripts, checks, db } = await fixture();
  scripts.publishEnvironment({
    id: "check",
    version: 1,
    runtime: "node",
    execution: { kind: "container", engine: "docker", executable: "node", image: nodeImage },
    dependencies: { kind: "none" },
    network: "deny",
    timeoutMs: 10_000,
    maxOutputBytes: 64 * 1024,
  });
  const script = await scripts.publish("production", jsProgram);
  const harness = await scripts.publish(
    "harness",
    jsHarness("node")
      .replace(
        "const {readFileSync,writeFileSync,existsSync}=require('node:fs');",
        "import {readFileSync,writeFileSync,existsSync} from 'node:fs';",
      )
      .replace(
        "const {spawnSync}=require('node:child_process');",
        "import {spawnSync} from 'node:child_process';",
      ),
  );
  const request = {
    script,
    harness,
    environment: { id: "check", version: 1 },
    fixtures: [],
    cases: ["fixture"],
  };
  db.exec(
    "CREATE TRIGGER fail_check_completion BEFORE UPDATE ON workflow_script_checks BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END",
  );
  await expect(checks.run("owner", request, contract)).rejects.toThrow("receipt unavailable");
  expect(checks.find("owner", request, contract)?.status).toBe("running");
  db.exec("DROP TRIGGER fail_check_completion");
  const restarted = createWorkflowScriptChecks({ db, scripts });
  expect((await restarted.run("owner", request, contract)).status).toBe("passed");
  expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_script_executions").get()).toEqual({
    count: 1,
  });
}, 60_000);
