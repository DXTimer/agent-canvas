import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { canonicalWorkflowJson } from "@agent-canvas/shared";
import type {
  BrowserCaptureTargetV1,
  BrowserEvidenceReceiptV1,
  BrowserResolvedActionSnapshotV1,
} from "./browser-action-contracts";
import { createLocalBrowserArtifactWriter } from "./browser-artifact-writer";
import { createBrowserActionRegistration } from "./browser-actions";
import { createPlaywrightBrowserCapturePort } from "./browser-capture-adapter";

const live = process.env.AGENT_CANVAS_LIVE_BROWSER_CAPTURE === "1";
const liveTest = live ? test : test.skip;
const chromeExecutablePath = process.env.AGENT_CANVAS_CHROME_EXECUTABLE;
const chromeTrustedRoot = process.env.AGENT_CANVAS_CHROME_TRUSTED_ROOT;
const ffmpegExecutablePath = process.env.AGENT_CANVAS_FFMPEG_EXECUTABLE;
const ffmpegTrustedRoot = process.env.AGENT_CANVAS_FFMPEG_TRUSTED_ROOT;
const outputDirectory = process.env.AGENT_CANVAS_BROWSER_EVIDENCE_OUTPUT_DIR;
const revisionA = process.env.AGENT_CANVAS_BROWSER_REVISION_A;
const revisionB = process.env.AGENT_CANVAS_BROWSER_REVISION_B;

let server: ReturnType<typeof Bun.serve> | undefined;
let mutationCount = 0;
let subresourceRequestCount = 0;

function html(revision: string, port: number) {
  return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Browser evidence ${revision}</title></head>
  <body>
    <main>
      <h1 id="marker">Clean revision ${revision}</h1>
      <output id="frame">0</output>
    </main>
    <script src="/app.js"></script>
    <script>
      let frame = 0;
      setInterval(() => { document.querySelector('#frame').textContent = String(++frame); }, 125);
      fetch('/mutate', { method: 'POST' }).catch(() => undefined);
      fetch('http://203.0.113.1/blocked-external-probe').catch(() => undefined);
      const socket = new WebSocket('ws://127.0.0.1:${port}/blocked-socket');
      socket.addEventListener('error', () => undefined);
    </script>
  </body>
</html>`;
}

beforeAll(() => {
  if (!live) return;
  if (
    !chromeExecutablePath ||
    !chromeTrustedRoot ||
    !ffmpegExecutablePath ||
    !ffmpegTrustedRoot ||
    !outputDirectory ||
    !revisionA ||
    !revisionB
  ) {
    throw new Error(
      "Live browser capture requires trusted Chrome/FFmpeg paths, output directory, and both revision ids.",
    );
  }
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/mutate" && request.method === "POST") {
        mutationCount += 1;
        return new Response("mutated");
      }
      if (url.pathname === "/app.js") {
        subresourceRequestCount += 1;
        return new Response("document.body.dataset.unpinned = 'true'", {
          headers: { "content-type": "text/javascript" },
        });
      }
      const marker = url.pathname === "/head-b" ? revisionB : revisionA;
      return new Response(html(marker as string, server?.port ?? 0), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });
});

afterAll(async () => {
  await server?.stop(true);
});

function sha256(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

function target(revisionId: string, targetId: string): BrowserCaptureTargetV1 {
  if (!server) throw new Error("Live browser fixture is not initialized.");
  if (!server.port) throw new Error("Live browser fixture did not bind a port.");
  const pathname = targetId === "head-b" ? "/head-b" : "/head-a";
  return {
    bindingId: targetId,
    contextId: "browser-evidence-fixture",
    contextRevisionId: revisionId,
    url: `http://127.0.0.1:${server.port}${pathname}`,
    marker: { selector: "#marker", expectedText: revisionId },
    sourceDigest: sha256(html(revisionId, server.port)),
  };
}

async function capture(revisionId: string, targetId: string, captureVideo: boolean) {
  if (
    !server ||
    !chromeExecutablePath ||
    !chromeTrustedRoot ||
    !ffmpegExecutablePath ||
    !ffmpegTrustedRoot ||
    !outputDirectory
  ) {
    throw new Error("Live browser fixture is not initialized.");
  }
  const registration = createBrowserActionRegistration({
    contexts: {
      resolve: async ({ contextId, contextRevisionId }) => ({
        hostId: "local",
        contextId,
        contextRevisionId: contextRevisionId as string,
        rootPath: process.cwd(),
      }),
    },
    targets: {
      resolve: async (input) => target(input.contextRevisionId, input.targetId),
    },
    capture: createPlaywrightBrowserCapturePort({
      chromeExecutablePath,
      ffmpegExecutablePath,
      trustedExecutableRoots: [chromeTrustedRoot, ffmpegTrustedRoot],
      bounds: {
        timeoutMs: 20_000,
        videoDurationMs: 1_500,
        videoFramesPerSecond: 4,
      },
    }),
    artifacts: createLocalBrowserArtifactWriter(resolve(outputDirectory, "artifacts")),
  });
  const version = {
    executable: {
      dataBindings: [
        {
          id: "target-binding",
          source: { kind: "workflow_input", inputId: "browserTarget" },
          target: { kind: "step_input", stepId: "browser-capture", inputId: "targetId" },
        },
      ],
    },
  } as unknown as Parameters<typeof registration.resolve>[0]["version"];
  const resolvedAction = (await registration.resolve({
    request: {
      workflowId: "live-browser-evidence",
      inputs: { browserTarget: targetId },
      execution: {
        contextId: "browser-evidence-fixture",
        contextRevisionId: revisionId,
        providerInstanceId: "local-browser",
        runtimeMode: "approval-required",
      },
    },
    step: { id: "browser-capture" } as Parameters<typeof registration.resolve>[0]["step"],
    version,
    runPurpose: "evaluation",
    evaluationMode: "real_provider",
  })) as BrowserResolvedActionSnapshotV1;
  return await registration.execute({
    runId: `live-${revisionId}`,
    stepId: "browser-capture",
    attempt: 1,
    attemptFence: `fence-${revisionId}`,
    inputs: { targetId, captureVideo },
    version,
    resolvedAction,
    sourceExecutions: {},
  });
}

liveTest(
  "captures exact trusted source bytes while denying mutation, cross-origin, and WebSocket traffic",
  async () => {
    mkdirSync(outputDirectory as string, { recursive: true, mode: 0o700 });
    const headA = await capture(revisionA as string, "head-a", true);
    const headB = await capture(revisionB as string, "head-b", false);
    const receiptA = headA.outputs.browserEvidence as BrowserEvidenceReceiptV1;
    const receiptB = headB.outputs.browserEvidence as BrowserEvidenceReceiptV1;
    expect(receiptA.engine.browserVersion).toMatch(/^\d+\./u);
    expect(receiptA.adapter.libraryVersion).toBe("1.63.0");
    expect(receiptA.adapter.packageDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(receiptA.adapter.executionIsolation).toBe("daemon_private_read_only_stage");
    expect(receiptA.adapter.replacementProtected).toBe(true);
    expect(receiptA.adapter.protectionScope).toBe("untrusted_workflow_and_browser_process");
    expect(receiptA.engine.runtimeDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(receiptA.engine.trustBoundary).toBe("daemon_private_staged_copy");
    expect(receiptA.engine.replacementProtected).toBe(true);
    expect(receiptA.engine.protectionScope).toBe("untrusted_workflow_and_browser_process");
    expect(receiptA.video?.encoderReplacementProtected).toBe(false);
    expect(receiptA.video?.encoderTrustBoundary).toBe(
      "daemon_private_staged_executable_with_trusted_host_dynamic_libraries",
    );
    expect(receiptA.video?.mediaType).toBe("video/mp4");
    expect(receiptA.network.scope).toBe("browser_context_http_and_websocket");
    expect(receiptA.network.documentPolicy).toBe("single_self_contained_main_document");
    expect(receiptA.network.externalNetworkAllowed).toBe(false);
    expect(receiptA.network.processNetworkSandboxed).toBe(false);
    expect(receiptA.network.deniedUnsafeMethodCount).toBeGreaterThan(0);
    expect(receiptA.network.deniedCrossOriginCount).toBeGreaterThan(0);
    expect(receiptA.network.deniedWebSocketCount).toBeGreaterThan(0);
    expect(receiptA.network.deniedSubresourceCount).toBeGreaterThan(0);
    expect(mutationCount).toBe(0);
    expect(subresourceRequestCount).toBe(0);
    expect(receiptA.target.sourceDigest).toBe(target(revisionA as string, "head-a").sourceDigest);
    expect(receiptA.applicability.revisionId).toBe(revisionA as string);
    expect(receiptB.applicability.revisionId).toBe(revisionB as string);
    expect(receiptA.screenshot.digest).not.toBe(receiptB.screenshot.digest);
    writeFileSync(
      resolve(outputDirectory as string, "head-a-browser-receipt.json"),
      `${canonicalWorkflowJson(receiptA)}\n`,
      { mode: 0o600 },
    );
    writeFileSync(
      resolve(outputDirectory as string, "head-b-browser-receipt.json"),
      `${canonicalWorkflowJson(receiptB)}\n`,
      { mode: 0o600 },
    );
    writeFileSync(
      resolve(outputDirectory as string, "live-browser-summary.json"),
      `${canonicalWorkflowJson({
        provider: "Google Chrome for Testing",
        engineVersion: receiptA.engine.browserVersion,
        engineExecutableDigest: receiptA.engine.executableDigest,
        adapter: receiptA.adapter,
        implementationDigest: receiptA.implementationDigest,
        target: receiptA.target,
        headA: {
          revisionId: receiptA.applicability.revisionId,
          screenshotDigest: receiptA.screenshot.digest,
          videoDigest: receiptA.video?.digest,
        },
        headB: {
          revisionId: receiptB.applicability.revisionId,
          screenshotDigest: receiptB.screenshot.digest,
        },
        readOnlyNetworkPolicy: receiptA.network,
        mutationCount,
        subresourceRequestCount,
      })}\n`,
      { mode: 0o600 },
    );
  },
  120_000,
);
