import { createHash } from "node:crypto";
import {
  canonicalWorkflowJson,
  validateWorkflowJsonValue,
  type WorkflowExecutionArtifact,
  type WorkflowResolvedActionSnapshot,
} from "@agent-canvas/shared";
import { canonicalRepositoryIdentity } from "../projects/repository-identity";
import {
  BROWSER_CAPTURE_CAPABILITY,
  BROWSER_EVIDENCE_RECEIPT_V1_SCHEMA,
  type BrowserEvidenceReceiptV1,
  type BrowserResolvedActionSnapshotV1,
} from "./browser-action-contracts";
import type {
  BrowserArtifactVerificationReceipt,
  BrowserArtifactVerifier,
} from "./browser-artifact-writer";
import {
  BROWSER_REVIEW_PACKAGE_CAPABILITY,
  type BrowserEvidenceCertificationV1,
  type BrowserReviewPackageV2,
  type CertifiedBrowserArtifactV1,
} from "./browser-review-action-contracts";
import { renderReviewPackage, type RepositoryActionContextPort } from "./review-actions";
import type {
  PullRequestSnapshotV1,
  RepositoryVerificationV1,
  ReviewAnalysisV1,
} from "./review-action-contracts";
import type { WorkflowExecutionStore } from "./execution-store";
import type {
  WorkflowActionExecutionInput,
  WorkflowActionRegistration,
  WorkflowSourceActionBindingProvenance,
} from "./scheduler";

const MISSING_BROWSER_BLOCKER =
  "Required browser evidence is missing; no registered browser evidence receipt was supplied.";
const STALE_BROWSER_BLOCKER =
  "Required browser evidence is stale for the current context revision.";
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

type BrowserReviewExecutionInput = WorkflowActionExecutionInput;

export type BrowserReviewActionDependencies = {
  repositories: RepositoryActionContextPort;
  executions: Pick<WorkflowExecutionStore, "getRun">;
  artifacts: BrowserArtifactVerifier;
};

type BrowserReviewInputs = {
  snapshot: PullRequestSnapshotV1;
  verification: RepositoryVerificationV1;
  analysis: ReviewAnalysisV1;
  browserEvidence: BrowserEvidenceReceiptV1;
};

function digest(value: unknown) {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

function artifactContentDigest(content: string) {
  return createHash("sha256").update(content).digest("hex");
}

function assertDigest(value: string, label: string) {
  if (!SHA256_PATTERN.test(value)) throw new Error(`${label} is not a SHA-256 digest.`);
}

function assertBrowserReceipt(receipt: BrowserEvidenceReceiptV1) {
  const issues = validateWorkflowJsonValue(
    BROWSER_EVIDENCE_RECEIPT_V1_SCHEMA,
    receipt,
    "browserEvidence",
  );
  if (issues.length) throw new Error(issues.map((issue) => issue.message).join(" "));
  for (const [label, value] of [
    ["implementation", receipt.implementationDigest],
    ["adapter package", receipt.adapter.packageDigest],
    ["engine executable", receipt.engine.executableDigest],
    ["engine runtime", receipt.engine.runtimeDigest],
    ["target", receipt.target.targetDigest],
    ["target source", receipt.target.sourceDigest],
    ["page marker", receipt.page.observedMarkerDigest],
    ["page content", receipt.page.contentDigest],
    ["screenshot", receipt.screenshot.digest],
    ...(receipt.video
      ? ([
          ["video", receipt.video.digest],
          ["video encoder", receipt.video.encoderExecutableDigest],
          ["video encoder runtime", receipt.video.encoderRuntimeDigest],
        ] as const)
      : []),
  ] as const) {
    assertDigest(value, `Browser ${label} digest`);
  }
  const startedAt = Date.parse(receipt.timing.startedAt);
  const capturedAt = Date.parse(receipt.timing.capturedAt);
  const completedAt = Date.parse(receipt.timing.completedAt);
  if (
    !Number.isFinite(startedAt) ||
    !Number.isFinite(capturedAt) ||
    !Number.isFinite(completedAt) ||
    startedAt > capturedAt ||
    capturedAt > completedAt ||
    completedAt - startedAt !== receipt.timing.durationMs
  ) {
    throw new Error("Browser evidence timing is inconsistent.");
  }
  if (
    receipt.screenshot.mediaType !== "image/png" ||
    receipt.screenshot.bytes < 1 ||
    (receipt.video && (receipt.video.mediaType !== "video/mp4" || receipt.video.bytes < 1))
  ) {
    throw new Error("Browser evidence artifact receipt is invalid.");
  }
}

function exactSourceBinding(
  bindings: BrowserReviewExecutionInput["sourceActionBindings"],
  inputId: string,
) {
  const matches = Object.values(bindings ?? {}).filter(
    (binding) => binding.targetInputId === inputId,
  );
  if (matches.length !== 1) {
    throw new Error(`Review input ${inputId} has no unique trusted source-action binding.`);
  }
  return matches[0]!;
}

function authenticateActionSource(input: {
  executions: BrowserReviewActionDependencies["executions"];
  runId: string;
  targetStepId: string;
  binding: WorkflowSourceActionBindingProvenance;
  inputId: string;
  expectedCapabilityId: string;
  expectedCapabilityVersion: number;
  expectedOutputId: string;
  value: unknown;
}) {
  const { binding } = input;
  if (
    binding.runId !== input.runId ||
    binding.targetStepId !== input.targetStepId ||
    binding.targetInputId !== input.inputId ||
    binding.sourceOutputId !== input.expectedOutputId ||
    binding.status !== "succeeded" ||
    binding.resolvedAction.capability.capabilityId !== input.expectedCapabilityId ||
    binding.resolvedAction.capability.version !== input.expectedCapabilityVersion ||
    binding.resolvedAction.capability.handler.id !== input.expectedCapabilityId ||
    binding.resolvedAction.capability.handler.version !== input.expectedCapabilityVersion ||
    binding.selectedOutputDigest !== digest(input.value)
  ) {
    throw new Error(`Review input ${input.inputId} does not match its trusted action binding.`);
  }
  for (const [label, value] of [
    ["selected output", binding.selectedOutputDigest],
    ["attempt result", binding.resultDigest],
    ["action output", binding.outputDigest],
    ["capability", binding.resolvedAction.capability.digest],
  ] as const) {
    assertDigest(value, `Trusted ${label} digest`);
  }
  const run = input.executions.getRun(input.runId);
  const step = run?.steps.find((candidate) => candidate.stepId === binding.sourceStepId);
  const attempt = run?.attempts.find((candidate) => candidate.id === binding.attemptId);
  const resolvedAction = run?.resolvedActions[binding.sourceStepId];
  const persistedOutput = attempt?.result?.outputs[binding.sourceOutputId];
  if (
    !run ||
    !step ||
    !attempt ||
    !resolvedAction ||
    step.runId !== input.runId ||
    step.status !== "succeeded" ||
    step.attempt !== binding.attempt ||
    step.completedAt !== binding.completedAt ||
    attempt.runId !== input.runId ||
    attempt.stepId !== binding.sourceStepId ||
    attempt.attempt !== binding.attempt ||
    attempt.status !== "succeeded" ||
    !attempt.attemptFence ||
    digest(attempt.attemptFence) !== binding.attemptFenceDigest ||
    attempt.completedAt !== binding.completedAt ||
    !attempt.result ||
    attempt.resultDigest !== binding.resultDigest ||
    digest(attempt.result) !== binding.resultDigest ||
    digest(attempt.result.outputs) !== binding.outputDigest ||
    digest(persistedOutput) !== binding.selectedOutputDigest ||
    canonicalWorkflowJson(persistedOutput) !== canonicalWorkflowJson(input.value) ||
    canonicalWorkflowJson(resolvedAction) !== canonicalWorkflowJson(binding.resolvedAction)
  ) {
    throw new Error(`Review input ${input.inputId} failed persisted source-attempt verification.`);
  }
  return { run, attempt, resolvedAction };
}

function assertBrowserImplementation(
  receipt: BrowserEvidenceReceiptV1,
  resolvedAction: WorkflowResolvedActionSnapshot,
) {
  const browserAction = resolvedAction as BrowserResolvedActionSnapshotV1;
  const implementation = browserAction.browserCapture;
  if (
    !implementation ||
    resolvedAction.capability.digest !== digest(BROWSER_CAPTURE_CAPABILITY) ||
    receipt.implementationDigest !== implementation.digest ||
    canonicalWorkflowJson(receipt.adapter) !== canonicalWorkflowJson(implementation.adapter) ||
    canonicalWorkflowJson(receipt.engine) !== canonicalWorkflowJson(implementation.engine) ||
    receipt.target.bindingId !== implementation.target.bindingId ||
    receipt.target.targetDigest !== implementation.target.digest ||
    receipt.target.sourceDigest !== implementation.target.sourceDigest ||
    receipt.applicability.contextId !== implementation.target.contextId ||
    receipt.applicability.revisionId !== implementation.target.contextRevisionId ||
    (receipt.video &&
      (!implementation.encoder ||
        receipt.video.encoderVersion !== implementation.encoder.version ||
        receipt.video.encoderExecutableDigest !== implementation.encoder.executableDigest ||
        receipt.video.encoderRuntimeDigest !== implementation.encoder.runtimeDigest ||
        receipt.video.encoderTrustBoundary !== implementation.encoder.trustBoundary ||
        receipt.video.encoderReplacementProtected !== implementation.encoder.replacementProtected))
  ) {
    throw new Error("Browser receipt does not match its persisted resolved action and context.");
  }
}

function exactBrowserArtifact(input: {
  artifacts: readonly WorkflowExecutionArtifact[];
  kind: "screenshot" | "video";
  mediaType: "image/png" | "video/mp4";
  digest: string;
}) {
  const sameKind = input.artifacts.filter((artifact) => artifact.kind === input.kind);
  if (sameKind.length !== 1) {
    throw new Error(`Browser source attempt must persist exactly one ${input.kind} artifact.`);
  }
  const artifact = sameKind[0]!;
  if (artifact.mediaType !== input.mediaType || artifact.digest !== input.digest) {
    throw new Error(`Persisted browser ${input.kind} metadata does not match its receipt.`);
  }
  return artifact;
}

async function certifyArtifact(input: {
  verifier: BrowserArtifactVerifier;
  artifact: WorkflowExecutionArtifact;
  runId: string;
  stepId: string;
  attempt: number;
  kind: "screenshot" | "video";
  mediaType: "image/png" | "video/mp4";
  digest: string;
  name: string;
  bytes: number;
  applicability: BrowserEvidenceReceiptV1["applicability"];
}): Promise<CertifiedBrowserArtifactV1> {
  const verified: BrowserArtifactVerificationReceipt = await input.verifier.verify({
    artifact: input.artifact,
    expected: {
      runId: input.runId,
      stepId: input.stepId,
      attempt: input.attempt,
      kind: input.kind,
      mediaType: input.mediaType,
      digest: input.digest,
      applicability: input.applicability,
    },
  });
  return {
    artifactId: verified.artifactId,
    kind: input.kind,
    name: input.name,
    mediaType: input.mediaType,
    bytes: input.bytes,
    digest: verified.digest,
    uriDigest: verified.uriDigest,
    verifiedAt: verified.verifiedAt,
  };
}

async function certifyBrowserEvidence(input: {
  dependencies: BrowserReviewActionDependencies;
  receipt: BrowserEvidenceReceiptV1;
  binding: WorkflowSourceActionBindingProvenance;
  run: NonNullable<ReturnType<BrowserReviewActionDependencies["executions"]["getRun"]>>;
}): Promise<BrowserEvidenceCertificationV1> {
  assertBrowserReceipt(input.receipt);
  assertBrowserImplementation(input.receipt, input.binding.resolvedAction);
  const artifacts = input.run.artifacts.filter(
    (artifact) =>
      artifact.stepId === input.binding.sourceStepId &&
      artifact.attempt === input.binding.attempt &&
      (artifact.kind === "screenshot" || artifact.kind === "video"),
  );
  const screenshot = exactBrowserArtifact({
    artifacts,
    kind: "screenshot",
    mediaType: "image/png",
    digest: input.receipt.screenshot.digest,
  });
  const certifiedScreenshot = await certifyArtifact({
    verifier: input.dependencies.artifacts,
    artifact: screenshot,
    runId: input.binding.runId,
    stepId: input.binding.sourceStepId,
    attempt: input.binding.attempt,
    kind: "screenshot",
    mediaType: "image/png",
    digest: input.receipt.screenshot.digest,
    name: input.receipt.screenshot.name,
    bytes: input.receipt.screenshot.bytes,
    applicability: input.receipt.applicability,
  });
  let certifiedVideo: CertifiedBrowserArtifactV1 | undefined;
  if (input.receipt.video) {
    const video = exactBrowserArtifact({
      artifacts,
      kind: "video",
      mediaType: "video/mp4",
      digest: input.receipt.video.digest,
    });
    certifiedVideo = await certifyArtifact({
      verifier: input.dependencies.artifacts,
      artifact: video,
      runId: input.binding.runId,
      stepId: input.binding.sourceStepId,
      attempt: input.binding.attempt,
      kind: "video",
      mediaType: "video/mp4",
      digest: input.receipt.video.digest,
      name: input.receipt.video.name,
      bytes: input.receipt.video.bytes,
      applicability: input.receipt.applicability,
    });
  } else if (artifacts.some((artifact) => artifact.kind === "video")) {
    throw new Error("Browser source attempt persisted an unauthenticated video artifact.");
  }
  return {
    version: 1,
    receiptDigest: digest(input.receipt),
    source: {
      runId: input.binding.runId,
      bindingId: input.binding.bindingId,
      stepId: input.binding.sourceStepId,
      attemptId: input.binding.attemptId,
      attempt: input.binding.attempt,
      resultDigest: input.binding.resultDigest,
      outputDigest: input.binding.outputDigest,
      selectedOutputDigest: input.binding.selectedOutputDigest,
      completedAt: input.binding.completedAt,
    },
    implementation: {
      digest: input.receipt.implementationDigest,
      adapterId: input.receipt.adapter.id,
      adapterVersion: input.receipt.adapter.version,
      libraryVersion: input.receipt.adapter.libraryVersion,
      packageDigest: input.receipt.adapter.packageDigest,
      executionIsolation: input.receipt.adapter.executionIsolation,
      engine: input.receipt.engine.name,
      browserVersion: input.receipt.engine.browserVersion,
      executableDigest: input.receipt.engine.executableDigest,
      runtimeDigest: input.receipt.engine.runtimeDigest,
    },
    target: {
      bindingId: input.receipt.target.bindingId,
      targetDigest: input.receipt.target.targetDigest,
      sourceDigest: input.receipt.target.sourceDigest,
    },
    applicability: input.receipt.applicability,
    timing: input.receipt.timing,
    screenshot: { ...certifiedScreenshot, kind: "screenshot", mediaType: "image/png" },
    ...(certifiedVideo
      ? { video: { ...certifiedVideo, kind: "video", mediaType: "video/mp4" } }
      : {}),
  };
}

function renderBrowserMarkdown(input: {
  baseMarkdown: string;
  blockers: readonly string[];
  certification: BrowserEvidenceCertificationV1;
}) {
  const blockers = input.blockers.length
    ? input.blockers.map((blocker) => `- ${blocker}`).join("\n")
    : "- None";
  const markdown = input.baseMarkdown
    .replace(
      /Ready for human decision: (?:yes|no)/u,
      `Ready for human decision: ${input.blockers.length ? "no" : "yes"}`,
    )
    .replace(
      /## Blockers\n\n[\s\S]*?\n\n## Findings/u,
      `## Blockers\n\n${blockers}\n\n## Findings`,
    );
  const browserSection = [
    "",
    "## Browser evidence",
    "",
    `Captured for context revision \`${input.certification.applicability.revisionId}\`.`,
    `Screenshot SHA-256: \`${input.certification.screenshot.digest}\`.`,
    ...(input.certification.video
      ? [`Video SHA-256: \`${input.certification.video.digest}\`.`]
      : []),
  ].join("\n");
  const rendered = `${markdown}${browserSection}`;
  if (Buffer.byteLength(rendered) > 512 * 1_024) {
    throw new Error("Rendered browser review package exceeds the diagnostic byte limit.");
  }
  return rendered;
}

function resolvedCapabilityDigest() {
  return digest(BROWSER_REVIEW_PACKAGE_CAPABILITY);
}

export function createBrowserReviewActionRegistration(
  dependencies: BrowserReviewActionDependencies,
): WorkflowActionRegistration {
  return {
    definition: BROWSER_REVIEW_PACKAGE_CAPABILITY,
    resolve: async (input) => {
      if (!input.request.execution.contextRevisionId) {
        throw new Error("Browser review rendering requires an exact context revision.");
      }
      const context = await dependencies.repositories.resolve({
        contextId: input.request.execution.contextId,
        contextRevisionId: input.request.execution.contextRevisionId,
      });
      if (
        context.contextId !== input.request.execution.contextId ||
        context.contextRevisionId !== input.request.execution.contextRevisionId
      ) {
        throw new Error("Browser review context identity changed during resolution.");
      }
      return {
        capability: {
          ...BROWSER_REVIEW_PACKAGE_CAPABILITY,
          digest: resolvedCapabilityDigest(),
        },
        context: {
          hostId: context.hostId,
          contextId: context.contextId,
          contextRevisionId: context.contextRevisionId,
        },
        runPurpose: input.runPurpose,
        evaluationMode: input.evaluationMode,
      };
    },
    execute: async (rawInput) => {
      const input = rawInput as BrowserReviewExecutionInput;
      const values = input.inputs as BrowserReviewInputs;
      const snapshotBinding = exactSourceBinding(input.sourceActionBindings, "snapshot");
      const verificationBinding = exactSourceBinding(input.sourceActionBindings, "verification");
      const browserBinding = exactSourceBinding(input.sourceActionBindings, "browserEvidence");
      authenticateActionSource({
        executions: dependencies.executions,
        runId: input.runId,
        targetStepId: input.stepId,
        binding: snapshotBinding,
        inputId: "snapshot",
        expectedCapabilityId: "pull_request.snapshot",
        expectedCapabilityVersion: 1,
        expectedOutputId: "snapshot",
        value: values.snapshot,
      });
      authenticateActionSource({
        executions: dependencies.executions,
        runId: input.runId,
        targetStepId: input.stepId,
        binding: verificationBinding,
        inputId: "verification",
        expectedCapabilityId: "repository.verification",
        expectedCapabilityVersion: 1,
        expectedOutputId: "verification",
        value: values.verification,
      });
      const browserSource = authenticateActionSource({
        executions: dependencies.executions,
        runId: input.runId,
        targetStepId: input.stepId,
        binding: browserBinding,
        inputId: "browserEvidence",
        expectedCapabilityId: "browser.capture",
        expectedCapabilityVersion: 1,
        expectedOutputId: "browserEvidence",
        value: values.browserEvidence,
      });
      for (const binding of [snapshotBinding, verificationBinding]) {
        if (
          binding.resolvedAction.context.contextId !== input.resolvedAction.context.contextId ||
          binding.resolvedAction.context.contextRevisionId !==
            input.resolvedAction.context.contextRevisionId
        ) {
          throw new Error("Review source action context does not match the renderer context.");
        }
      }
      const analysisBindings = input.version.executable.dataBindings.filter(
        (binding) =>
          binding.target.kind === "step_input" &&
          binding.target.stepId === input.stepId &&
          binding.target.inputId === "analysis" &&
          binding.source.kind === "step_output",
      );
      const analysisBinding = analysisBindings[0];
      if (
        analysisBindings.length !== 1 ||
        !analysisBinding ||
        analysisBinding.source.kind !== "step_output"
      ) {
        throw new Error("Review analysis is not uniquely bound from an actual agent step.");
      }
      const analysisExecution = input.sourceExecutions[analysisBinding.source.stepId];
      if (
        !analysisExecution ||
        analysisExecution.contextId !== input.resolvedAction.context.contextId ||
        analysisExecution.contextRevisionId !== values.analysis.headSha
      ) {
        throw new Error("Review analysis does not match its trusted source-agent execution.");
      }
      const certification = await certifyBrowserEvidence({
        dependencies,
        receipt: values.browserEvidence,
        binding: browserBinding,
        run: browserSource.run,
      });
      const currentContext = await dependencies.repositories.resolve({
        contextId: input.resolvedAction.context.contextId,
      });
      if (
        currentContext.contextId !== input.resolvedAction.context.contextId ||
        canonicalRepositoryIdentity(currentContext.repositoryIdentity) !==
          canonicalRepositoryIdentity(values.snapshot.repositoryIdentity)
      ) {
        throw new Error("Current review context does not match the authenticated repository.");
      }
      const base = renderReviewPackage({
        snapshot: values.snapshot,
        verification: values.verification,
        analysis: { ...values.analysis, browserEvidenceRequired: false },
      });
      const stale =
        certification.applicability.contextId !== input.resolvedAction.context.contextId ||
        certification.applicability.revisionId !== values.snapshot.headSha ||
        currentContext.contextRevisionId !== certification.applicability.revisionId ||
        currentContext.headSha !== values.snapshot.headSha;
      const blockers = [
        ...base.reviewPackage.blockers.filter((blocker) => blocker !== MISSING_BROWSER_BLOCKER),
        ...(values.analysis.browserEvidenceRequired && stale ? [STALE_BROWSER_BLOCKER] : []),
      ].sort();
      const reviewPackage: BrowserReviewPackageV2 = {
        ...base.reviewPackage,
        version: 2,
        readyForHumanDecision: blockers.length === 0,
        blockers,
        analysis: values.analysis,
        browserEvidence: certification,
      };
      const markdown = renderBrowserMarkdown({
        baseMarkdown: base.markdown,
        blockers,
        certification,
      });
      return {
        status: "succeeded",
        summary: reviewPackage.readyForHumanDecision
          ? "Browser-aware review package is ready for a human decision."
          : "Browser-aware review package is not ready and records explicit blockers.",
        outputs: { reviewPackage, markdown },
        artifacts: [
          {
            kind: "structured_output",
            name: "review-package-v2.json",
            mediaType: "application/json",
            content: canonicalWorkflowJson(reviewPackage),
            digest: digest(reviewPackage),
          },
          {
            kind: "markdown",
            name: "review-package-v2.md",
            mediaType: "text/markdown",
            content: markdown,
            digest: artifactContentDigest(markdown),
          },
        ],
      };
    },
  };
}
