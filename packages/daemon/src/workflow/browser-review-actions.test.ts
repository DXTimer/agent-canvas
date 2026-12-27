import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  canonicalWorkflowJson,
  type WorkflowActionCapabilityDefinition,
  type WorkflowExecutionArtifact,
  type WorkflowExecutionRun,
  type WorkflowResolvedActionSnapshot,
} from "@agent-canvas/shared";
import {
  BROWSER_CAPTURE_CAPABILITY,
  type BrowserEvidenceReceiptV1,
  type BrowserResolvedActionSnapshotV1,
} from "./browser-action-contracts";
import {
  createLocalBrowserArtifactVerifier,
  createLocalBrowserArtifactWriter,
} from "./browser-artifact-writer";
import { createBrowserReviewActionRegistration } from "./browser-review-actions";
import {
  BROWSER_REVIEW_PACKAGE_CAPABILITY,
  type BrowserReviewPackageV2,
} from "./browser-review-action-contracts";
import { WORKFLOW_ACTION_CAPABILITIES, workflowCapabilityDigest } from "./execution-dependencies";
import { trustedSourceActionBindings } from "./scheduler";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const REPOSITORY = "https://github.com/DXTimer/agent-canvas.git";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sha256(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

function digest(value: unknown) {
  return sha256(canonicalWorkflowJson(value));
}

function installedCapability(capabilityId: string, version: number) {
  const capability = WORKFLOW_ACTION_CAPABILITIES.find(
    (candidate) => candidate.capabilityId === capabilityId && candidate.version === version,
  );
  if (!capability) throw new Error(`Missing installed capability ${capabilityId}@${version}.`);
  return capability;
}

function resolvedAction(
  capabilityId: string,
  version: number,
  definition: WorkflowActionCapabilityDefinition = installedCapability(capabilityId, version),
): WorkflowResolvedActionSnapshot {
  return {
    capability: { ...definition, digest: workflowCapabilityDigest(definition) },
    context: { hostId: "local", contextId: "context-1", contextRevisionId: HEAD_A },
    runPurpose: "evaluation",
    evaluationMode: "real_provider",
  };
}

function browserResolvedAction(): BrowserResolvedActionSnapshotV1 {
  const target = {
    bindingId: "trusted-preview",
    contextId: "context-1",
    contextRevisionId: HEAD_A,
    url: "http://127.0.0.1:3210/review",
    marker: { selector: "#marker", expectedText: HEAD_A },
    sourceDigest: sha256("self-contained-source"),
  };
  const implementation = {
    version: 1 as const,
    adapter: {
      id: "playwright.chromium.loopback" as const,
      version: 1 as const,
      library: "playwright-core" as const,
      libraryVersion: "1.63.0",
      packageDigest: sha256("playwright-package"),
      executionIsolation: "daemon_private_read_only_stage" as const,
      replacementProtected: true as const,
      protectionScope: "untrusted_workflow_and_browser_process" as const,
    },
    engine: {
      name: "chromium" as const,
      browserVersion: "153.0.8010.12",
      executablePath: "/trusted/chrome",
      executableDigest: sha256("chrome"),
      runtimeDigest: sha256("chrome-runtime"),
      trustBoundary: "daemon_private_staged_copy" as const,
      replacementProtected: true as const,
      protectionScope: "untrusted_workflow_and_browser_process" as const,
    },
    encoder: {
      name: "ffmpeg" as const,
      version: "ffmpeg version 8.1.2",
      executablePath: "/trusted/ffmpeg",
      executableDigest: sha256("ffmpeg"),
      runtimeDigest: sha256("ffmpeg-runtime"),
      trustBoundary:
        "daemon_private_staged_executable_with_trusted_host_dynamic_libraries" as const,
      replacementProtected: false as const,
      protectionScope: "staged_executable_only" as const,
    },
    target: { ...target, digest: digest(target) },
  };
  return {
    ...resolvedAction("browser.capture", 1, BROWSER_CAPTURE_CAPABILITY),
    capability: { ...BROWSER_CAPTURE_CAPABILITY, digest: digest(BROWSER_CAPTURE_CAPABILITY) },
    browserCapture: { ...implementation, digest: digest(implementation) },
  };
}

function receipt(
  browser: BrowserResolvedActionSnapshotV1,
  screenshotDigest: string,
  screenshotBytes: number,
  videoDigest: string,
  videoBytes: number,
): BrowserEvidenceReceiptV1 {
  return {
    version: 1,
    implementationDigest: browser.browserCapture.digest,
    adapter: browser.browserCapture.adapter,
    engine: browser.browserCapture.engine,
    target: {
      bindingId: browser.browserCapture.target.bindingId,
      url: browser.browserCapture.target.url,
      finalUrl: browser.browserCapture.target.url,
      targetDigest: browser.browserCapture.target.digest,
      sourceDigest: browser.browserCapture.target.sourceDigest,
      policy: "loopback_only",
    },
    page: {
      title: "Review",
      markerSelector: "#marker",
      expectedMarkerDigest: sha256(HEAD_A),
      observedMarkerDigest: sha256(HEAD_A),
      contentDigest: sha256("content"),
    },
    network: {
      scope: "browser_context_http_and_websocket",
      documentPolicy: "single_self_contained_main_document",
      externalNetworkAllowed: false,
      processNetworkSandboxed: false,
      browserBackgroundControls: "best_effort_chromium_flags",
      serviceWorkersBlocked: true,
      deniedRequestCount: 0,
      deniedUnsafeMethodCount: 0,
      deniedCrossOriginCount: 0,
      deniedWebSocketCount: 0,
      deniedSubresourceCount: 0,
      deniedOrigins: [],
    },
    timing: {
      startedAt: "2026-09-09T10:00:00.000Z",
      capturedAt: "2026-09-09T10:00:00.500Z",
      completedAt: "2026-09-09T10:00:01.000Z",
      durationMs: 1_000,
    },
    bounds: {
      timeoutMs: 20_000,
      maxPageContentBytes: 2_097_152,
      maxScreenshotBytes: 5_242_880,
      maxVideoSourceBytes: 41_943_040,
      maxVideoBytes: 8_388_608,
      videoDurationMs: 1_500,
      videoFramesPerSecond: 4,
    },
    screenshot: {
      name: "browser-evidence-v1.png",
      mediaType: "image/png",
      bytes: screenshotBytes,
      digest: screenshotDigest,
      width: 1_280,
      height: 720,
    },
    video: {
      name: "browser-evidence-v1.mp4",
      mediaType: "video/mp4",
      bytes: videoBytes,
      digest: videoDigest,
      width: 1_280,
      height: 720,
      durationMs: 1_500,
      framesPerSecond: 4,
      encoderVersion: "ffmpeg version 8.1.2",
      encoderExecutableDigest: sha256("ffmpeg"),
      encoderRuntimeDigest: sha256("ffmpeg-runtime"),
      encoderTrustBoundary: "daemon_private_staged_executable_with_trusted_host_dynamic_libraries",
      encoderReplacementProtected: false,
    },
    applicability: { kind: "context_revision", contextId: "context-1", revisionId: HEAD_A },
    cleanup: { freshProfile: true, ephemeralHome: true, completed: true },
  };
}

function snapshot() {
  return {
    version: 1 as const,
    integrationId: "github",
    repositoryId: "DXTimer/agent-canvas",
    repositoryIdentity: REPOSITORY,
    pullRequestNumber: 42,
    title: "Browser evidence",
    url: "https://github.com/DXTimer/agent-canvas/pull/42",
    state: "open" as const,
    draft: false,
    baseSha: "c".repeat(40),
    headSha: HEAD_A,
    files: [],
    checks: [{ name: "verify", state: "passed" as const, required: true }],
    filesComplete: true,
    checksComplete: true,
    observedAt: "2026-09-09T10:00:00.000Z",
    provenance: {
      adapterId: "github.pull-request.snapshot",
      adapterVersion: 1,
      installationBindingId: "github-installation",
    },
  };
}

function verification() {
  return {
    version: 1 as const,
    profile: { id: "verify", version: 1, digest: "d".repeat(64) },
    repositoryIdentity: REPOSITORY,
    headSha: HEAD_A,
    observedCommandVersion: "1.3.14",
    argvDigest: "e".repeat(64),
    sandbox: {
      kind: "macos_sandbox_exec" as const,
      digest: "1".repeat(64),
      networkDenied: true as const,
      userFilesIsolated: true as const,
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
}

function analysis() {
  return {
    version: 1 as const,
    repositoryIdentity: REPOSITORY,
    headSha: HEAD_A,
    summary: "Browser behavior is covered.",
    browserEvidenceRequired: true,
    findings: [],
  };
}

function sourceBinding(input: {
  inputId: string;
  outputId: string;
  stepId: string;
  value: unknown;
  action: WorkflowResolvedActionSnapshot;
}) {
  const outputs = { [input.outputId]: input.value };
  const result = { status: "succeeded" as const, summary: "done", outputs };
  return {
    result,
    binding: {
      runId: "run-1",
      bindingId: `${input.stepId}-to-render`,
      sourceStepId: input.stepId,
      sourceOutputId: input.outputId,
      targetStepId: "render",
      targetInputId: input.inputId,
      selectedOutputDigest: digest(input.value),
      attemptId: `${input.stepId}-attempt`,
      attempt: 1,
      status: "succeeded" as const,
      attemptFenceDigest: digest(`${input.stepId}-fence`),
      resultDigest: digest(result),
      outputDigest: digest(outputs),
      completedAt: "2026-09-09T10:02:00.000Z",
      resolvedAction: input.action,
    },
  };
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "browser-review-actions-"));
  roots.push(root);
  const writer = createLocalBrowserArtifactWriter(root);
  const screenshotBytes = Buffer.from("real screenshot bytes");
  const videoBytes = Buffer.from("real video bytes");
  const screenshotDigest = sha256(screenshotBytes);
  const videoDigest = sha256(videoBytes);
  const browserAction = browserResolvedAction();
  const browserReceipt = receipt(
    browserAction,
    screenshotDigest,
    screenshotBytes.length,
    videoDigest,
    videoBytes.length,
  );
  const screenshotUri = await writer.persist({
    runId: "run-1",
    stepId: "browser",
    attempt: 1,
    artifact: {
      name: browserReceipt.screenshot.name,
      mediaType: "image/png",
      bytes: screenshotBytes,
      digest: screenshotDigest,
      width: 1_280,
      height: 720,
    },
  });
  const videoUri = await writer.persist({
    runId: "run-1",
    stepId: "browser",
    attempt: 1,
    artifact: {
      name: browserReceipt.video!.name,
      mediaType: "video/mp4",
      bytes: videoBytes,
      digest: videoDigest,
      width: 1_280,
      height: 720,
    },
  });
  const values = {
    snapshot: snapshot(),
    verification: verification(),
    analysis: analysis(),
    browserEvidence: browserReceipt,
  };
  const snapshotAction = resolvedAction("pull_request.snapshot", 1);
  const verificationAction = resolvedAction("repository.verification", 1);
  const sources = {
    snapshot: sourceBinding({
      inputId: "snapshot",
      outputId: "snapshot",
      stepId: "snapshot",
      value: values.snapshot,
      action: snapshotAction,
    }),
    verification: sourceBinding({
      inputId: "verification",
      outputId: "verification",
      stepId: "verification",
      value: values.verification,
      action: verificationAction,
    }),
    browser: sourceBinding({
      inputId: "browserEvidence",
      outputId: "browserEvidence",
      stepId: "browser",
      value: browserReceipt,
      action: browserAction,
    }),
  };
  const artifacts: WorkflowExecutionArtifact[] = [
    {
      id: "screenshot-artifact",
      runId: "run-1",
      stepId: "browser",
      attempt: 1,
      kind: "screenshot",
      name: browserReceipt.screenshot.name,
      mediaType: "image/png",
      uri: screenshotUri.uri,
      digest: screenshotDigest,
      applicability: browserReceipt.applicability,
      createdAt: "2026-09-09T10:02:00.000Z",
    },
    {
      id: "video-artifact",
      runId: "run-1",
      stepId: "browser",
      attempt: 1,
      kind: "video",
      name: browserReceipt.video!.name,
      mediaType: "video/mp4",
      uri: videoUri.uri,
      digest: videoDigest,
      applicability: browserReceipt.applicability,
      createdAt: "2026-09-09T10:02:00.000Z",
    },
  ];
  const sourceList = Object.values(sources);
  const renderer = resolvedAction("review_package.render", 2, BROWSER_REVIEW_PACKAGE_CAPABILITY);
  const executable = {
    steps: [
      {
        id: "snapshot",
        kind: "action",
        capability: { capabilityId: "pull_request.snapshot", version: 1 },
      },
      {
        id: "verification",
        kind: "action",
        capability: { capabilityId: "repository.verification", version: 1 },
      },
      {
        id: "browser",
        kind: "action",
        capability: { capabilityId: "browser.capture", version: 1 },
      },
      { id: "analysis", kind: "agent" },
      {
        id: "render",
        kind: "action",
        capability: { capabilityId: "review_package.render", version: 2 },
      },
    ],
    dataBindings: [
      ...sourceList.map(({ binding }) => ({
        id: binding.bindingId,
        source: {
          kind: "step_output",
          stepId: binding.sourceStepId,
          outputId: binding.sourceOutputId,
        },
        target: {
          kind: "step_input",
          stepId: "render",
          inputId: binding.targetInputId,
        },
      })),
      {
        id: "analysis-to-render",
        source: { kind: "step_output", stepId: "analysis", outputId: "analysis" },
        target: { kind: "step_input", stepId: "render", inputId: "analysis" },
      },
    ],
  };
  const run = {
    id: "run-1",
    versionSnapshot: { executable },
    resolvedActions: {
      snapshot: snapshotAction,
      verification: verificationAction,
      browser: browserAction,
      render: renderer,
    },
    steps: [
      ...sourceList.map(({ binding, result }) => ({
        runId: "run-1",
        stepId: binding.sourceStepId,
        status: "succeeded",
        attempt: 1,
        outputs: result.outputs,
        completedAt: binding.completedAt,
      })),
      {
        runId: "run-1",
        stepId: "render",
        status: "running",
        attempt: 1,
        inputs: values,
      },
    ],
    attempts: sourceList.map(({ binding, result }) => ({
      id: binding.attemptId,
      runId: "run-1",
      stepId: binding.sourceStepId,
      attempt: 1,
      status: "succeeded",
      attemptFence: `${binding.sourceStepId}-fence`,
      result,
      resultDigest: binding.resultDigest,
      completedAt: binding.completedAt,
    })),
    artifacts,
  } as unknown as WorkflowExecutionRun;
  const installedCapabilities = [
    ...WORKFLOW_ACTION_CAPABILITIES,
    BROWSER_CAPTURE_CAPABILITY,
    BROWSER_REVIEW_PACKAGE_CAPABILITY,
  ];
  const sourceActionBindings = trustedSourceActionBindings(run, "render", installedCapabilities);
  let currentRevision = HEAD_A;
  const registration = createBrowserReviewActionRegistration({
    repositories: {
      resolve: async ({ contextId, contextRevisionId }) => ({
        hostId: "local",
        contextId,
        contextRevisionId: contextRevisionId ?? currentRevision,
        rootPath: "/trusted/worktree",
        repositoryIdentity: REPOSITORY,
        headSha: contextRevisionId ?? currentRevision,
        clean: true,
      }),
      hasCommit: async () => true,
    },
    executions: { getRun: () => run },
    artifacts: createLocalBrowserArtifactVerifier(root, () => "2026-09-09T10:03:00.000Z"),
  });
  const execute = () =>
    registration.execute({
      runId: "run-1",
      stepId: "render",
      attempt: 1,
      attemptFence: "render-fence",
      inputs: values,
      version: run.versionSnapshot,
      resolvedAction: renderer,
      sourceExecutions: {
        analysis: {
          contextId: "context-1",
          contextRevisionId: HEAD_A,
        } as never,
      },
      sourceActionBindings,
    });
  return { execute, advance: () => (currentRevision = HEAD_B), run, values };
}

describe("browser-aware review package action", () => {
  test("accepts authentic current bytes, rejects them as stale after head advance, and retains history", async () => {
    const prepared = await fixture();
    const fresh = await prepared.execute();
    const freshPackage = fresh.outputs.reviewPackage as BrowserReviewPackageV2;
    expect(freshPackage).toMatchObject({
      version: 2,
      readyForHumanDecision: true,
      blockers: [],
    });
    expect(freshPackage.browserEvidence).toMatchObject({
      source: { runId: "run-1", stepId: "browser", attempt: 1 },
      applicability: { revisionId: HEAD_A },
      screenshot: { artifactId: "screenshot-artifact" },
      video: { artifactId: "video-artifact" },
    });
    expect(canonicalWorkflowJson(fresh.outputs)).not.toContain("file:");
    expect(canonicalWorkflowJson(fresh.outputs)).not.toContain("/trusted/chrome");

    prepared.advance();
    const stale = await prepared.execute();
    expect(stale.outputs.reviewPackage as BrowserReviewPackageV2).toMatchObject({
      readyForHumanDecision: false,
      blockers: ["Required browser evidence is stale for the current context revision."],
    });
    expect(prepared.run.artifacts).toHaveLength(2);
  });

  test("fails closed when caller input differs from the persisted selected action output", async () => {
    const prepared = await fixture();
    prepared.values.browserEvidence = {
      ...prepared.values.browserEvidence,
      implementationDigest: sha256("caller replacement"),
    };
    await expect(prepared.execute()).rejects.toThrow("trusted action binding");
  });
});
