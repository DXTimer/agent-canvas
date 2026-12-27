import { createHash } from "node:crypto";
import { resolve as resolvePath, sep } from "node:path";
import {
  canonicalWorkflowJson,
  validateWorkflowJsonValue,
  type WorkflowActionResult,
  type WorkflowEvidenceApplicability,
} from "@agent-canvas/shared";
import {
  BROWSER_CAPTURE_CAPABILITY,
  BROWSER_EVIDENCE_RECEIPT_V1_SCHEMA,
  type BrowserCaptureRequestV1,
  type BrowserCaptureTargetV1,
  type BrowserResolvedActionSnapshotV1,
} from "./browser-action-contracts";
import type { BrowserCaptureBinary, BrowserCapturePort } from "./browser-capture-adapter";
import type { WorkflowActionRegistration } from "./scheduler";

export type BrowserActionContextPort = {
  resolve(input: {
    contextId: string;
    contextRevisionId?: string;
  }): Promise<{ hostId: string; contextId: string; contextRevisionId: string; rootPath: string }>;
};

export type BrowserTargetPort = {
  resolve(input: {
    targetId: string;
    contextId: string;
    contextRevisionId: string;
  }): Promise<BrowserCaptureTargetV1>;
};

export type BrowserArtifactWriter = {
  persist(input: {
    runId: string;
    stepId: string;
    attempt: number;
    artifact: BrowserCaptureBinary;
  }): Promise<{ uri: string }>;
};

export type BrowserActionDependencies = {
  contexts: BrowserActionContextPort;
  targets: BrowserTargetPort;
  capture: BrowserCapturePort;
  artifacts: BrowserArtifactWriter;
};

type ContextRevisionApplicability = Extract<
  WorkflowEvidenceApplicability,
  { kind: "context_revision" }
>;

type BrowserActionArtifact = NonNullable<WorkflowActionResult["artifacts"]>[number] & {
  applicability: ContextRevisionApplicability;
};

function digest(value: unknown) {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

function resolvedCapabilityDigest() {
  return digest(BROWSER_CAPTURE_CAPABILITY);
}

function sameResolvedAction(
  resolvedAction: BrowserResolvedActionSnapshotV1,
  context: { hostId: string; contextId: string; contextRevisionId: string; rootPath: string },
) {
  const { digest: implementationDigest, ...implementation } = resolvedAction.browserCapture;
  const { digest: targetDigest, ...target } = resolvedAction.browserCapture.target;
  return (
    resolvedAction.capability.capabilityId === BROWSER_CAPTURE_CAPABILITY.capabilityId &&
    resolvedAction.capability.version === BROWSER_CAPTURE_CAPABILITY.version &&
    resolvedAction.capability.handler.id === BROWSER_CAPTURE_CAPABILITY.handler.id &&
    resolvedAction.capability.handler.version === BROWSER_CAPTURE_CAPABILITY.handler.version &&
    resolvedAction.capability.digest === resolvedCapabilityDigest() &&
    resolvedAction.context.hostId === context.hostId &&
    resolvedAction.context.contextId === context.contextId &&
    resolvedAction.context.contextRevisionId === context.contextRevisionId &&
    implementationDigest === digest(implementation) &&
    targetDigest === digest(target) &&
    target.contextId === context.contextId &&
    target.contextRevisionId === context.contextRevisionId
  );
}

function assertImplementationOutsideContext(
  resolved: BrowserResolvedActionSnapshotV1["browserCapture"],
  rootPath: string,
) {
  const root = resolvePath(rootPath);
  for (const path of [resolved.engine.executablePath, resolved.encoder?.executablePath].filter(
    (value): value is string => value !== undefined,
  )) {
    const executable = resolvePath(path);
    if (executable === root || executable.startsWith(`${root}${sep}`)) {
      throw new Error("Browser implementation executable is controlled by the workflow context.");
    }
  }
}

function assertBrowserReceipt(
  result: Awaited<ReturnType<BrowserCapturePort["capture"]>>,
  resolved: BrowserResolvedActionSnapshotV1,
) {
  const issues = validateWorkflowJsonValue(
    BROWSER_EVIDENCE_RECEIPT_V1_SCHEMA,
    result.receipt,
    "browserEvidence",
  );
  if (issues.length) throw new Error(issues.map((issue) => issue.message).join(" "));
  const digests = [
    result.receipt.implementationDigest,
    result.receipt.adapter.packageDigest,
    result.receipt.engine.executableDigest,
    result.receipt.engine.runtimeDigest,
    result.receipt.target.targetDigest,
    result.receipt.target.sourceDigest,
    result.receipt.page.expectedMarkerDigest,
    result.receipt.page.observedMarkerDigest,
    result.receipt.page.contentDigest,
    result.receipt.screenshot.digest,
    result.receipt.video?.digest,
    result.receipt.video?.encoderExecutableDigest,
    result.receipt.video?.encoderRuntimeDigest,
    resolved.browserCapture.encoder?.runtimeDigest,
  ].filter((value): value is string => value !== undefined);
  if (digests.some((value) => !/^[a-f0-9]{64}$/u.test(value))) {
    throw new Error("Browser receipt contains an invalid digest.");
  }
  const target = resolved.browserCapture.target;
  if (
    result.receipt.implementationDigest !== resolved.browserCapture.digest ||
    canonicalWorkflowJson(result.receipt.adapter) !==
      canonicalWorkflowJson(resolved.browserCapture.adapter) ||
    canonicalWorkflowJson(result.receipt.engine) !==
      canonicalWorkflowJson(resolved.browserCapture.engine) ||
    result.receipt.target.bindingId !== target.bindingId ||
    result.receipt.target.url !== target.url ||
    result.receipt.target.targetDigest !== target.digest ||
    result.receipt.target.sourceDigest !== target.sourceDigest ||
    result.receipt.screenshot.digest !== result.screenshot.digest ||
    result.receipt.screenshot.bytes !== result.screenshot.bytes.length ||
    result.receipt.video?.digest !== result.video?.digest ||
    result.receipt.video?.bytes !== result.video?.bytes.length
  ) {
    throw new Error(
      "Browser receipt does not match its resolved implementation or artifact bytes.",
    );
  }
}

function targetIdForResolution(
  input: Parameters<WorkflowActionRegistration["resolve"]>[0],
): string {
  const binding = input.version.executable.dataBindings.find(
    (candidate) =>
      candidate.target.kind === "step_input" &&
      candidate.target.stepId === input.step.id &&
      candidate.target.inputId === "targetId",
  );
  if (!binding || binding.source.kind !== "workflow_input") {
    throw new Error("Browser capture targetId must bind directly from a workflow input.");
  }
  const targetId = input.request.inputs[binding.source.inputId];
  if (typeof targetId !== "string" || !targetId.trim()) {
    throw new Error("Browser capture targetId workflow input is missing.");
  }
  return targetId;
}

function assertPersistedUri(uri: string) {
  if (!uri.trim() || uri.length > 8_192 || /[\r\n]/u.test(uri)) {
    throw new Error("Browser artifact writer returned an invalid durable URI.");
  }
  return uri;
}

export function createBrowserActionRegistration(
  dependencies: BrowserActionDependencies,
): WorkflowActionRegistration {
  return {
    definition: BROWSER_CAPTURE_CAPABILITY,
    preflight: dependencies.capture.preflight,
    resolve: async (input) => {
      if (!input.request.execution.contextRevisionId) {
        throw new Error("Browser capture requires an exact requested context revision.");
      }
      const context = await dependencies.contexts.resolve({
        contextId: input.request.execution.contextId,
        contextRevisionId: input.request.execution.contextRevisionId,
      });
      if (
        context.contextId !== input.request.execution.contextId ||
        context.contextRevisionId !== input.request.execution.contextRevisionId
      ) {
        throw new Error("Browser capture context identity changed during resolution.");
      }
      const targetId = targetIdForResolution(input);
      const target = await dependencies.targets.resolve({
        targetId,
        contextId: context.contextId,
        contextRevisionId: context.contextRevisionId,
      });
      if (
        target.bindingId !== targetId ||
        target.contextId !== context.contextId ||
        target.contextRevisionId !== context.contextRevisionId
      ) {
        throw new Error("Trusted browser target does not match its workflow context binding.");
      }
      const browserCapture = await dependencies.capture.resolve(target);
      assertImplementationOutsideContext(browserCapture, context.rootPath);
      return {
        capability: { ...BROWSER_CAPTURE_CAPABILITY, digest: resolvedCapabilityDigest() },
        context,
        runPurpose: input.runPurpose,
        evaluationMode: input.evaluationMode,
        browserCapture,
      };
    },
    execute: async ({ runId, stepId, attempt, inputs, resolvedAction }) => {
      if (!resolvedAction.context.contextRevisionId) {
        throw new Error("Browser capture has no pinned context revision.");
      }
      const context = await dependencies.contexts.resolve({
        contextId: resolvedAction.context.contextId,
        contextRevisionId: resolvedAction.context.contextRevisionId,
      });
      const browserResolvedAction = resolvedAction as BrowserResolvedActionSnapshotV1;
      if (
        !browserResolvedAction.browserCapture ||
        !sameResolvedAction(browserResolvedAction, context)
      ) {
        throw new Error("Browser capture resolved action or context no longer matches its pin.");
      }
      assertImplementationOutsideContext(browserResolvedAction.browserCapture, context.rootPath);
      const request = inputs as BrowserCaptureRequestV1;
      const currentTarget = await dependencies.targets.resolve({
        targetId: request.targetId,
        contextId: context.contextId,
        contextRevisionId: context.contextRevisionId,
      });
      const { digest: _targetDigest, ...pinnedTarget } =
        browserResolvedAction.browserCapture.target;
      if (canonicalWorkflowJson(currentTarget) !== canonicalWorkflowJson(pinnedTarget)) {
        throw new Error("Trusted browser target changed after workflow resolution.");
      }
      const result = await dependencies.capture.capture({
        request,
        context: {
          contextId: context.contextId,
          contextRevisionId: context.contextRevisionId,
        },
        implementation: browserResolvedAction.browserCapture,
      });
      assertBrowserReceipt(result, browserResolvedAction);
      if (
        result.receipt.applicability.contextId !== context.contextId ||
        result.receipt.applicability.revisionId !== context.contextRevisionId ||
        result.receipt.implementationDigest !== browserResolvedAction.browserCapture.digest ||
        result.receipt.screenshot.digest !== result.screenshot.digest ||
        result.receipt.video?.digest !== result.video?.digest
      ) {
        throw new Error(
          "Browser capture receipt does not match its exact context or artifact bytes.",
        );
      }
      const persistedScreenshot = await dependencies.artifacts.persist({
        runId,
        stepId,
        attempt,
        artifact: result.screenshot,
      });
      const persistedVideo = result.video
        ? await dependencies.artifacts.persist({
            runId,
            stepId,
            attempt,
            artifact: result.video,
          })
        : undefined;
      const applicability = result.receipt.applicability;
      const artifacts: BrowserActionArtifact[] = [
        {
          kind: "screenshot",
          name: result.screenshot.name,
          mediaType: result.screenshot.mediaType,
          uri: assertPersistedUri(persistedScreenshot.uri),
          digest: result.screenshot.digest,
          applicability,
        },
        ...(result.video && persistedVideo
          ? [
              {
                kind: "video" as const,
                name: result.video.name,
                mediaType: result.video.mediaType,
                uri: assertPersistedUri(persistedVideo.uri),
                digest: result.video.digest,
                applicability,
              },
            ]
          : []),
      ];
      return {
        status: "succeeded",
        summary: result.video
          ? "Captured bounded browser screenshot and video evidence."
          : "Captured bounded browser screenshot evidence.",
        outputs: { browserEvidence: result.receipt },
        evidence: [
          {
            kind: "browser.capture.receipt.v1",
            value: {
              receiptDigest: digest(result.receipt),
              screenshotDigest: result.screenshot.digest,
              ...(result.video ? { videoDigest: result.video.digest } : {}),
              adapter: result.receipt.adapter,
              engine: result.receipt.engine,
              target: result.receipt.target,
              network: result.receipt.network,
              timing: result.receipt.timing,
            },
            applicability,
          },
        ],
        artifacts,
      };
    },
  };
}
