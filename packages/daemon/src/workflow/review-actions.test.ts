import { homedir as userHome } from "node:os";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type StartWorkflowExecutionRequest,
  type WorkflowActionCapabilityDefinition,
  type WorkflowExecutionVersionSnapshot,
  type WorkflowResolvedExecutionSnapshot,
} from "@agent-canvas/shared";
import { migrateWorkflowResolvedActionExecutions } from "../db/schema-migrations";
import { WORKFLOW_ACTION_CAPABILITIES, WORKFLOW_CAPABILITIES } from "./execution-dependencies";
import {
  createReviewActionRegistrations,
  buildVerificationSandboxProfile,
  executeVerificationSandboxProcess,
  type ReviewActionDependencies,
  type TrustedRepositoryActionContext,
} from "./review-actions";
import type {
  PullRequestSnapshotV1,
  RepositoryVerificationV1,
  ReviewAnalysisV1,
} from "./review-action-contracts";

const BASE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);
const REPOSITORY_IDENTITY = "https://github.com/DXTimer/agent-canvas.git";
const PINNED_BUN = `${userHome()}/.codex/workflow-runtimes/bun/1.3.9/bun-darwin-aarch64/bun`;
const REQUEST: StartWorkflowExecutionRequest = {
  workflowId: "review-workflow",
  inputs: {},
  execution: {
    contextId: "context-1",
    contextRevisionId: "revision-1",
    providerInstanceId: "provider-1",
    runtimeMode: "approval-required",
  },
};
const CONTEXT: TrustedRepositoryActionContext = {
  hostId: "local",
  contextId: "context-1",
  contextRevisionId: "revision-1",
  rootPath: "/trusted/worktree",
  repositoryIdentity: REPOSITORY_IDENTITY,
  headSha: HEAD_SHA,
  clean: true,
};
const SNAPSHOT: PullRequestSnapshotV1 = {
  version: 1,
  integrationId: "github-1",
  repositoryId: "DXTimer/agent-canvas",
  repositoryIdentity: REPOSITORY_IDENTITY,
  pullRequestNumber: 42,
  title: "Registered review actions",
  url: "https://github.com/DXTimer/agent-canvas/pull/42",
  state: "open",
  draft: false,
  baseSha: BASE_SHA,
  headSha: HEAD_SHA,
  files: [
    {
      path: "packages/daemon/src/workflow/review-actions.ts",
      status: "added",
      additions: 10,
      deletions: 0,
    },
  ],
  checks: [{ name: "verify", state: "passed", required: true }],
  filesComplete: true,
  checksComplete: true,
  observedAt: "2026-09-09T10:00:00.000Z",
  provenance: {
    adapterId: "github.pull-request.snapshot",
    adapterVersion: 1,
    installationBindingId: "binding-1",
  },
};

function ports(schema: Record<string, unknown>) {
  const properties = schema.properties as Record<string, Record<string, unknown>>;
  const required = new Set(schema.required as string[]);
  return Object.entries(properties).map(([id, propertySchema]) => ({
    id,
    schema: propertySchema,
    required: required.has(id),
  }));
}

function versionFor(definition: WorkflowActionCapabilityDefinition, profile = false) {
  const includesAnalysis = definition.capabilityId === "review_package.render";
  const analysisStep = {
    id: "analysis-agent",
    title: "Analyze",
    kind: "agent" as const,
    objective: "Review the exact pull request head",
    dependsOn: [] as string[],
    dependencyJoin: "all" as const,
    inputPorts: [],
    outputPorts: [
      {
        id: "analysis",
        schema: (definition.inputSchema.properties as Record<string, Record<string, unknown>>)
          .analysis,
        required: true,
      },
    ],
    execution: {
      profileId: "default",
      context: { kind: "run_default" as const },
      capabilityReferences: [],
      skillReferences: [],
      mcpReferences: [],
      authority: { mode: "read_only" as const },
      limits: {},
      resultContract: { acceptance: "accept_valid_report" as const },
    },
  };
  const step = {
    id: "action-1",
    title: definition.title,
    kind: "action" as const,
    capability: { capabilityId: definition.capabilityId, version: definition.version },
    ...(profile ? { profile: { id: "agent-canvas.verify-workflow", version: 1 } } : {}),
    dependsOn: [] as string[],
    dependencyJoin: "all" as const,
    inputPorts: ports(definition.inputSchema),
    outputPorts: ports(definition.outputSchema),
  };
  const executable = {
    documentSchemaVersion: 2 as const,
    title: "Review",
    triggers: [{ id: "manual", kind: "manual" as const }],
    inputs: [],
    outputs: [],
    steps: [...(includesAnalysis ? [analysisStep] : []), step],
    dataBindings: includesAnalysis
      ? [
          {
            id: "analysis-to-package",
            source: { kind: "step_output" as const, stepId: analysisStep.id, outputId: "analysis" },
            target: { kind: "step_input" as const, stepId: step.id, inputId: "analysis" },
          },
        ]
      : [],
    policies: { failureMode: "fail_fast" as const },
  };
  return {
    step,
    version: {
      workflowId: "review-workflow",
      version: 1,
      digest: workflowExecutableDigest(executable),
      sourceDraftRevision: 1,
      executableSnapshot: canonicalWorkflowJson(executable),
      executable,
    } satisfies WorkflowExecutionVersionSnapshot,
  };
}

function analysisExecution(headSha = HEAD_SHA): WorkflowResolvedExecutionSnapshot {
  return {
    hostId: "local",
    contextId: CONTEXT.contextId,
    contextRevisionId: headSha,
    runtimeAdapter: "codex-cli",
    providerInstanceId: "provider-1",
    providerTransport: "codex-app-server",
    providerConfigDigest: "provider-digest",
    runtimeMode: "approval-required",
    profileId: "default",
    capabilityReferences: [],
    skillReferences: [],
    mcpReferences: [],
    authority: { mode: "read_only" },
    limits: {},
  };
}

function processExists(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function expectProcessGone(pid: number) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!processExists(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(processExists(pid)).toBe(false);
}

function dependencies(snapshot = SNAPSHOT): ReviewActionDependencies {
  return {
    repositories: {
      resolve: async () => CONTEXT,
      hasCommit: async (_context, sha) => sha === BASE_SHA || sha === HEAD_SHA,
    },
    pullRequests: { snapshot: async () => snapshot },
    verificationExecutablePath: "/bin/echo",
    now: () => "2026-09-09T10:01:00.000Z",
  };
}

async function resolvedFor(
  registrations: ReturnType<typeof createReviewActionRegistrations>,
  capabilityId: string,
) {
  const registration = registrations.find(
    (candidate) => candidate.definition.capabilityId === capabilityId,
  )!;
  const fixture = versionFor(registration.definition);
  const resolvedAction = await registration.resolve({
    request: REQUEST,
    step: fixture.step,
    version: fixture.version,
    runPurpose: "manual",
  });
  return { registration, fixture, resolvedAction };
}

describe("registered workflow review actions", () => {
  test("publishes agent and action definitions from one installed registry", () => {
    expect(
      WORKFLOW_CAPABILITIES.map((entry) => `${entry.kind}:${entry.definition.capabilityId}`),
    ).toEqual([
      "agent:workspace.read",
      "agent:workspace.read",
      "agent:workspace.execute",
      "action:pull_request.snapshot",
      "action:repository.verification",
      "action:review_package.render",
      "action:browser.capture",
      "action:review_package.render",
    ]);
    expect(
      WORKFLOW_ACTION_CAPABILITIES.every((definition) => definition.retry.maxAttempts === 1),
    ).toBe(true);
  });

  test("resolves and corroborates a current authenticated pull request snapshot", async () => {
    const registrations = createReviewActionRegistrations(dependencies());
    const { registration, fixture, resolvedAction } = await resolvedFor(
      registrations,
      "pull_request.snapshot",
    );
    const result = await registration.execute({
      runId: "run-1",
      stepId: fixture.step.id,
      attempt: 1,
      attemptFence: "fence-1",
      inputs: {
        integrationId: SNAPSHOT.integrationId,
        repositoryId: SNAPSHOT.repositoryId,
        pullRequestNumber: SNAPSHOT.pullRequestNumber,
      },
      version: fixture.version,
      resolvedAction,
      sourceExecutions: {},
    });
    expect(result.status).toBe("succeeded");
    expect(result.outputs).toEqual({ snapshot: SNAPSHOT });
    expect(result.evidence?.[0]?.value).toMatchObject({ provenance: SNAPSHOT.provenance });
  });

  test("rejects a provider snapshot whose current head differs from an optional bound head", async () => {
    const registrations = createReviewActionRegistrations(dependencies());
    const { registration, fixture, resolvedAction } = await resolvedFor(
      registrations,
      "pull_request.snapshot",
    );
    expect(
      registration.execute({
        runId: "run-1",
        stepId: fixture.step.id,
        attempt: 1,
        attemptFence: "fence-1",
        inputs: {
          integrationId: SNAPSHOT.integrationId,
          repositoryId: SNAPSHOT.repositoryId,
          pullRequestNumber: SNAPSHOT.pullRequestNumber,
          expectedHeadSha: "c".repeat(40),
        },
        version: fixture.version,
        resolvedAction,
        sourceExecutions: {},
      }),
    ).rejects.toThrow("does not match the bound request identity");
  });

  test.skipIf(process.platform !== "darwin")(
    "fails closed when a verification profile executable is not the pinned binary",
    async () => {
      const registrations = createReviewActionRegistrations(dependencies());
      const registration = registrations.find(
        (candidate) => candidate.definition.capabilityId === "repository.verification",
      )!;
      const fixture = versionFor(registration.definition, true);
      expect(
        registration.resolve({
          request: REQUEST,
          step: fixture.step,
          version: fixture.version,
          runPurpose: "manual",
        }),
      ).rejects.toThrow(/requires bun 1\.3\.9|does not match the installed profile digest/u);
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "authenticates substituted executable bytes before invoking their version probe",
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "agent-canvas-substituted-runtime-"));
      const marker = join(directory, "invoked");
      const executable = join(directory, "bun");
      writeFileSync(executable, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\necho 1.3.9\n`);
      chmodSync(executable, 0o755);
      try {
        const registrations = createReviewActionRegistrations({
          ...dependencies(),
          verificationExecutablePath: executable,
        });
        const registration = registrations.find(
          (candidate) => candidate.definition.capabilityId === "repository.verification",
        )!;
        const fixture = versionFor(registration.definition, true);
        await expect(
          registration.resolve({
            request: REQUEST,
            step: fixture.step,
            version: fixture.version,
            runPurpose: "manual",
          }),
        ).rejects.toThrow("does not match the installed profile digest");
        expect(existsSync(marker)).toBe(false);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "macOS verification sandbox denies sibling and symlink reads, worktree writes, and loopback network",
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "agent-canvas-sandbox-test-"));
      const rootPath = join(directory, "worktree");
      const ephemeralHome = join(directory, "ephemeral-home");
      const sibling = join(directory, "credential.txt");
      mkdirSync(rootPath);
      mkdirSync(ephemeralHome);
      writeFileSync(
        join(rootPath, "package.json"),
        JSON.stringify({ scripts: { "sandbox-cwd": "echo cwd-resolved" } }),
      );
      writeFileSync(sibling, "must-not-be-readable");
      symlinkSync(sibling, join(rootPath, "escape"));
      const profile = buildVerificationSandboxProfile({
        rootPath,
        executablePath: "/bin/sh",
        ephemeralHome,
      });
      const sandboxed = (script: string) =>
        spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", script], {
          cwd: rootPath,
          env: { PATH: "/usr/bin:/bin", HOME: ephemeralHome, TMPDIR: ephemeralHome },
          encoding: "utf8",
        });
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("listener unavailable");
        expect(spawnSync("/usr/bin/nc", ["-z", "127.0.0.1", String(address.port)]).status).toBe(0);
        expect(sandboxed("cat ../credential.txt").status).not.toBe(0);
        expect(sandboxed("cat escape").status).not.toBe(0);
        expect(sandboxed("touch worktree-write").status).not.toBe(0);
        expect(existsSync(join(rootPath, "worktree-write"))).toBe(false);
        expect(sandboxed('touch "$HOME/allowed"').status).toBe(0);
        expect(existsSync(join(ephemeralHome, "allowed"))).toBe(true);
        expect(sandboxed(`/usr/bin/nc -z 127.0.0.1 ${address.port}`).status).not.toBe(0);
        const bunProfile = buildVerificationSandboxProfile({
          rootPath,
          executablePath: process.execPath,
          ephemeralHome,
        });
        const bunRun = spawnSync(
          "/usr/bin/sandbox-exec",
          ["-p", bunProfile, process.execPath, "run", "sandbox-cwd"],
          {
            cwd: rootPath,
            env: { PATH: "/usr/bin:/bin", HOME: ephemeralHome, TMPDIR: ephemeralHome },
            encoding: "utf8",
          },
        );
        expect(bunRun.status).toBe(0);
        expect(bunRun.stdout).toContain("cwd-resolved");
      } finally {
        server.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "sandbox runner kills detached descendants after successful parent exit and timeout",
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "agent-canvas-process-group-test-"));
      const rootPath = join(directory, "worktree");
      const ephemeralHome = join(directory, "ephemeral-home");
      mkdirSync(rootPath);
      mkdirSync(ephemeralHome);
      const sandboxProfile = buildVerificationSandboxProfile({
        rootPath,
        executablePath: "/bin/sh",
        ephemeralHome,
      });
      const execute = (script: string, timeoutMs: number) =>
        executeVerificationSandboxProcess({
          executablePath: "/bin/sh",
          argv: ["-c", script],
          cwd: rootPath,
          ephemeralHome,
          sandboxProfile,
          timeoutMs,
          maxStdoutBytes: 64 * 1_024,
          maxStderrBytes: 64 * 1_024,
        });
      try {
        const successful = await execute(
          'sleep 60 </dev/null >/dev/null 2>&1 & echo "CHILD_PID=$!"',
          5_000,
        );
        expect(successful.completed.code).toBe(0);
        const successfulPid = Number(successful.stdout.tail.match(/CHILD_PID=(\d+)/u)?.[1]);
        expect(successfulPid).toBeGreaterThan(0);
        await expectProcessGone(successfulPid);

        const timedOut = await execute(
          `trap '' TERM; (trap '' TERM; sleep 60) & echo "CHILD_PID=$!"; wait`,
          100,
        );
        expect(timedOut.timedOut).toBe(true);
        const timedOutPid = Number(timedOut.stdout.tail.match(/CHILD_PID=(\d+)/u)?.[1]);
        expect(timedOutPid).toBeGreaterThan(0);
        await expectProcessGone(timedOutPid);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    10_000,
  );

  test.skipIf(!existsSync(PINNED_BUN))(
    "resolves the genuine pinned Bun 1.3.9 runtime by version and executable digest",
    async () => {
      const registrations = createReviewActionRegistrations({
        ...dependencies(),
        verificationExecutablePath: PINNED_BUN,
      });
      const registration = registrations.find(
        (candidate) => candidate.definition.capabilityId === "repository.verification",
      )!;
      const fixture = versionFor(registration.definition, true);
      const resolved = await registration.resolve({
        request: REQUEST,
        step: fixture.step,
        version: fixture.version,
        runPurpose: "manual",
      });
      expect(resolved.profile).toMatchObject({
        executablePath: PINNED_BUN,
        executableDigest: "cec3f87f0e17c12a294c75216bc7a08088e13b0be46623f65d5802ac56276bb1",
        observedCommandVersion: "1.3.9",
      });
    },
  );

  test("renders deterministically and refuses readiness for incomplete or missing evidence", async () => {
    const registrations = createReviewActionRegistrations(dependencies());
    const { registration, fixture, resolvedAction } = await resolvedFor(
      registrations,
      "review_package.render",
    );
    const verification: RepositoryVerificationV1 = {
      version: 1,
      profile: { id: "agent-canvas.verify-workflow", version: 1, digest: "d".repeat(64) },
      repositoryIdentity: REPOSITORY_IDENTITY,
      headSha: HEAD_SHA,
      observedCommandVersion: "1.3.9",
      argvDigest: "e".repeat(64),
      sandbox: {
        kind: "macos_sandbox_exec",
        digest: "1".repeat(64),
        networkDenied: true,
        userFilesIsolated: true,
      },
      startedAt: "2026-09-09T10:00:00.000Z",
      completedAt: "2026-09-09T10:01:00.000Z",
      exitCode: 0,
      timedOut: false,
      outputLimitExceeded: false,
      passed: true,
      complete: true,
      stdout: { bytes: 2, digest: "f".repeat(64), truncated: false, tail: "ok" },
      stderr: { bytes: 0, digest: "0".repeat(64), truncated: false, tail: "" },
    };
    const analysis: ReviewAnalysisV1 = {
      version: 1,
      repositoryIdentity: REPOSITORY_IDENTITY,
      headSha: HEAD_SHA,
      summary: "One medium finding.",
      browserEvidenceRequired: true,
      findings: [
        { id: "z", severity: "low", title: "Later", body: "Later finding" },
        { id: "a", severity: "high", title: "First", body: "First finding" },
      ],
    };
    const incompleteSnapshot = { ...SNAPSHOT, checksComplete: false };
    const run = () =>
      registration.execute({
        runId: "run-1",
        stepId: fixture.step.id,
        attempt: 1,
        attemptFence: "fence-1",
        inputs: { snapshot: incompleteSnapshot, verification, analysis },
        version: fixture.version,
        resolvedAction,
        sourceExecutions: { "analysis-agent": analysisExecution() },
      });
    const first = await run();
    const second = await run();
    expect(first.outputs).toEqual(second.outputs);
    expect(first.outputs.reviewPackage).toMatchObject({
      readyForHumanDecision: false,
      blockers: [
        "Pull request check enumeration is incomplete.",
        "Required browser evidence is missing; no registered browser evidence receipt was supplied.",
      ],
      findings: [{ id: "a" }, { id: "z" }],
    });
    const crossedHead = "c".repeat(40);
    await expect(
      registration.execute({
        runId: "run-crossed-receipt",
        stepId: fixture.step.id,
        attempt: 1,
        attemptFence: "fence-crossed-receipt",
        inputs: {
          snapshot: incompleteSnapshot,
          verification,
          analysis: { ...analysis, headSha: crossedHead },
        },
        version: fixture.version,
        resolvedAction,
        sourceExecutions: { "analysis-agent": analysisExecution(crossedHead) },
      }),
    ).rejects.toThrow("different repositories or heads");
    await expect(
      registration.execute({
        runId: "run-stale-agent",
        stepId: fixture.step.id,
        attempt: 1,
        attemptFence: "fence-stale-agent",
        inputs: { snapshot: incompleteSnapshot, verification, analysis },
        version: fixture.version,
        resolvedAction,
        sourceExecutions: { "analysis-agent": analysisExecution(crossedHead) },
      }),
    ).rejects.toThrow("does not match its trusted source-agent execution");
  });

  test("adds the separately reserved resolved-action snapshot column idempotently", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE workflow_execution_runs (id TEXT PRIMARY KEY)");
    migrateWorkflowResolvedActionExecutions(db);
    migrateWorkflowResolvedActionExecutions(db);
    const columns = db.prepare("PRAGMA table_info(workflow_execution_runs)").all() as Array<{
      name: string;
    }>;
    expect(columns.map((column) => column.name)).toContain("resolved_action_executions_json");
    db.exec("INSERT INTO workflow_execution_runs (id) VALUES ('run-1')");
    expect(
      db
        .prepare("SELECT resolved_action_executions_json AS value FROM workflow_execution_runs")
        .get(),
    ).toEqual({ value: "{}" });
    db.close();
  });
});
