import { afterEach, expect, setSystemTime, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentReleaseMetadata, reportedReleaseMetadata, sourceReleaseId } from "./release";

test("uncommitted builds have distinct, stable identities without including local secrets", () => {
  const root = mkdtempSync(join(tmpdir(), "daemon-release-identity-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] })
      .toString()
      .trim();
  try {
    git("init");
    mkdirSync(join(root, "packages/daemon/src"), { recursive: true });
    const entry = join(root, "packages/daemon/src/index.ts");
    writeFileSync(entry, "export const version = 1;\n");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "initial",
    );
    const sha = git("rev-parse", "HEAD");
    const id = () => sourceReleaseId(root, "1.0.0", sha);
    const clean = id();
    expect(clean).toBe(`1.0.0-${sha.slice(0, 12)}`);
    writeFileSync(join(root, ".env"), "LOCAL_SECRET=not-a-build-input\n");
    expect(id()).toBe(clean);

    writeFileSync(entry, "export const version = 2;\n");
    const changed = id();
    expect(changed).not.toBe(clean);
    expect(id()).toBe(changed);
    git("add", "packages");
    expect(id()).toBe(changed);

    const added = join(root, "packages/daemon/src/feature.ts");
    writeFileSync(added, "export const enabled = true;\n");
    const withNewSource = id();
    expect(withNewSource).not.toBe(changed);
    writeFileSync(added, "export const enabled = false;\n");
    expect(id()).not.toBe(withNewSource);
    rmSync(added);
    expect(id()).toBe(changed);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("large binary changes retain complete, stable source release identities", () => {
  const root = mkdtempSync(join(tmpdir(), "daemon-release-large-diff-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
  try {
    git("init");
    mkdirSync(join(root, "packages/assets"), { recursive: true });
    const asset = join(root, "packages/assets/icon.bin");
    writeFileSync(asset, Buffer.alloc(1));
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "initial",
    );
    const sha = git("rev-parse", "HEAD").toString().trim();
    const content = randomBytes(2 * 1024 * 1024);
    content[0] = 0;
    writeFileSync(asset, content);
    const diff = git("diff", "--no-ext-diff", "--no-textconv", "--binary", "HEAD");
    expect(diff.length).toBeGreaterThan(1024 * 1024);
    const expected = `1.0.0-${sha.slice(0, 12)}-dev-${createHash("sha256").update(diff).digest("hex").slice(0, 12)}`;
    expect(sourceReleaseId(root, "1.0.0", sha)).toBe(expected);
    git("add", "packages");
    expect(sourceReleaseId(root, "1.0.0", sha)).toBe(expected);

    content[content.length - 1] ^= 1;
    writeFileSync(asset, content);
    expect(sourceReleaseId(root, "1.0.0", sha)).not.toBe(expected);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

afterEach(() => {
  setSystemTime();
});

test("the reported release is probed once a minute, not once a call", () => {
  // `currentReleaseMetadata` spawns `git rev-parse` when there is no installed
  // manifest, and this sits behind the local host record that `listHosts()`
  // builds. Forty-odd callers asking for the host list must not mean forty-odd
  // subprocesses.
  setSystemTime(new Date("2026-08-31T00:00:00.000Z"));
  const first = reportedReleaseMetadata();
  const second = reportedReleaseMetadata();

  // Same object, so nothing was recomputed.
  expect(second).toBe(first);

  setSystemTime(new Date("2026-08-31T00:00:30.000Z"));
  expect(reportedReleaseMetadata()).toBe(first);

  setSystemTime(new Date("2026-08-31T00:01:01.000Z"));
  const afterExpiry = reportedReleaseMetadata();
  expect(afterExpiry).not.toBe(first);
  // Held briefly rather than forever precisely so this re-probe happens: in a
  // source checkout the id tracks the working tree, which is what the control
  // app compares a remote against to offer an update. Identity matches here
  // because the tree did not move; `createdAt` is a clock read and does not.
  expect(afterExpiry.id).toBe(first.id);
  expect(afterExpiry.gitSha).toBe(first.gitSha);
});

test("the build path is never served from the cache", () => {
  // `buildDaemonReleaseArtifact` asks a different question — what is in the
  // tree I am about to compile — and stamps the artifact with the answer.
  setSystemTime(new Date("2026-08-31T00:00:00.000Z"));
  const reported = reportedReleaseMetadata();
  const fresh = currentReleaseMetadata();

  expect(fresh).not.toBe(reported);
  expect(fresh.id).toBe(reported.id);
});
