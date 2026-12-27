import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { afterEach, describe, expect, test } from "bun:test";
import type { BrowserActionContextPort } from "./browser-actions";
import { createTrackedBrowserTargetRegistry } from "./tracked-browser-targets";

const roots: string[] = [];
const registries: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(registries.splice(0).map((registry) => registry.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sha256(value: Buffer | string) {
  return createHash("sha256").update(value).digest("hex");
}

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function repository() {
  const root = mkdtempSync(join(tmpdir(), "tracked-browser-target-"));
  roots.push(root);
  git(root, "init", "--quiet");
  git(root, "config", "user.name", "Browser Evidence Test");
  git(root, "config", "user.email", "browser-evidence@example.invalid");
  return root;
}

function document(marker: string, body: string) {
  return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Tracked target</title></head>
  <body>
    <main>
      <h1 id="agent-canvas-browser-evidence-marker">${marker}</h1>
      <p>${body}</p>
    </main>
  </body>
</html>`;
}

function commitDocument(root: string, source: string) {
  writeFileSync(join(root, "evidence.html"), source);
  git(root, "add", "evidence.html");
  git(root, "commit", "--quiet", "-m", "browser evidence source");
  return git(root, "rev-parse", "HEAD");
}

function gitExecutablePath() {
  const path = Bun.which("git");
  if (!path) throw new Error("git is unavailable");
  return realpathSync(path);
}

async function reservePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test port is unavailable");
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

describe("tracked browser target registry", () => {
  test("derives URL, marker, and digest from immutable bytes at the actual context revision", async () => {
    const root = repository();
    const sourceA = document("Release A", "committed A");
    const revisionA = commitDocument(root, sourceA);
    let currentRevision = revisionA;
    const contexts: BrowserActionContextPort = {
      resolve: async ({ contextId, contextRevisionId }) => {
        expect(contextId).toBe("context-1");
        if (contextRevisionId !== currentRevision)
          throw new Error("context revision is not current");
        return { hostId: "local", contextId, contextRevisionId: currentRevision, rootPath: root };
      },
    };
    const registry = createTrackedBrowserTargetRegistry({
      contexts,
      gitExecutablePath: gitExecutablePath(),
      listenPort: await reservePort(),
      definitions: [
        { targetId: "release-page", contextId: "context-1", trackedHtmlPath: "evidence.html" },
      ],
    });
    registries.push(registry);

    // A dirty working-tree replacement must not influence the source read.
    writeFileSync(join(root, "evidence.html"), document("Uncommitted", "not evidence"));
    const targetA = await registry.targets.resolve({
      targetId: "release-page",
      contextId: "context-1",
      contextRevisionId: revisionA,
    });
    const responseA = await fetch(targetA.url);
    const bytesA = Buffer.from(await responseA.arrayBuffer());
    expect(responseA.status).toBe(200);
    expect(bytesA.toString("utf8")).toBe(sourceA);
    expect(targetA).toMatchObject({
      bindingId: "release-page",
      contextId: "context-1",
      contextRevisionId: revisionA,
      marker: {
        selector: "#agent-canvas-browser-evidence-marker",
        expectedText: "Release A",
      },
      sourceDigest: sha256(sourceA),
    });
    expect(new URL(targetA.url).hostname).toBe("127.0.0.1");
    expect(new URL(targetA.url).search).toBe("");

    const sourceB = document("Release B", "committed B");
    const revisionB = commitDocument(root, sourceB);
    currentRevision = revisionB;
    const targetB = await registry.targets.resolve({
      targetId: "release-page",
      contextId: "context-1",
      contextRevisionId: revisionB,
    });
    expect(targetB.sourceDigest).toBe(sha256(sourceB));
    expect(targetB.url).not.toBe(targetA.url);
    // Already materialized evidence bytes remain available after HEAD advances.
    expect(await (await fetch(targetA.url)).text()).toBe(sourceA);
    expect(await (await fetch(targetB.url)).text()).toBe(sourceB);

    const stablePort = new URL(targetB.url).port;
    await registry.close();
    const restarted = createTrackedBrowserTargetRegistry({
      contexts,
      gitExecutablePath: gitExecutablePath(),
      listenPort: Number(stablePort),
      definitions: [
        { targetId: "release-page", contextId: "context-1", trackedHtmlPath: "evidence.html" },
      ],
    });
    registries.push(restarted);
    const restartedTargetB = await restarted.targets.resolve({
      targetId: "release-page",
      contextId: "context-1",
      contextRevisionId: revisionB,
    });
    expect(restartedTargetB).toEqual(targetB);
  });

  test("fails closed for unregistered, mismatched, mutable, and unmarked definitions", async () => {
    const root = repository();
    const revision = commitDocument(root, "<!doctype html><html><body>no marker</body></html>");
    const contexts: BrowserActionContextPort = {
      resolve: async ({ contextId, contextRevisionId }) => ({
        hostId: "local",
        contextId,
        contextRevisionId: contextRevisionId as string,
        rootPath: root,
      }),
    };
    const registry = createTrackedBrowserTargetRegistry({
      contexts,
      gitExecutablePath: gitExecutablePath(),
      listenPort: await reservePort(),
      definitions: [{ targetId: "page", contextId: "context-1", trackedHtmlPath: "evidence.html" }],
    });
    registries.push(registry);

    expect(() =>
      registry.register({
        targetId: "page",
        contextId: "context-1",
        trackedHtmlPath: "other.html",
      }),
    ).toThrow("cannot be replaced");
    expect(() =>
      registry.register({
        targetId: "escape",
        contextId: "context-1",
        trackedHtmlPath: "../page.html",
      }),
    ).toThrow("repository-relative .html path");
    await expect(
      registry.targets.resolve({
        targetId: "unknown",
        contextId: "context-1",
        contextRevisionId: revision,
      }),
    ).rejects.toThrow("not registered");
    await expect(
      registry.targets.resolve({
        targetId: "page",
        contextId: "context-2",
        contextRevisionId: revision,
      }),
    ).rejects.toThrow("not registered");
    await expect(
      registry.targets.resolve({
        targetId: "page",
        contextId: "context-1",
        contextRevisionId: revision,
      }),
    ).rejects.toThrow("exactly one visible");
  });

  test("rejects a tracked symlink even when its destination is valid HTML", async () => {
    const root = repository();
    writeFileSync(join(root, "actual.html"), document("Actual", "regular blob"));
    symlinkSync("actual.html", join(root, "linked.html"));
    git(root, "add", "actual.html", "linked.html");
    git(root, "commit", "--quiet", "-m", "tracked symlink");
    const revision = git(root, "rev-parse", "HEAD");
    const registry = createTrackedBrowserTargetRegistry({
      contexts: {
        resolve: async ({ contextId, contextRevisionId }) => ({
          hostId: "local",
          contextId,
          contextRevisionId: contextRevisionId as string,
          rootPath: root,
        }),
      },
      gitExecutablePath: gitExecutablePath(),
      listenPort: await reservePort(),
      definitions: [{ targetId: "linked", contextId: "context-1", trackedHtmlPath: "linked.html" }],
    });
    registries.push(registry);
    await expect(
      registry.targets.resolve({
        targetId: "linked",
        contextId: "context-1",
        contextRevisionId: revision,
      }),
    ).rejects.toThrow("not a symlink");
  });
});
