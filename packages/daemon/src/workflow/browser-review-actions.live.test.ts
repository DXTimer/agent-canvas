import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type WorkflowActionCapabilityDefinition,
  type WorkflowActionResult,
  type WorkflowExecutableDocument,
  type WorkflowExecutionRun,
  type WorkflowExecutionVersionSnapshot,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import {
  BROWSER_CAPTURE_CAPABILITY,
  type BrowserCaptureTargetV1,
} from "./browser-action-contracts";
import {
  createLocalBrowserArtifactVerifier,
  createLocalBrowserArtifactWriter,
} from "./browser-artifact-writer";
import { createBrowserActionRegistration } from "./browser-actions";
import { createPlaywrightBrowserCapturePort } from "./browser-capture-adapter";
import { createBrowserReviewActionRegistration } from "./browser-review-actions";
import {
  BROWSER_REVIEW_PACKAGE_CAPABILITY,
  type BrowserReviewPackageV2,
} from "./browser-review-action-contracts";
import { createWorkflowExecutionStore } from "./execution-store";
import { WORKFLOW_ACTION_CAPABILITIES, workflowCapabilityDigest } from "./execution-dependencies";
import type {
  PullRequestSnapshotV1,
  RepositoryVerificationV1,
  ReviewAnalysisV1,
} from "./review-action-contracts";
import { createWorkflowScheduler, type WorkflowActionRegistration } from "./scheduler";
import { createWorkflowStore } from "./store";

const live = process.env.AGENT_CANVAS_LIVE_BROWSER_REVIEW === "1";
const liveTest = live ? test : test.skip;
const chromeExecutablePath = process.env.AGENT_CANVAS_CHROME_EXECUTABLE;
const chromeTrustedRoot = process.env.AGENT_CANVAS_CHROME_TRUSTED_ROOT;
const ffmpegExecutablePath = process.env.AGENT_CANVAS_FFMPEG_EXECUTABLE;
const ffmpegTrustedRoot = process.env.AGENT_CANVAS_FFMPEG_TRUSTED_ROOT;
const outputDirectory = process.env.AGENT_CANVAS_BROWSER_REVIEW_OUTPUT_DIR;
const headA = process.env.AGENT_CANVAS_BROWSER_REVISION_A;
const headB = process.env.AGENT_CANVAS_BROWSER_REVISION_B;
const REPOSITORY_IDENTITY = "https://github.com/DXTimer/agent-canvas.git";

function sha256(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

function digest(value: unknown) {
  return sha256(canonicalWorkflowJson(value));
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("/usr/bin/git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function checkoutDocument(root: string, revision: string, port: number) {
  const readme = readFileSync(join(root, "README.md"));
  return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Agent Canvas ${revision}</title></head>
  <body>
    <main><h1 id="marker">Checked out revision ${revision}</h1><p id="source">README ${sha256(readme)}</p></main>
    <script src="/untrusted-subresource.js"></script>
    <script>
      fetch('/mutate', { method: 'POST' }).catch(() => undefined);
      fetch('http://203.0.113.1/blocked').catch(() => undefined);
      new WebSocket('ws://127.0.0.1:${port}/blocked').addEventListener('error', () => undefined);
    </script>
  </body>
</html>`;
}

function ports(schema: Record<string, unknown>) {
  const properties = schema.properties as Record<string, Record<string, unknown>>;
  const required = new Set(schema.required as string[]);
  return Object.entries(properties).map(([id, propertySchema]) => ({
    id,
    schema: propertySchema,
    required: required.has(id),
  }));
}

function capability(capabilityId: string, version: number) {
  const definition = WORKFLOW_ACTION_CAPABILITIES.find(
    (candidate) => candidate.capabilityId === capabilityId && candidate.version === version,
  );
  if (!definition) throw new Error(`Missing capability ${capabilityId}@${version}.`);
  return definition;
}

function fixtureVerificationCapability(): WorkflowActionCapabilityDefinition {
  return {
    ...capability("repository.verification", 1),
    effect: "read",
    profile: { requirement: "forbidden" },
  };
}

function actionStep(
  id: string,
  definition: WorkflowActionCapabilityDefinition,
  dependsOn: string[],
) {
  return {
    id,
    title: definition.title,
    kind: "action" as const,
    capability: { capabilityId: definition.capabilityId, version: definition.version },
    dependsOn,
    dependencyJoin: "all" as const,
    inputPorts: ports(definition.inputSchema),
    outputPorts: ports(definition.outputSchema),
  };
}

function workflowDocument(): WorkflowExecutableDocument {
  const snapshot = actionStep("snapshot", capability("pull_request.snapshot", 1), []);
  const browser = actionStep("browser", BROWSER_CAPTURE_CAPABILITY, []);
  const verification = actionStep("verification", fixtureVerificationCapability(), ["snapshot"]);
  const render = actionStep("render", BROWSER_REVIEW_PACKAGE_CAPABILITY, [
    "snapshot",
    "browser",
    "verification",
    "analysis",
    "release",
  ]);
  const analysisSchema = (
    BROWSER_REVIEW_PACKAGE_CAPABILITY.inputSchema.properties as Record<
      string,
      Record<string, unknown>
    >
  ).analysis!;
  return {
    documentSchemaVersion: 2,
    title: "Browser evidence review acceptance",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [
      { id: "integrationId", schema: { type: "string" }, required: true },
      { id: "repositoryId", schema: { type: "string" }, required: true },
      { id: "pullRequestNumber", schema: { type: "integer" }, required: true },
      { id: "expectedHeadSha", schema: { type: "string" }, required: true },
      { id: "targetId", schema: { type: "string" }, required: true },
      { id: "captureVideo", schema: { type: "boolean" }, required: true },
    ],
    outputs: [
      {
        id: "reviewPackage",
        schema: (
          BROWSER_REVIEW_PACKAGE_CAPABILITY.outputSchema.properties as Record<
            string,
            Record<string, unknown>
          >
        ).reviewPackage!,
        required: true,
      },
    ],
    steps: [
      snapshot,
      browser,
      verification,
      {
        id: "analysis",
        title: "Analyze exact head",
        kind: "agent",
        objective: "Return the supplied fixture analysis for this exact context revision.",
        dependsOn: ["snapshot"],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [{ id: "analysis", schema: analysisSchema, required: true }],
        execution: {
          profileId: "default",
          context: { kind: "run_default" },
          capabilityReferences: [],
          skillReferences: [],
          mcpReferences: [],
          authority: { mode: "read_only" },
          limits: {},
          resultContract: { acceptance: "accept_valid_report" },
        },
      },
      {
        id: "release",
        title: "Release renderer",
        kind: "decision",
        question: "Render with the evidence captured for this run?",
        dependsOn: ["browser", "verification", "analysis"],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
        inputSchema: { type: "object", additionalProperties: false },
        outcomes: [
          { id: "render", label: "Render", response: "approve", runOutcome: "continue" },
          { id: "stop", label: "Stop", response: "deny", runOutcome: "fail" },
        ],
      },
      render,
    ],
    dataBindings: [
      ...["integrationId", "repositoryId", "pullRequestNumber", "expectedHeadSha"].map(
        (inputId) => ({
          id: `${inputId}-to-snapshot`,
          source: { kind: "workflow_input" as const, inputId },
          target: { kind: "step_input" as const, stepId: "snapshot", inputId },
        }),
      ),
      ...["targetId", "captureVideo"].map((inputId) => ({
        id: `${inputId}-to-browser`,
        source: { kind: "workflow_input" as const, inputId },
        target: { kind: "step_input" as const, stepId: "browser", inputId },
      })),
      {
        id: "snapshot-to-verification",
        source: { kind: "step_output", stepId: "snapshot", outputId: "snapshot" },
        target: { kind: "step_input", stepId: "verification", inputId: "snapshot" },
      },
      ...[
        ["snapshot", "snapshot", "snapshot"],
        ["verification", "verification", "verification"],
        ["browser", "browserEvidence", "browserEvidence"],
        ["analysis", "analysis", "analysis"],
      ].map(([stepId, outputId, inputId]) => ({
        id: `${stepId}-to-render`,
        source: { kind: "step_output" as const, stepId: stepId!, outputId: outputId! },
        target: { kind: "step_input" as const, stepId: "render", inputId: inputId! },
      })),
      {
        id: "review-package-output",
        source: { kind: "step_output", stepId: "render", outputId: "reviewPackage" },
        target: { kind: "workflow_output", outputId: "reviewPackage" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

function version(executable: WorkflowExecutableDocument): WorkflowExecutionVersionSnapshot {
  return {
    workflowId: "browser-review-acceptance",
    version: 1,
    digest: workflowExecutableDigest(executable),
    sourceDraftRevision: 1,
    executableSnapshot: canonicalWorkflowJson(executable),
    executable,
  };
}

function fixtureRegistration(
  definition: WorkflowActionCapabilityDefinition,
  execute: WorkflowActionRegistration["execute"],
): WorkflowActionRegistration {
  return {
    definition,
    resolve: async ({ request, runPurpose, evaluationMode }) => ({
      capability: { ...definition, digest: workflowCapabilityDigest(definition) },
      context: {
        hostId: "local",
        contextId: request.execution.contextId,
        contextRevisionId: request.execution.contextRevisionId,
      },
      runPurpose,
      evaluationMode,
    }),
    execute,
  };
}

function snapshotResult(inputs: Record<string, unknown>): WorkflowActionResult {
  const headSha = String(inputs.expectedHeadSha);
  const snapshot: PullRequestSnapshotV1 = {
    version: 1,
    integrationId: String(inputs.integrationId),
    repositoryId: String(inputs.repositoryId),
    repositoryIdentity: REPOSITORY_IDENTITY,
    pullRequestNumber: Number(inputs.pullRequestNumber),
    title: "Browser evidence acceptance fixture",
    url: "https://github.com/DXTimer/agent-canvas/pull/42",
    state: "open",
    draft: false,
    baseSha: "c".repeat(40),
    headSha,
    files: [],
    checks: [{ name: "fixture-verification", state: "passed", required: true }],
    filesComplete: true,
    checksComplete: true,
    observedAt: new Date().toISOString(),
    provenance: {
      adapterId: "local.acceptance.fixture",
      adapterVersion: 1,
      installationBindingId: "fixture-only",
    },
  };
  return { status: "succeeded", summary: `Fixture snapshot ${headSha}.`, outputs: { snapshot } };
}

function verificationResult(snapshot: PullRequestSnapshotV1): WorkflowActionResult {
  const verification: RepositoryVerificationV1 = {
    version: 1,
    profile: { id: "fixture.verify", version: 1, digest: "d".repeat(64) },
    repositoryIdentity: snapshot.repositoryIdentity,
    headSha: snapshot.headSha,
    observedCommandVersion: "fixture-only",
    argvDigest: "e".repeat(64),
    sandbox: {
      kind: "macos_sandbox_exec",
      digest: "1".repeat(64),
      networkDenied: true,
      userFilesIsolated: true,
    },
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    exitCode: 0,
    timedOut: false,
    outputLimitExceeded: false,
    passed: true,
    complete: true,
    stdout: { bytes: 0, digest: sha256(""), truncated: false, tail: "" },
    stderr: { bytes: 0, digest: sha256(""), truncated: false, tail: "" },
  };
  return {
    status: "succeeded",
    summary: `Fixture verification ${snapshot.headSha}.`,
    outputs: { verification },
  };
}

function analysis(headSha: string): ReviewAnalysisV1 {
  return {
    version: 1,
    repositoryIdentity: REPOSITORY_IDENTITY,
    headSha,
    summary: "Fixture analysis; only browser capture is provider-backed in this acceptance.",
    browserEvidenceRequired: true,
    findings: [],
  };
}

async function completeAgent(
  scheduler: ReturnType<typeof createWorkflowScheduler>,
  runs: ReturnType<typeof createWorkflowExecutionStore>,
  runId: string,
  headSha: string,
) {
  const run = runs.getRun(runId)!;
  const attempt = run.attempts.find((candidate) => candidate.stepId === "analysis")!;
  const result = {
    version: 1 as const,
    status: "succeeded" as const,
    summary: "Fixture analysis completed.",
    outputs: { analysis: analysis(headSha) },
  };
  await scheduler.reportAgentOutcome({
    executionId: attempt.executorId!,
    runId,
    stepId: "analysis",
    attempt: attempt.attempt,
    attemptFence: attempt.attemptFence!,
    effectId: attempt.effectId,
    resultDigest: digest(result),
    outcome: "succeeded",
    result,
    observedAt: new Date().toISOString(),
  });
}

function packageFor(run: WorkflowExecutionRun) {
  const rendered = run.steps.find((step) => step.stepId === "render")?.outputs.reviewPackage;
  if (!rendered) throw new Error(`Run ${run.id} did not persist a rendered review package.`);
  return rendered as BrowserReviewPackageV2;
}

liveTest(
  "persists real browser evidence, blocks stale checkout evidence, and accepts a fresh head",
  async () => {
    if (
      !chromeExecutablePath ||
      !chromeTrustedRoot ||
      !ffmpegExecutablePath ||
      !ffmpegTrustedRoot ||
      !outputDirectory ||
      !headA ||
      !headB
    ) {
      throw new Error(
        "Live browser review requires browser paths, output directory, and two heads.",
      );
    }
    mkdirSync(outputDirectory, { recursive: true, mode: 0o700 });
    const workspace = mkdtempSync(join(tmpdir(), "browser-review-checkout-"));
    const checkout = join(workspace, "checkout");
    let server: ReturnType<typeof Bun.serve> | undefined;
    const documents = new Map<string, string>();
    let mutationCount = 0;
    let subresourceRequestCount = 0;
    try {
      execFileSync("/usr/bin/git", ["clone", "--local", "--no-checkout", process.cwd(), checkout], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      git(checkout, "checkout", "--detach", headA);
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const url = new URL(request.url);
          if (url.pathname === "/mutate" && request.method === "POST") {
            mutationCount += 1;
            return new Response("mutated");
          }
          if (url.pathname === "/untrusted-subresource.js") {
            subresourceRequestCount += 1;
            return new Response("document.body.dataset.untrusted = 'true'", {
              headers: { "content-type": "text/javascript" },
            });
          }
          const revision = url.pathname.slice(1);
          const document = documents.get(revision);
          return document
            ? new Response(document, { headers: { "content-type": "text/html; charset=utf-8" } })
            : new Response("not found", { status: 404 });
        },
      });
      const refreshDocument = () => {
        const revision = git(checkout, "rev-parse", "HEAD");
        const port = server?.port;
        if (!port) throw new Error("Acceptance loopback fixture did not bind a port.");
        documents.set(revision, checkoutDocument(checkout, revision, port));
        return revision;
      };
      let currentRevision = refreshDocument();
      const repositoryPort = {
        resolve: async ({
          contextId,
          contextRevisionId,
        }: {
          contextId: string;
          contextRevisionId?: string;
        }) => {
          const observed = git(checkout, "rev-parse", "HEAD");
          if (contextId !== "acceptance-checkout") throw new Error("Unknown acceptance context.");
          if (contextRevisionId && contextRevisionId !== observed) {
            throw new Error(`Acceptance checkout is not at ${contextRevisionId}.`);
          }
          return {
            hostId: "local",
            contextId,
            contextRevisionId: observed,
            rootPath: checkout,
            repositoryIdentity: REPOSITORY_IDENTITY,
            headSha: observed,
            clean: git(checkout, "status", "--porcelain").length === 0,
          };
        },
        hasCommit: async (_context: unknown, sha: string) => {
          try {
            git(checkout, "cat-file", "-e", `${sha}^{commit}`);
            return true;
          } catch {
            return false;
          }
        },
      };
      const browserTargets = {
        resolve: async (input: {
          targetId: string;
          contextId: string;
          contextRevisionId: string;
        }) => {
          const observed = git(checkout, "rev-parse", "HEAD");
          const document = documents.get(input.contextRevisionId);
          if (
            input.targetId !== "checked-out-preview" ||
            input.contextId !== "acceptance-checkout" ||
            input.contextRevisionId !== observed ||
            !document
          ) {
            throw new Error("Trusted acceptance browser target is not at the requested checkout.");
          }
          return {
            bindingId: input.targetId,
            contextId: input.contextId,
            contextRevisionId: input.contextRevisionId,
            url: `http://127.0.0.1:${server!.port}/${input.contextRevisionId}`,
            marker: { selector: "#marker", expectedText: input.contextRevisionId },
            sourceDigest: sha256(document),
          } satisfies BrowserCaptureTargetV1;
        },
      };
      const databasePath = join(outputDirectory, "browser-review-acceptance.sqlite");
      if (existsSync(databasePath)) rmSync(databasePath);
      const db = new Database(databasePath, { create: true });
      initializeDaemonDatabase(db);
      const definitions = createWorkflowStore({ db, now: () => new Date().toISOString() });
      const runs = createWorkflowExecutionStore({
        db,
        now: () => new Date().toISOString(),
        newId: randomUUID,
      });
      const artifactRoot = join(outputDirectory, "artifacts");
      const browser = createBrowserActionRegistration({
        contexts: repositoryPort,
        targets: browserTargets,
        capture: createPlaywrightBrowserCapturePort({
          chromeExecutablePath,
          ffmpegExecutablePath,
          trustedExecutableRoots: [chromeTrustedRoot, ffmpegTrustedRoot],
        }),
        artifacts: createLocalBrowserArtifactWriter(artifactRoot),
      });
      const renderer = createBrowserReviewActionRegistration({
        repositories: repositoryPort,
        executions: runs,
        artifacts: createLocalBrowserArtifactVerifier(artifactRoot),
      });
      const snapshotDefinition = capability("pull_request.snapshot", 1);
      const verificationDefinition = fixtureVerificationCapability();
      expect(capability("browser.capture", 1)).toEqual(BROWSER_CAPTURE_CAPABILITY);
      expect(capability("review_package.render", 2)).toEqual(BROWSER_REVIEW_PACKAGE_CAPABILITY);
      const agentExecutions = new Map<string, { id: string }>();
      const scheduler = createWorkflowScheduler({
        definitions,
        runs,
        outbox: definitions,
        actions: [
          fixtureRegistration(snapshotDefinition, async ({ inputs }) => snapshotResult(inputs)),
          fixtureRegistration(verificationDefinition, async ({ inputs }) =>
            verificationResult((inputs as { snapshot: PullRequestSnapshotV1 }).snapshot),
          ),
          browser,
          renderer,
        ],
        installedActionCapabilities: [
          ...WORKFLOW_ACTION_CAPABILITIES.map((definition) =>
            definition.capabilityId === "repository.verification"
              ? verificationDefinition
              : definition,
          ),
        ],
        resolveAgentExecution: async ({ request, step }) => ({
          hostId: "local",
          contextId: request.execution.contextId,
          contextRevisionId: request.execution.contextRevisionId,
          runtimeAdapter: "codex-cli",
          providerInstanceId: request.execution.providerInstanceId,
          providerTransport: "codex-app-server",
          providerConfigDigest: sha256("fixture-provider-config"),
          runtimeMode: "approval-required",
          profileId: step.execution.profileId,
          capabilityReferences: [],
          skillReferences: [],
          mcpReferences: [],
          authority: step.execution.authority,
          limits: step.execution.limits,
        }),
        dispatchAgent: async (request) => {
          const record = {
            id: `agent-${request.effect.runId}`,
            effectId: request.effect.id,
            runId: request.effect.runId,
            stepId: request.stepId,
            attempt: request.attempt,
            attemptFence: `agent-fence-${request.effect.id}`,
            state: "running" as const,
            request,
            execution: request.execution,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          agentExecutions.set(request.effect.id, record);
          return record;
        },
        findAgentExecution: (effectId) => agentExecutions.get(effectId) as never,
        now: () => new Date().toISOString(),
        newId: randomUUID,
        ownerId: "browser-review-live",
      });
      const executable = workflowDocument();
      const snapshotVersion = version(executable);
      const runAt = async (revision: string, advanceBeforeRender = false) => {
        const started = await scheduler.startSnapshot(
          {
            workflowId: snapshotVersion.workflowId,
            inputs: {
              integrationId: "fixture-github",
              repositoryId: "DXTimer/agent-canvas",
              pullRequestNumber: 42,
              expectedHeadSha: revision,
              targetId: "checked-out-preview",
              captureVideo: true,
            },
            execution: {
              contextId: "acceptance-checkout",
              contextRevisionId: revision,
              providerInstanceId: "fixture-agent-provider",
              runtimeMode: "approval-required",
            },
          },
          { kind: "human", id: "acceptance" },
          snapshotVersion,
          randomUUID(),
          { runPurpose: "evaluation", evaluationMode: "real_provider" },
        );
        await completeAgent(scheduler, runs, started.id, revision);
        const waiting = runs.getRun(started.id)!;
        expect(waiting.status).toBe("waiting_human");
        if (advanceBeforeRender) {
          git(checkout, "checkout", "--detach", headB);
          currentRevision = refreshDocument();
        }
        const decision = waiting.decisions.find((candidate) => candidate.stepId === "release")!;
        await scheduler.respondDecision({
          runId: started.id,
          decisionId: decision.id,
          outcomeId: "render",
          response: {},
          actor: { kind: "human", id: "acceptance" },
        });
        return runs.getRun(started.id)!;
      };

      const acceptedA = await runAt(currentRevision);
      const staleA = await runAt(currentRevision, true);
      expect(currentRevision).toBe(headB);
      const acceptedB = await runAt(currentRevision);
      const packageA = packageFor(acceptedA);
      const stalePackage = packageFor(staleA);
      const packageB = packageFor(acceptedB);
      expect(packageA.readyForHumanDecision).toBe(true);
      expect(stalePackage).toMatchObject({
        readyForHumanDecision: false,
        blockers: ["Required browser evidence is stale for the current context revision."],
      });
      expect(packageB.readyForHumanDecision).toBe(true);
      expect(
        staleA.artifacts
          .filter(
            (artifact) =>
              artifact.stepId === "browser" &&
              (artifact.kind === "screenshot" || artifact.kind === "video"),
          )
          .map((artifact) => ({
            kind: artifact.kind,
            digest: artifact.digest,
            applicability: artifact.applicability,
          }))
          .sort((left, right) => left.kind.localeCompare(right.kind)),
      ).toEqual(
        [packageA.browserEvidence.screenshot, packageA.browserEvidence.video]
          .filter((artifact) => artifact !== undefined)
          .map((artifact) => ({
            kind: artifact.kind,
            digest: artifact.digest,
            applicability: packageA.browserEvidence.applicability,
          }))
          .sort((left, right) => left.kind.localeCompare(right.kind)),
      );
      expect(packageB.browserEvidence.screenshot.digest).not.toBe(
        packageA.browserEvidence.screenshot.digest,
      );
      expect(packageB.browserEvidence.video?.digest).not.toBe(
        packageA.browserEvidence.video?.digest,
      );
      expect(packageB.browserEvidence.applicability.revisionId).toBe(headB);
      expect(runs.getRun(acceptedA.id)?.artifacts).toHaveLength(acceptedA.artifacts.length);
      expect(mutationCount).toBe(0);
      expect(subresourceRequestCount).toBe(0);
      const summary = {
        version: 1,
        browserProvider: "Google Chrome for Testing via staged playwright-core",
        nonBrowserEvidence: "fixture-only; not provider acceptance",
        checkout,
        databasePath,
        headA,
        headB,
        runs: {
          acceptedA: {
            id: acceptedA.id,
            ready: packageA.readyForHumanDecision,
            browserEvidence: packageA.browserEvidence,
          },
          staleA: {
            id: staleA.id,
            ready: stalePackage.readyForHumanDecision,
            blockers: stalePackage.blockers,
            retainedArtifacts: staleA.artifacts.filter((artifact) => artifact.stepId === "browser"),
          },
          acceptedB: {
            id: acceptedB.id,
            ready: packageB.readyForHumanDecision,
            browserEvidence: packageB.browserEvidence,
          },
        },
        mutationCount,
        subresourceRequestCount,
      };
      writeFileSync(
        join(outputDirectory, "browser-review-acceptance.json"),
        `${canonicalWorkflowJson(summary)}\n`,
        {
          mode: 0o600,
        },
      );
      db.close();
    } finally {
      await server?.stop(true);
      rmSync(workspace, { recursive: true, force: true });
    }
  },
  180_000,
);
