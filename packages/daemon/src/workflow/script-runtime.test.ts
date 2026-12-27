import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm, readFile, writeFile, stat, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { initializeDaemonDatabase } from "../db/schema";
import { createContentStore } from "../external-data/content-store";
import { createWorkflowScriptRuntime } from "./script-runtime";
import type { WorkflowScriptEnvironment } from "@agent-canvas/shared";
import { createWorkflowScriptRuntimeRecovery } from "./script-runtime-recovery";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const work of cleanup.splice(0).reverse()) await work();
});
async function fixture(
  primitiveOperation?: Parameters<typeof createWorkflowScriptRuntime>[0]["primitiveOperation"],
  options: Pick<
    Parameters<typeof createWorkflowScriptRuntime>[0],
    "resolveCredential" | "assertAttemptActive"
  > = {},
) {
  const dataDir = await mkdtemp(join(tmpdir(), "workflow-script-runtime-"));
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const db = new Database(":memory:");
  cleanup.push(() => db.close());
  initializeDaemonDatabase(db);
  const blobs = createContentStore({
    db,
    rootDir: join(dataDir, "content"),
    locationId: "test",
    now: () => new Date().toISOString(),
  });
  const runtime = createWorkflowScriptRuntime({
    db,
    blobs,
    dataDir,
    primitiveOperation,
    ...options,
  });
  return { db, runtime, dataDir };
}
const programs = {
  bun: `const input = await Bun.stdin.json(); console.log("script log"); await Bun.write(process.env.WORKFLOW_OUTPUT_PATH!, JSON.stringify({value: input.value + 1}));`,
  node: `import {readFileSync,writeFileSync} from 'node:fs'; const input=JSON.parse(readFileSync(0,'utf8')); console.log('script log'); writeFileSync(process.env.WORKFLOW_OUTPUT_PATH,JSON.stringify({value:input.value+1}));`,
  python3: `import json,sys,os\nvalue=json.load(sys.stdin)\nprint('script log')\nwith open(os.environ['WORKFLOW_OUTPUT_PATH'],'w') as f: json.dump({'value':value['value']+1},f)\n`,
  bash: `printf 'script log\\n'\nprintf '{"value":42}' > "$WORKFLOW_OUTPUT_PATH"\n`,
  sh: `printf 'script log\\n'\nprintf '{"value":42}' > "$WORKFLOW_OUTPUT_PATH"\n`,
} as const;
const bridgePrograms = {
  bun: `import {workflowPrimitive} from './workflow.mjs'; await Bun.write(process.env.WORKFLOW_OUTPUT_PATH, JSON.stringify(await workflowPrimitive('context')));`,
  node: `import {workflowPrimitive} from './workflow.mjs'; import {writeFileSync} from 'node:fs'; writeFileSync(process.env.WORKFLOW_OUTPUT_PATH,JSON.stringify(await workflowPrimitive('context')));`,
  python3: `import json,os\nfrom workflow import workflow_primitive\nwith open(os.environ['WORKFLOW_OUTPUT_PATH'],'w') as f: json.dump(workflow_primitive('context'),f)\n`,
  bash: `"$WORKFLOW_CLI_PATH" context > "$WORKFLOW_OUTPUT_PATH"\n`,
  sh: `"$WORKFLOW_CLI_PATH" context > "$WORKFLOW_OUTPUT_PATH"\n`,
} as const;

for (const kind of ["bun", "node", "python3", "bash", "sh"] as const) {
  test(`runs an actual ${kind} host process with structured output and immutable execution identity`, async () => {
    const { runtime } = await fixture(async (_execution, operation) => {
      expect(operation).toBe("context");
      return { value: 42 };
    });
    const path = kind === "bun" ? process.execPath : Bun.which(kind);
    if (!path) throw new Error(`Acceptance runtime ${kind} must be installed.`);
    const versionResult = Bun.spawnSync([path, "--version"]);
    const version = new TextDecoder().decode(versionResult.stdout).trim().split("\n")[0]!;
    runtime.publishEnvironment({
      id: kind,
      version: 1,
      runtime: kind,
      execution: { kind: "host", executable: path, version },
      dependencies: { kind: "none" },
      network: "allow",
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    });
    const script = await runtime.publish("increment", programs[kind]);
    const request = {
      id: randomUUID(),
      runId: "runtime-acceptance",
      stepId: kind,
      attemptFence: randomUUID(),
      script,
      environment: { id: kind, version: 1 },
      inputs: { value: 41 },
    };
    const result = await runtime.execute(request);
    expect(result.status).toBe("succeeded");
    expect(result.outputs).toEqual({ value: 42 });
    expect(result.stdout).toContain("script log");
    const logs = runtime.listLogs(request.id) as Array<{ blob_digest: string }>;
    expect(logs.length).toBeGreaterThan(0);
    expect((await runtime.readBlob(logs[0]!.blob_digest)).toString()).toContain("script log");
    expect(
      (
        await createWorkflowScriptRuntimeRecovery(runtime)({
          runId: request.runId,
          stepId: request.stepId,
          attempt: 1,
          attemptFence: request.attemptFence,
          effectId: request.id,
          idempotencyKey: "receipt-repair",
        })
      ).resolution.outcome,
    ).toBe("confirmed_succeeded");
    expect(
      (
        await createWorkflowScriptRuntimeRecovery(runtime)({
          runId: request.runId,
          stepId: request.stepId,
          attempt: 1,
          attemptFence: "stale",
          effectId: request.id,
          idempotencyKey: "stale-repair",
        })
      ).resolution.outcome,
    ).toBe("still_unknown");
    expect(await runtime.execute(request)).toEqual(result);
    await expect(runtime.execute({ ...request, inputs: { value: 9 } })).rejects.toThrow(
      "another script or attempt",
    );
    const bridgeScript = await runtime.publish("bridge", bridgePrograms[kind]);
    expect(
      await runtime.execute({ ...request, id: randomUUID(), script: bridgeScript }),
    ).toMatchObject({ status: "succeeded", outputs: { value: 42 } });
  });
}

test("timeouts, cancellation, and invalid output have distinct durable receipts", async () => {
  const { runtime } = await fixture();
  const profile: WorkflowScriptEnvironment = {
    id: "bun",
    version: 1,
    runtime: "bun",
    execution: { kind: "host", executable: process.execPath, version: Bun.version },
    dependencies: { kind: "none" },
    network: "allow",
    timeoutMs: 200,
    maxOutputBytes: 1024,
  };
  runtime.publishEnvironment(profile);
  const script = await runtime.publish("sleep", "await Bun.sleep(10000);");
  const request = {
    id: randomUUID(),
    attemptFence: randomUUID(),
    script,
    environment: { id: "bun", version: 1 },
    inputs: {},
  };
  const result = await runtime.execute(request);
  expect(result.timedOut).toBe(true);
  expect(result.status).toBe("failed");
  const invalid = await runtime.publish(
    "invalid",
    `await Bun.write(process.env.WORKFLOW_OUTPUT_PATH!, 'not JSON');`,
  );
  expect(
    (await runtime.execute({ ...request, id: randomUUID(), script: invalid })).error,
  ).toContain("Invalid structured");
  runtime.publishEnvironment({ ...profile, version: 2, timeoutMs: 10000 });
  const cancelled = { ...request, id: randomUUID(), environment: { id: "bun", version: 2 } };
  const running = runtime.execute(cancelled);
  for (let attempt = 0; attempt < 100 && !runtime.inspect(cancelled.id); attempt++)
    await Bun.sleep(10);
  runtime.cancel(cancelled.id, cancelled.attemptFence);
  expect((await running).status).toBe("cancelled");
});

test("missing runtimes remain blocked and interrupted cancellation never restarts a process", async () => {
  const { db, runtime } = await fixture();
  runtime.publishEnvironment({
    id: "missing",
    version: 1,
    runtime: "executable",
    execution: { kind: "host", executable: "/no-such-workflow-runtime", version: "1" },
    dependencies: { kind: "none" },
    network: "allow",
    timeoutMs: 1000,
    maxOutputBytes: 1024,
  });
  await expect(runtime.prepare({ id: "missing", version: 1 })).rejects.toThrow("unavailable");
  expect((await runtime.inspectEnvironment({ id: "missing", version: 1 })).status).toBe("blocked");
  db.prepare(
    "INSERT INTO workflow_script_executions(id,attempt_fence,script_digest,environment_digest,request_digest,state,started_at) VALUES('interrupted','fence','code','environment','request','cancel_requested','2026-09-22T00:00:00Z')",
  ).run();
  runtime.recover();
  expect(runtime.inspect("interrupted")).toMatchObject({ state: "unknown_completion" });
});

test("a revoked owning attempt cannot launch after environment preparation", async () => {
  const { runtime } = await fixture(undefined, {
    assertAttemptActive: () => {
      throw new Error("Owning attempt cancelled");
    },
  });
  runtime.publishEnvironment({
    id: "fenced",
    version: 1,
    runtime: "bun",
    execution: { kind: "host", executable: process.execPath, version: Bun.version },
    dependencies: { kind: "none" },
    network: "deny",
    timeoutMs: 1000,
    maxOutputBytes: 65536,
  });
  const script = await runtime.publish("never-run", programs.bun);
  await expect(
    runtime.execute({
      id: "cancelled-before-launch",
      attemptFence: "old",
      script,
      environment: { id: "fenced", version: 1 },
      inputs: { value: 41 },
    }),
  ).rejects.toThrow("Owning attempt cancelled");
  expect(runtime.inspect("cancelled-before-launch")).toBeNull();
});

test("credential injection is scoped and actual process logs redact split secret values", async () => {
  // A resolver double exercises injection and the real interpreter; it is not broker acceptance.
  let resolutions = 0;
  const secret = "acceptance-secret-987654321";
  const { runtime } = await fixture(undefined, {
    resolveCredential: async () => {
      resolutions++;
      return secret;
    },
  });
  runtime.publishEnvironment({
    id: "credential",
    version: 1,
    runtime: "bun",
    execution: { kind: "host", executable: process.execPath, version: Bun.version },
    dependencies: { kind: "none" },
    network: "deny",
    timeoutMs: 5000,
    maxOutputBytes: 65536,
  });
  const script = await runtime.publish(
    "credential",
    `const value=process.env.ACCEPTANCE_TOKEN; process.stdout.write('before '+value.slice(0,10)); await Bun.sleep(25); process.stdout.write(value.slice(10)+' after'); await Bun.write(process.env.WORKFLOW_OUTPUT_PATH,JSON.stringify({present:Boolean(value)}));`,
  );
  const request = {
    id: randomUUID(),
    attemptFence: randomUUID(),
    script,
    environment: { id: "credential", version: 1 },
    inputs: {},
    credentials: [
      {
        integrationId: "test",
        bindingId: "test-binding",
        field: "token",
        environmentVariable: "ACCEPTANCE_TOKEN",
      },
    ],
  };
  expect((await runtime.execute(request)).status).toBe("unknown_completion");
  expect(resolutions).toBe(0);
  const allowed = {
    ...request,
    id: randomUUID(),
    authority: { mode: "external_write" as const, allowedIntegrationIds: ["test"] },
  };
  const result = await runtime.execute(allowed);
  expect(result.status).toBe("succeeded");
  expect(result.outputs).toEqual({ present: true });
  const logs = await Promise.all(
    (runtime.listLogs(allowed.id) as Array<{ blob_digest: string }>).map((row) =>
      runtime.readBlob(row.blob_digest),
    ),
  );
  expect(Buffer.concat(logs).toString()).toBe("before [REDACTED] after");
  expect(JSON.stringify(runtime.inspect(allowed.id))).not.toContain(secret);
  expect(resolutions).toBe(1);
});

for (const manager of ["npm", "bun", "python"] as const) {
  test.skipIf(process.env.WORKFLOW_LIVE_DEPENDENCIES !== "1")(
    `prepares and reuses real pinned ${manager} dependencies in a managed environment`,
    async () => {
      const { runtime, dataDir } = await fixture();
      const command = async (argv: string[]) => {
        const process = Bun.spawn(argv, {
          cwd: dataDir,
          stdout: "pipe",
          stderr: "pipe",
          env: {
            PATH: globalThis.process.env.PATH,
            HOME: dataDir,
            npm_config_userconfig: "/dev/null",
            npm_config_cache: join(dataDir, "npm-cache"),
            PIP_DISABLE_PIP_VERSION_CHECK: "1",
          },
        });
        const [code, stdout, stderr] = await Promise.all([
          process.exited,
          new Response(process.stdout).text(),
          new Response(process.stderr).text(),
        ]);
        if (code !== 0)
          throw new Error(`Dependency fixture preparation failed: ${stdout}\n${stderr}`);
      };
      let dependencies: WorkflowScriptEnvironment["dependencies"];
      let source: string;
      const kind = manager === "python" ? "python3" : manager === "npm" ? "node" : "bun";
      const executable = kind === "bun" ? process.execPath : Bun.which(kind)!;
      if (manager === "python") {
        await command([
          executable,
          "-m",
          "pip",
          "download",
          "--only-binary=:all:",
          "--no-deps",
          "--dest",
          dataDir,
          "packaging==25.0",
        ]);
        const wheel = (await readdir(dataDir)).find((name) => name.endsWith(".whl"))!;
        const hash = createHash("sha256")
          .update(await readFile(join(dataDir, wheel)))
          .digest("hex");
        dependencies = { kind: "python", requirements: `packaging==25.0 --hash=sha256:${hash}\n` };
        source = `import json,os\nfrom packaging.version import Version\nwith open(os.environ['WORKFLOW_OUTPUT_PATH'],'w') as f: json.dump({'value':str(Version('1.2.3'))},f)\n`;
      } else {
        const packageJson = JSON.stringify({
          name: "workflow-managed-dependency-acceptance",
          version: "1.0.0",
          private: true,
          dependencies: { "is-number": "7.0.0" },
        });
        await writeFile(join(dataDir, "package.json"), packageJson);
        await command(
          manager === "npm"
            ? [
                "npm",
                "install",
                "--package-lock-only",
                "--ignore-scripts",
                "--no-audit",
                "--no-fund",
              ]
            : [process.execPath, "install", "--lockfile-only", "--ignore-scripts"],
        );
        dependencies = {
          kind: "node",
          manager,
          packageJson,
          lockfile: await readFile(
            join(dataDir, manager === "npm" ? "package-lock.json" : "bun.lock"),
            "utf8",
          ),
        };
        source = `import isNumber from 'is-number'; import {writeFileSync} from 'node:fs'; writeFileSync(process.env.WORKFLOW_OUTPUT_PATH, JSON.stringify({value:isNumber('42')}));`;
      }
      const version = new TextDecoder()
        .decode(Bun.spawnSync([executable, "--version"]).stdout)
        .trim()
        .split("\n")[0]!;
      runtime.publishEnvironment({
        id: manager,
        version: 1,
        runtime: kind,
        execution: { kind: "host", executable, version },
        dependencies,
        network: "allow",
        timeoutMs: 10000,
        maxOutputBytes: 65536,
      });
      const environment = { id: manager, version: 1 };
      const first = await runtime.prepare(environment);
      const preparedAt = (await stat(join(first, "ready"))).mtimeMs;
      expect(await runtime.prepare(environment)).toBe(first);
      expect((await stat(join(first, "ready"))).mtimeMs).toBe(preparedAt);
      expect(first.startsWith(join(dataDir, "workflow-scripts", "environments"))).toBe(true);
      const script = await runtime.publish("use-dependency", source);
      expect(
        await runtime.execute({
          id: randomUUID(),
          attemptFence: randomUUID(),
          script,
          environment,
          inputs: {},
          authority: { mode: "read_only", allowedPaths: [], allowedIntegrationIds: [] },
        }),
      ).toMatchObject({
        status: "succeeded",
        outputs: { value: manager === "python" ? "1.2.3" : true },
      });
    },
    180000,
  );
}

const containerCases = [
  { kind: "bun", image: process.env.WORKFLOW_LIVE_BUN_IMAGE },
  { kind: "node", image: process.env.WORKFLOW_LIVE_NODE_IMAGE },
  { kind: "python3", image: process.env.WORKFLOW_LIVE_PYTHON_IMAGE },
  { kind: "bash", image: process.env.WORKFLOW_LIVE_SHELL_IMAGE },
  { kind: "sh", image: process.env.WORKFLOW_LIVE_SHELL_IMAGE },
] as const;
for (const { kind, image } of containerCases) {
  test.skipIf(!image)(
    `runs actual ${kind} in its pinned isolated container`,
    async () => {
      const { runtime } = await fixture(async (_execution, operation) => {
        expect(operation).toBe("context");
        return { value: 42 };
      });
      runtime.publishEnvironment({
        id: kind,
        version: 1,
        runtime: kind,
        execution: { kind: "container", image: image!, executable: kind, engine: "docker" },
        dependencies: { kind: "none" },
        network: "deny",
        timeoutMs: 20_000,
        maxOutputBytes: 64 * 1024,
      });
      const script = await runtime.publish("increment", programs[kind]);
      const result = await runtime.execute({
        id: randomUUID(),
        attemptFence: randomUUID(),
        script,
        environment: { id: kind, version: 1 },
        inputs: { value: 41 },
      });
      expect(result).toMatchObject({ status: "succeeded", outputs: { value: 42 } });
      const bridgeScript = await runtime.publish("bridge", bridgePrograms[kind]);
      expect(
        await runtime.execute({
          id: randomUUID(),
          attemptFence: randomUUID(),
          script: bridgeScript,
          environment: { id: kind, version: 1 },
          inputs: {},
        }),
      ).toMatchObject({ status: "succeeded", outputs: { value: 42 } });
    },
    180_000,
  );
}
