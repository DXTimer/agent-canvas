import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { canonicalWorkflowJson } from "@agent-canvas/shared";
import type {
  BrowserEvidenceReceiptV1,
  BrowserResolvedActionSnapshotV1,
} from "./browser-action-contracts";
import { createLocalBrowserArtifactWriter } from "./browser-artifact-writer";
import type { BrowserActionContextPort } from "./browser-actions";
import {
  createBrowserProductionComponents,
  type BrowserProductionComponents,
} from "./browser-production";

const live = process.env.AGENT_CANVAS_LIVE_BROWSER_CAPTURE === "1";
const liveTest = live ? test : test.skip;
const chromeExecutablePath = process.env.AGENT_CANVAS_CHROME_EXECUTABLE;
const chromeTrustedRoot = process.env.AGENT_CANVAS_CHROME_TRUSTED_ROOT;
const outputDirectory = process.env.AGENT_CANVAS_BROWSER_EVIDENCE_OUTPUT_DIR;

let repositoryRoot: string | undefined;
let revision: string | undefined;
let source: string | undefined;
let components: BrowserProductionComponents | undefined;
let targetServerPort: number | undefined;
let productionContexts: BrowserActionContextPort | undefined;
let productionGitPath: string | undefined;

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function sha256(value: Buffer | string) {
  return createHash("sha256").update(value).digest("hex");
}

async function reservePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Live test port is unavailable.");
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

function composeProductionComponents() {
  if (
    !productionContexts ||
    !productionGitPath ||
    !targetServerPort ||
    !chromeExecutablePath ||
    !chromeTrustedRoot ||
    !outputDirectory
  ) {
    throw new Error("Production browser target configuration is unavailable.");
  }
  const configured = createBrowserProductionComponents({
    contexts: productionContexts,
    artifacts: createLocalBrowserArtifactWriter(resolve(outputDirectory, "production-artifacts")),
    configuration: {
      gitExecutablePath: productionGitPath,
      targetServerPort,
      runtime: {
        chromeExecutablePath,
        trustedExecutableRoots: [chromeTrustedRoot],
      },
      targets: [
        {
          targetId: "production-page",
          contextId: "production-context",
          trackedHtmlPath: "evidence.html",
        },
      ],
    },
  });
  if (!configured) throw new Error("Production browser target was not configured.");
  return configured;
}

beforeAll(async () => {
  if (!live) return;
  if (!chromeExecutablePath || !chromeTrustedRoot || !outputDirectory) {
    throw new Error(
      "Production browser target live test requires trusted Chrome paths and an output directory.",
    );
  }
  const gitPath = Bun.which("git");
  if (!gitPath) throw new Error("Production browser target live test requires git.");
  repositoryRoot = mkdtempSync(join(tmpdir(), "browser-production-live-"));
  git(repositoryRoot, "init", "--quiet");
  git(repositoryRoot, "config", "user.name", "Browser Evidence Acceptance");
  git(repositoryRoot, "config", "user.email", "browser-evidence@example.invalid");
  source = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <title>Tracked production browser target</title>
    <style>body { background: #fff; color: #111; font: 32px sans-serif; }</style>
  </head>
  <body>
    <main>
      <h1 id="agent-canvas-browser-evidence-marker">Production tracked target</h1>
      <p>These bytes came from the exact Git object selected by the daemon.</p>
    </main>
  </body>
</html>`;
  writeFileSync(join(repositoryRoot, "evidence.html"), source);
  git(repositoryRoot, "add", "evidence.html");
  git(repositoryRoot, "commit", "--quiet", "-m", "tracked browser document");
  revision = git(repositoryRoot, "rev-parse", "HEAD");
  productionContexts = {
    resolve: async ({ contextId, contextRevisionId }) => {
      if (!repositoryRoot) throw new Error("Repository is unavailable.");
      const actualRevision = git(repositoryRoot, "rev-parse", "HEAD");
      if (contextId !== "production-context" || contextRevisionId !== actualRevision) {
        throw new Error("Context identity does not match the actual checkout.");
      }
      if (git(repositoryRoot, "status", "--porcelain")) {
        throw new Error("Context is dirty.");
      }
      return {
        hostId: "local",
        contextId,
        contextRevisionId: actualRevision,
        rootPath: repositoryRoot,
      };
    },
  };
  mkdirSync(outputDirectory, { recursive: true, mode: 0o700 });
  productionGitPath = realpathSync(gitPath);
  targetServerPort = await reservePort();
  components = composeProductionComponents();
});

afterAll(async () => {
  await components?.close();
  if (repositoryRoot) rmSync(repositoryRoot, { recursive: true, force: true });
});

liveTest(
  "executes a pre-restart target after production registry recreation on its stable port",
  async () => {
    if (!components || !revision || !source) throw new Error("Live components are unavailable.");
    let registration = components.registration;
    const version = {
      executable: {
        dataBindings: [
          {
            id: "target-binding",
            source: { kind: "workflow_input", inputId: "browserTarget" },
            target: { kind: "step_input", stepId: "browser", inputId: "targetId" },
          },
        ],
      },
    } as unknown as Parameters<typeof registration.resolve>[0]["version"];
    const resolvedAction = (await registration.resolve({
      request: {
        workflowId: "production-browser-target-live",
        inputs: { browserTarget: "production-page" },
        execution: {
          contextId: "production-context",
          contextRevisionId: revision,
          providerInstanceId: "local-browser",
          runtimeMode: "approval-required",
        },
      },
      step: { id: "browser" } as Parameters<typeof registration.resolve>[0]["step"],
      version,
      runPurpose: "evaluation",
      evaluationMode: "real_provider",
    })) as BrowserResolvedActionSnapshotV1;
    expect(resolvedAction.browserCapture.target).toMatchObject({
      bindingId: "production-page",
      contextId: "production-context",
      contextRevisionId: revision,
      marker: {
        selector: "#agent-canvas-browser-evidence-marker",
        expectedText: "Production tracked target",
      },
      sourceDigest: sha256(source),
    });
    const targetBeforeRestart = resolvedAction.browserCapture.target;
    await components.close();
    components = composeProductionComponents();
    registration = components.registration;
    const result = await registration.execute({
      runId: "production-browser-target-live",
      stepId: "browser",
      attempt: 1,
      attemptFence: "production-browser-target-live-fence",
      inputs: { targetId: "production-page", captureVideo: false },
      version,
      resolvedAction,
      sourceExecutions: {},
    });
    const receipt = result.outputs.browserEvidence as BrowserEvidenceReceiptV1;
    expect(receipt.target.sourceDigest).toBe(sha256(source));
    expect(receipt.target.url).toBe(targetBeforeRestart.url);
    expect(receipt.target.url).toContain(`/production-page/${revision}/${sha256(source)}.html`);
    expect(receipt.page.expectedMarkerDigest).toBe(sha256("Production tracked target"));
    expect(receipt.page.observedMarkerDigest).toBe(receipt.page.expectedMarkerDigest);
    expect(receipt.applicability).toEqual({
      kind: "context_revision",
      contextId: "production-context",
      revisionId: revision,
    });
    expect(result.artifacts?.[0]?.kind).toBe("screenshot");
    writeFileSync(
      resolve(outputDirectory as string, "production-target-acceptance.json"),
      `${canonicalWorkflowJson({
        provider: "Google Chrome for Testing via staged playwright-core",
        sourceProducer: "daemon_tracked_git_document",
        context: receipt.applicability,
        target: {
          bindingId: receipt.target.bindingId,
          sourceDigest: receipt.target.sourceDigest,
          targetDigest: receipt.target.targetDigest,
          markerSelector: receipt.page.markerSelector,
          expectedMarkerDigest: receipt.page.expectedMarkerDigest,
          observedMarkerDigest: receipt.page.observedMarkerDigest,
        },
        implementation: {
          adapter: receipt.adapter,
          browserVersion: receipt.engine.browserVersion,
          engineExecutableDigest: receipt.engine.executableDigest,
          engineRuntimeDigest: receipt.engine.runtimeDigest,
          implementationDigest: receipt.implementationDigest,
        },
        network: receipt.network,
        restartRecovery: {
          resolvedBeforeRegistryRestart: true,
          executedAfterRegistryRecreation: true,
          stableTargetUrl: receipt.target.url === targetBeforeRestart.url,
        },
        screenshot: {
          digest: receipt.screenshot.digest,
          bytes: receipt.screenshot.bytes,
          mediaType: receipt.screenshot.mediaType,
          durableUri: result.artifacts?.[0]?.uri,
        },
      })}\n`,
      { mode: 0o600 },
    );
  },
  120_000,
);
