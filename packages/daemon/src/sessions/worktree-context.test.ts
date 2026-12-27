import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expect, test } from "bun:test";
import type { FilesystemContextRecord } from "@agent-canvas/shared";
import { inferFilesystemContext } from "../contexts/git-context";
import { commandPath } from "../system/commands";
import {
  createSessionWorktreeContext,
  describeWtSetupErrors,
  reprovisionSessionWorktree,
} from "./worktree-context";

function git(args: string[], cwd: string) {
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

test("an explicit worktree base starts from that reference instead of the source checkout", async () => {
  const root = mkdtempSync(join(tmpdir(), "automation-base-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  try {
    git(["init", "-b", "main"], repo);
    git(["config", "user.email", "test@example.test"], repo);
    git(["config", "user.name", "Test"], repo);
    writeFileSync(join(repo, "README.md"), "base");
    git(["add", "."], repo);
    git(["commit", "-m", "base"], repo);
    git(["checkout", "-b", "feature"], repo);
    writeFileSync(join(repo, "README.md"), "feature");
    git(["commit", "-am", "feature"], repo);
    const infer = (path: string) =>
      inferFilesystemContext(path, { hostId: "local", assertPathApproved: () => {} });
    const context = await createSessionWorktreeContext({
      baseContext: infer(repo),
      request: { prompt: "Check", worktree: { create: true, baseRef: "main" } },
      sessionId: "explicit-base-session",
      title: "Check",
      assertLocalWritable: () => {},
      assertLocalPathApproved: () => {},
      inferContext: infer,
      persistContext: () => {},
      wtPath: "",
    });
    expect(readFileSync(join(context.path, "README.md"), "utf8")).toBe("base");
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("feature");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(!commandPath("wt"))(
  "wt retries a launch interrupted after establishing its explicit base branch",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "automation-partial-branch-"));
    const repo = join(root, "repo");
    mkdirSync(repo);
    try {
      git(["init", "-b", "main"], repo);
      git(["config", "user.email", "test@example.test"], repo);
      git(["config", "user.name", "Test"], repo);
      mkdirSync(join(repo, ".wt"));
      writeFileSync(join(repo, ".wt/worktrees.json"), "{}\n");
      writeFileSync(join(repo, "README.md"), "base");
      git(["add", "."], repo);
      git(["commit", "-m", "base"], repo);
      git(["branch", "agent-canvas/check-partialb", "main"], repo);
      const infer = (path: string) =>
        inferFilesystemContext(path, { hostId: "local", assertPathApproved: () => {} });
      const context = await createSessionWorktreeContext({
        baseContext: infer(repo),
        request: { prompt: "Check", worktree: { create: true, baseRef: "main" } },
        sessionId: "partialbranch-session",
        title: "Check",
        assertLocalWritable: () => {},
        assertLocalPathApproved: () => {},
        inferContext: infer,
        persistContext: () => {},
        wtPath: commandPath("wt"),
      });
      expect(context.repo?.branch).toBe("agent-canvas/check-partialb");
      expect(readFileSync(join(context.path, "README.md"), "utf8")).toBe("base");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("created worktree contexts are marked as agent-canvas managed", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-canvas-worktree-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(["init", "-b", "main"], repo);
  git(["config", "user.email", "agent-canvas@example.test"], repo);
  git(["config", "user.name", "Agent Canvas"], repo);
  writeFileSync(join(repo, "README.md"), "# repo\n");
  git(["add", "README.md"], repo);
  git(["commit", "-m", "initial"], repo);

  const persisted: FilesystemContextRecord[] = [];
  const baseContext = inferFilesystemContext(repo, {
    hostId: "host-1",
    assertPathApproved: () => undefined,
  });
  const context = await createSessionWorktreeContext({
    baseContext,
    request: { prompt: "Build the feature", worktree: { create: true } },
    sessionId: "session-1234567890",
    title: "Build the feature",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
    inferContext: (path) =>
      inferFilesystemContext(path, {
        hostId: "host-1",
        assertPathApproved: () => undefined,
      }),
    persistContext: (item) => persisted.push(item),
    wtPath: "",
  });

  expect(context.type).toBe("repo_worktree");
  expect(context.ownerSessionId).toBe("session-1234567890");
  expect(context.createdFromContextId).toBe(baseContext.id);
  expect(context.managedBy).toBe("agent-canvas");
  expect(context.cleanupPolicy).toBe("retain");
  expect(persisted[0]).toEqual(context);
  expect(dirname(context.path)).toEndWith("/worktrees");
  expect(basename(context.path).length).toBeLessThanOrEqual(22);
  expect(context.repo?.branch).toBe("agent-canvas/build-the-feature-session1");

  const retried = await createSessionWorktreeContext({
    baseContext,
    request: { prompt: "A different generated name", worktree: { create: true } },
    sessionId: "session-1234567890",
    title: "A different generated name",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
    inferContext: (path) =>
      inferFilesystemContext(path, {
        hostId: "host-1",
        assertPathApproved: () => undefined,
      }),
    persistContext: (item) => persisted.push(item),
    wtPath: "",
  });
  expect(retried.path).toBe(context.path);
  expect(retried.repo?.branch).toBe(context.repo?.branch);
});

test("wt-backed creation requires project provisioning before creating a worktree", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-canvas-wt-required-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(["init", "-b", "main"], repo);
  git(["config", "user.email", "agent-canvas@example.test"], repo);
  git(["config", "user.name", "Agent Canvas"], repo);
  writeFileSync(join(repo, "README.md"), "# repo\n");
  git(["add", "README.md"], repo);
  git(["commit", "-m", "initial"], repo);
  const baseContext = inferFilesystemContext(repo, {
    hostId: "host-1",
    assertPathApproved: () => undefined,
  });

  await expect(
    createSessionWorktreeContext({
      baseContext,
      request: { prompt: "Build the feature", worktree: { create: true } },
      sessionId: "session-unconfigured",
      title: "Build the feature",
      assertLocalWritable: () => undefined,
      assertLocalPathApproved: () => undefined,
      inferContext: (path) =>
        inferFilesystemContext(path, {
          hostId: "host-1",
          assertPathApproved: () => undefined,
        }),
      persistContext: () => undefined,
      wtPath: "/path/to/wt",
    }),
  ).rejects.toThrow("not configured for wt");
});

test.skipIf(!commandPath("wt"))(
  "the actual wt CLI creates and provisions the session worktree",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-canvas-wt-live-"));
    try {
      const repo = join(root, "repo");
      mkdirSync(repo);
      git(["init", "-b", "main"], repo);
      git(["config", "user.email", "agent-canvas@example.test"], repo);
      git(["config", "user.name", "Agent Canvas"], repo);
      writeFileSync(join(repo, "README.md"), "# repo\n");
      mkdirSync(join(repo, ".wt"));
      writeFileSync(
        join(repo, ".wt", "worktrees.json"),
        `${JSON.stringify({ "setup-worktree": ["touch .wt-provisioned"] })}\n`,
      );
      git(["add", "README.md", ".wt/worktrees.json"], repo);
      git(["commit", "-m", "initial"], repo);

      const baseContext = inferFilesystemContext(repo, {
        hostId: "host-1",
        assertPathApproved: () => undefined,
      });
      const context = await createSessionWorktreeContext({
        baseContext,
        request: { prompt: "Provision through wt", worktree: { create: true } },
        sessionId: "session-wt-live-123456",
        title: "Provision through wt",
        assertLocalWritable: () => undefined,
        assertLocalPathApproved: () => undefined,
        inferContext: (path) =>
          inferFilesystemContext(path, {
            hostId: "host-1",
            assertPathApproved: () => undefined,
          }),
        persistContext: () => undefined,
        wtPath: commandPath("wt"),
      });

      expect(context.type).toBe("repo_worktree");
      expect(existsSync(join(context.path, ".wt-provisioned"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!commandPath("wt"))(
  "the actual wt CLI provisions from main when the selected linked worktree predates the config",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-canvas-wt-linked-live-"));
    try {
      const main = join(root, "main");
      const linked = join(root, "linked");
      mkdirSync(main);
      git(["init", "-b", "main"], main);
      git(["config", "user.email", "agent-canvas@example.test"], main);
      git(["config", "user.name", "Agent Canvas"], main);
      writeFileSync(join(main, "README.md"), "# repo\n");
      git(["add", "README.md"], main);
      git(["commit", "-m", "initial"], main);
      git(["worktree", "add", "-b", "old-linked-worktree", linked], main);

      mkdirSync(join(main, ".wt"));
      writeFileSync(
        join(main, ".wt", "worktrees.json"),
        `${JSON.stringify({ "setup-worktree": ["touch .wt-provisioned-from-main"] })}\n`,
      );

      const baseContext = inferFilesystemContext(linked, {
        hostId: "host-1",
        assertPathApproved: () => undefined,
      });
      const context = await createSessionWorktreeContext({
        baseContext,
        request: { prompt: "Provision linked through wt", worktree: { create: true } },
        sessionId: "session-wt-linked-123456",
        title: "Provision linked through wt",
        assertLocalWritable: () => undefined,
        assertLocalPathApproved: () => undefined,
        inferContext: (path) =>
          inferFilesystemContext(path, {
            hostId: "host-1",
            assertPathApproved: () => undefined,
          }),
        persistContext: () => undefined,
        wtPath: commandPath("wt"),
      });

      expect(context.type).toBe("repo_worktree");
      expect(existsSync(join(context.path, ".wt-provisioned-from-main"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

// Provisioning failure rolls the worktree back, so the message built here is
// usually the only surviving record of what broke. These lock the parts that
// made a real incident (apollo-ios 2.3.0 vs 2.4.0) unreadable.

test("setup failure detail includes the failing command's stderr", () => {
  const detail = describeWtSetupErrors([
    {
      command: "cd mobile && make ios-codegen",
      exitCode: 2,
      stderr: "Error: Apollo Version Mismatch\nCLI version: 2.3.0\nApollo version: 2.4.0",
    },
  ]);

  expect(detail).toContain("cd mobile && make ios-codegen (exit 2)");
  expect(detail).toContain("Apollo Version Mismatch");
  expect(detail).toContain("CLI version: 2.3.0");
  expect(detail).toContain("Apollo version: 2.4.0");
});

test("setup errors with neither stream fall back to command and exit code", () => {
  expect(describeWtSetupErrors([{ command: "npm ci", exitCode: 1 }])).toBe("npm ci (exit 1)");
  expect(describeWtSetupErrors([{ command: "npm ci", exitCode: 1, stderr: "   " }])).toBe(
    "npm ci (exit 1)",
  );
  expect(describeWtSetupErrors([{}])).toBe("setup command (exit unknown)");
});

test("long stderr keeps both ends, because tools disagree on where the error goes", () => {
  const lines = Array.from({ length: 60 }, (_, index) => `line-${index + 1}`);
  const detail = describeWtSetupErrors([
    { command: "cd apps/backend && poetry install", exitCode: 1, stderr: lines.join("\n") },
  ]);

  expect(detail).toContain("line-1");
  expect(detail).toContain("line-60");
  expect(detail).toContain("lines omitted");
  expect(detail).not.toContain("line-30");
  expect(detail.length).toBeLessThan(2600);
});

test("a single enormous line is truncated by the character backstop", () => {
  const detail = describeWtSetupErrors([
    { command: "cd apps/web && bun install", exitCode: 1, stderr: "x".repeat(10_000) },
  ]);

  expect(detail).toContain("truncated");
  expect(detail.length).toBeLessThan(2700);
});

test("multiple setup errors render as separate blocks", () => {
  const detail = describeWtSetupErrors([
    { command: "first", exitCode: 1, stderr: "first failed" },
    { command: "second", exitCode: 2, stderr: "second failed" },
  ]);

  expect(detail).toBe("first (exit 1)\nfirst failed\n\nsecond (exit 2)\nsecond failed");
});

test("a command that diagnosed on stdout is reported, with its stream named", () => {
  // make recipes and many Go/Python CLIs print the failure to stdout and leave
  // stderr empty. wt reports both streams; showing only stderr reduced these to
  // a bare exit code. The header names the stream so nobody goes hunting for
  // the text in the wrong place.
  const detail = describeWtSetupErrors([
    {
      command: "cd mobile && make ios-codegen",
      exitCode: 2,
      stdout: "Apollo Version Mismatch\nCLI version: 2.3.0",
    },
  ]);

  expect(detail).toBe(
    "cd mobile && make ios-codegen (exit 2) — reported on stdout\nApollo Version Mismatch\nCLI version: 2.3.0",
  );
});

test("stderr wins over stdout when a command wrote to both", () => {
  const detail = describeWtSetupErrors([
    { command: "poetry install", exitCode: 1, stderr: "the real error", stdout: "progress noise" },
  ]);

  expect(detail).toBe("poetry install (exit 1)\nthe real error");
  expect(detail).not.toContain("progress noise");
  expect(detail).not.toContain("reported on stdout");
});

test("stdout is excerpted with the same bounds as stderr", () => {
  const detail = describeWtSetupErrors([
    {
      command: "go build ./...",
      exitCode: 1,
      stdout: Array.from({ length: 60 }, (_, i) => `out-${i + 1}`).join("\n"),
    },
  ]);

  expect(detail).toContain("out-1");
  expect(detail).toContain("out-60");
  expect(detail).toContain("lines omitted");
  expect(detail).not.toContain("out-30");
});

test("a deleted worktree is rebuilt at its own path with its branch and commits intact", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-canvas-reprovision-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(["init", "-b", "main"], repo);
  git(["config", "user.email", "agent-canvas@example.test"], repo);
  git(["config", "user.name", "Agent Canvas"], repo);
  writeFileSync(join(repo, "README.md"), "# repo\n");
  git(["add", "README.md"], repo);
  git(["commit", "-m", "initial"], repo);

  const inferHere = (path: string) =>
    inferFilesystemContext(path, { hostId: "host-1", assertPathApproved: () => undefined });
  const baseContext = inferHere(repo);
  const context = await createSessionWorktreeContext({
    baseContext,
    request: { prompt: "Recover me", worktree: { create: true } },
    sessionId: "session-abcdef12",
    title: "Recover me",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
    inferContext: inferHere,
    persistContext: () => undefined,
    wtPath: "",
  });

  // Work done in the worktree, then the worktree deleted out from under it —
  // exactly what happens when someone clears out a worktrees directory.
  writeFileSync(join(context.path, "finding.md"), "triage output\n");
  git(["add", "finding.md"], context.path);
  git(["commit", "-m", "session work"], context.path);
  const sessionCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: context.path,
    encoding: "utf8",
  }).trim();
  rmSync(context.path, { recursive: true, force: true });
  expect(existsSync(context.path)).toBe(false);

  const rebuilt = await reprovisionSessionWorktree({
    context,
    baseRepoRoot: repo,
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
    wtPath: "",
  });

  expect(rebuilt.path).toBe(context.path);
  expect(rebuilt.reattached).toBe(true);
  expect(rebuilt.branch).toBe(context.repo?.branch ?? "");
  // The point of rebuilding in place: the same path means the same context id
  // and the same Claude project key, so the session is resumable, not restarted.
  expect(inferHere(rebuilt.path).id).toBe(context.id);
  expect(existsSync(join(rebuilt.path, "finding.md"))).toBe(true);
  expect(
    execFileSync("git", ["rev-parse", "HEAD"], { cwd: rebuilt.path, encoding: "utf8" }).trim(),
  ).toBe(sessionCommit);

  rmSync(root, { recursive: true, force: true });
});

test("a branch that was deleted with its worktree is recreated from the default branch", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-canvas-reprovision-branchless-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(["init", "-b", "main"], repo);
  git(["config", "user.email", "agent-canvas@example.test"], repo);
  git(["config", "user.name", "Agent Canvas"], repo);
  writeFileSync(join(repo, "README.md"), "# repo\n");
  git(["add", "README.md"], repo);
  git(["commit", "-m", "initial"], repo);

  const inferHere = (path: string) =>
    inferFilesystemContext(path, { hostId: "host-1", assertPathApproved: () => undefined });
  const context = await createSessionWorktreeContext({
    baseContext: inferHere(repo),
    request: { prompt: "Gone entirely", worktree: { create: true } },
    sessionId: "session-fedcba21",
    title: "Gone entirely",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
    inferContext: inferHere,
    persistContext: () => undefined,
    wtPath: "",
  });
  const branch = context.repo?.branch ?? "";
  rmSync(context.path, { recursive: true, force: true });
  git(["worktree", "prune"], repo);
  git(["branch", "-D", branch], repo);

  const rebuilt = await reprovisionSessionWorktree({
    context,
    baseRepoRoot: repo,
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
    wtPath: "",
  });

  expect(rebuilt.reattached).toBe(false);
  expect(rebuilt.branch).toBe(branch);
  expect(rebuilt.branchedFrom).toBe("main");
  expect(existsSync(join(rebuilt.path, "README.md"))).toBe(true);

  rmSync(root, { recursive: true, force: true });
});

test("rebuilding refuses a workspace that is still on disk", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-canvas-reprovision-present-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(["init", "-b", "main"], repo);
  git(["config", "user.email", "agent-canvas@example.test"], repo);
  git(["config", "user.name", "Agent Canvas"], repo);
  writeFileSync(join(repo, "README.md"), "# repo\n");
  git(["add", "README.md"], repo);
  git(["commit", "-m", "initial"], repo);

  const inferHere = (path: string) =>
    inferFilesystemContext(path, { hostId: "host-1", assertPathApproved: () => undefined });
  const context = await createSessionWorktreeContext({
    baseContext: inferHere(repo),
    request: { prompt: "Still here", worktree: { create: true } },
    sessionId: "session-11112222",
    title: "Still here",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
    inferContext: inferHere,
    persistContext: () => undefined,
    wtPath: "",
  });

  await expect(
    reprovisionSessionWorktree({
      context,
      baseRepoRoot: repo,
      assertLocalWritable: () => undefined,
      assertLocalPathApproved: () => undefined,
      wtPath: "",
    }),
  ).rejects.toThrow("Session workspace already exists");

  rmSync(root, { recursive: true, force: true });
});
