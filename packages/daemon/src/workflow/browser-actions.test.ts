import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "bun:test";
import { canonicalWorkflowJson, validateWorkflowJsonValue } from "@agent-canvas/shared";
import {
  BROWSER_CAPTURE_ADAPTER_ID,
  BROWSER_CAPTURE_ADAPTER_VERSION,
  BROWSER_CAPTURE_CAPABILITY,
  type BrowserCaptureImplementationV1,
  type BrowserCaptureTargetV1,
  type BrowserEvidenceReceiptV1,
  type BrowserResolvedActionSnapshotV1,
} from "./browser-action-contracts";
import { createLocalBrowserArtifactWriter } from "./browser-artifact-writer";
import { createBrowserActionRegistration } from "./browser-actions";
import {
  assertBrowserCaptureRequest,
  assertBrowserCaptureTarget,
  createPlaywrightBrowserCapturePort,
  type BrowserCapturePort,
  type BrowserCaptureResult,
} from "./browser-capture-adapter";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sha256(value: Buffer | string) {
  return createHash("sha256").update(value).digest("hex");
}

function capabilityDigest() {
  return sha256(canonicalWorkflowJson(BROWSER_CAPTURE_CAPABILITY));
}

function target(revisionId = "head-a"): BrowserCaptureTargetV1 {
  return {
    bindingId: "target-1",
    contextId: "context-1",
    contextRevisionId: revisionId,
    url: "http://127.0.0.1:4000/",
    marker: { selector: "#marker", expectedText: "HEAD_A" },
    sourceDigest: sha256("<html>fixture</html>"),
  };
}

function implementation(revisionId = "head-a"): BrowserCaptureImplementationV1 {
  const targetWithDigest = {
    ...target(revisionId),
    digest: sha256(canonicalWorkflowJson(target(revisionId))),
  };
  const pin: Omit<BrowserCaptureImplementationV1, "digest"> = {
    version: 1 as const,
    adapter: {
      id: BROWSER_CAPTURE_ADAPTER_ID,
      version: BROWSER_CAPTURE_ADAPTER_VERSION,
      library: "playwright-core" as const,
      libraryVersion: "1.63.0",
      packageDigest: sha256("playwright-package"),
      executionIsolation: "daemon_private_read_only_stage" as const,
      replacementProtected: true as const,
      protectionScope: "untrusted_workflow_and_browser_process" as const,
    },
    engine: {
      name: "chromium" as const,
      browserVersion: "152.0.0.0",
      executablePath: "/trusted/Google Chrome",
      executableDigest: sha256("chrome"),
      runtimeDigest: sha256("chrome-runtime"),
      trustBoundary: "daemon_private_staged_copy" as const,
      replacementProtected: true as const,
      protectionScope: "untrusted_workflow_and_browser_process" as const,
    },
    target: targetWithDigest,
  };
  return { ...pin, digest: sha256(canonicalWorkflowJson(pin)) };
}

function resolvedAction(revisionId = "head-a"): BrowserResolvedActionSnapshotV1 {
  return {
    capability: { ...BROWSER_CAPTURE_CAPABILITY, digest: capabilityDigest() },
    context: { hostId: "host-1", contextId: "context-1", contextRevisionId: revisionId },
    runPurpose: "manual",
    evaluationMode: "real_provider",
    browserCapture: implementation(revisionId),
  };
}

function captureResult(revisionId = "head-a"): BrowserCaptureResult {
  const screenshotBytes = Buffer.from("bounded-screenshot");
  const screenshot = {
    name: "browser-evidence-v1.png",
    mediaType: "image/png" as const,
    bytes: screenshotBytes,
    digest: sha256(screenshotBytes),
    width: 1_280,
    height: 720,
  };
  const receipt: BrowserEvidenceReceiptV1 = {
    version: 1,
    implementationDigest: implementation(revisionId).digest,
    adapter: {
      id: BROWSER_CAPTURE_ADAPTER_ID,
      version: BROWSER_CAPTURE_ADAPTER_VERSION,
      library: "playwright-core",
      libraryVersion: "1.63.0",
      packageDigest: sha256("playwright-package"),
      executionIsolation: "daemon_private_read_only_stage",
      replacementProtected: true,
      protectionScope: "untrusted_workflow_and_browser_process",
    },
    engine: {
      name: "chromium",
      browserVersion: "152.0.0.0",
      executablePath: "/trusted/Google Chrome",
      executableDigest: sha256("chrome"),
      runtimeDigest: sha256("chrome-runtime"),
      trustBoundary: "daemon_private_staged_copy",
      replacementProtected: true,
      protectionScope: "untrusted_workflow_and_browser_process",
    },
    target: {
      bindingId: "target-1",
      url: "http://127.0.0.1:4000/",
      finalUrl: "http://127.0.0.1:4000/",
      targetDigest: implementation(revisionId).target.digest,
      sourceDigest: target(revisionId).sourceDigest,
      policy: "loopback_only",
    },
    page: {
      title: "Fixture",
      markerSelector: "#marker",
      expectedMarkerDigest: sha256("HEAD_A"),
      observedMarkerDigest: sha256("HEAD_A"),
      contentDigest: sha256("<html>fixture</html>"),
    },
    network: {
      scope: "browser_context_http_and_websocket",
      documentPolicy: "single_self_contained_main_document",
      externalNetworkAllowed: false,
      processNetworkSandboxed: false,
      browserBackgroundControls: "best_effort_chromium_flags",
      serviceWorkersBlocked: true,
      deniedRequestCount: 1,
      deniedUnsafeMethodCount: 0,
      deniedCrossOriginCount: 1,
      deniedWebSocketCount: 0,
      deniedSubresourceCount: 0,
      deniedOrigins: ["http://203.0.113.1"],
    },
    timing: {
      startedAt: "2026-09-09T00:00:00.000Z",
      capturedAt: "2026-09-09T00:00:00.100Z",
      completedAt: "2026-09-09T00:00:00.200Z",
      durationMs: 200,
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
      name: screenshot.name,
      mediaType: screenshot.mediaType,
      bytes: screenshot.bytes.length,
      digest: screenshot.digest,
      width: screenshot.width,
      height: screenshot.height,
    },
    applicability: { kind: "context_revision", contextId: "context-1", revisionId },
    cleanup: { freshProfile: true, ephemeralHome: true, completed: true },
  };
  return { receipt, screenshot };
}

function capturePort(result: BrowserCaptureResult): BrowserCapturePort {
  return {
    preflight: async () => undefined,
    resolve: async (value) => implementation(value.contextRevisionId),
    capture: async ({ implementation: actual }) => {
      if (
        canonicalWorkflowJson(actual) !==
        canonicalWorkflowJson(implementation(result.receipt.applicability.revisionId))
      ) {
        throw new Error("Browser implementation or target no longer matches its resolved pin.");
      }
      return result;
    },
  };
}

const targetPort = {
  resolve: async ({ contextRevisionId }: { contextRevisionId: string }) =>
    target(contextRevisionId),
};

describe("browser action registration", () => {
  test("admits only credential-free literal loopback targets", () => {
    expect(assertBrowserCaptureRequest({ targetId: " target-1 " }).targetId).toBe("target-1");
    expect(() => assertBrowserCaptureTarget({ ...target(), url: "https://example.com/" })).toThrow(
      "literal 127.0.0.1 or [::1]",
    );
    expect(() =>
      assertBrowserCaptureTarget({ ...target(), url: "http://localhost:4000/" }),
    ).toThrow("literal 127.0.0.1 or [::1]");
    expect(() =>
      assertBrowserCaptureTarget({ ...target(), url: "http://127.0.0.1:4000/?token=secret" }),
    ).toThrow("without query or fragment");
  });

  test("rejects a workspace-controlled executable trust root", () => {
    expect(() =>
      createPlaywrightBrowserCapturePort({
        chromeExecutablePath: import.meta.path,
        trustedExecutableRoots: [process.cwd()],
      }),
    ).toThrow("outside the workspace and temporary directory");
  });

  test("uses only shared-validator-supported schema keywords", () => {
    expect(
      validateWorkflowJsonValue(
        BROWSER_CAPTURE_CAPABILITY.outputSchema,
        { browserEvidence: captureResult().receipt },
        "outputs",
      ),
    ).toEqual([]);
  });

  test("persists digest-bound artifacts with exact context-revision applicability", async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-artifact-test-"));
    roots.push(root);
    const registration = createBrowserActionRegistration({
      contexts: {
        resolve: async ({ contextId, contextRevisionId }) => ({
          hostId: "host-1",
          contextId,
          contextRevisionId: contextRevisionId as string,
          rootPath: "/workspace/context",
        }),
      },
      targets: targetPort,
      capture: capturePort(captureResult()),
      artifacts: createLocalBrowserArtifactWriter(root),
    });
    const result = await registration.execute({
      runId: "run-1",
      stepId: "browser",
      attempt: 1,
      attemptFence: "fence-1",
      inputs: {
        targetId: "target-1",
      },
      version: {} as Parameters<typeof registration.execute>[0]["version"],
      resolvedAction: resolvedAction(),
      sourceExecutions: {},
    });
    expect(result.status).toBe("succeeded");
    expect(result.evidence?.[0]?.applicability).toEqual({
      kind: "context_revision",
      contextId: "context-1",
      revisionId: "head-a",
    });
    const artifact = result.artifacts?.[0] as
      | (NonNullable<typeof result.artifacts>[number] & {
          applicability: unknown;
        })
      | undefined;
    expect(artifact?.kind).toBe("screenshot");
    expect(artifact?.applicability).toEqual(result.evidence?.[0]?.applicability);
    if (!artifact?.uri) throw new Error("Expected a persisted screenshot artifact URI.");
    const persisted = readFileSync(fileURLToPath(artifact.uri));
    expect(sha256(persisted)).toBe(artifact.digest);
  });

  test("fails closed when the trusted context no longer matches the pinned action", async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-artifact-test-"));
    roots.push(root);
    const registration = createBrowserActionRegistration({
      contexts: {
        resolve: async ({ contextId }) => ({
          hostId: "host-1",
          contextId,
          contextRevisionId: "head-b",
          rootPath: "/workspace/context",
        }),
      },
      targets: targetPort,
      capture: capturePort(captureResult()),
      artifacts: createLocalBrowserArtifactWriter(root),
    });
    await expect(
      registration.execute({
        runId: "run-1",
        stepId: "browser",
        attempt: 1,
        attemptFence: "fence-1",
        inputs: {
          targetId: "target-1",
        },
        version: {} as Parameters<typeof registration.execute>[0]["version"],
        resolvedAction: resolvedAction("head-a"),
        sourceExecutions: {},
      }),
    ).rejects.toThrow("no longer matches its pin");
  });

  test("fails closed when the resolved implementation pin changes", async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-artifact-test-"));
    roots.push(root);
    const registration = createBrowserActionRegistration({
      contexts: {
        resolve: async ({ contextId, contextRevisionId }) => ({
          hostId: "host-1",
          contextId,
          contextRevisionId: contextRevisionId as string,
          rootPath: "/workspace/context",
        }),
      },
      targets: targetPort,
      capture: capturePort(captureResult()),
      artifacts: createLocalBrowserArtifactWriter(root),
    });
    const tampered = resolvedAction();
    tampered.browserCapture.engine.executableDigest = sha256("replacement");
    await expect(
      registration.execute({
        runId: "run-1",
        stepId: "browser",
        attempt: 1,
        attemptFence: "fence-1",
        inputs: { targetId: "target-1" },
        version: {} as Parameters<typeof registration.execute>[0]["version"],
        resolvedAction: tampered,
        sourceExecutions: {},
      }),
    ).rejects.toThrow("no longer matches its pin");
  });
});
