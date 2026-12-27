import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { isWtProvisioned, wtProvisioningConfigPath } from "./wt-provisioning";

function git(args: string[], cwd: string) {
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

test("matches wt ancestor config lookup and rejects an invalid closest config", () => {
  const root = mkdtempSync(join(tmpdir(), "agent-canvas-wt-config-"));
  const project = join(root, "group", "project");
  mkdirSync(join(root, ".wt"), { recursive: true });
  mkdirSync(project, { recursive: true });
  const parentConfig = join(root, ".wt", "worktrees.json");
  writeFileSync(parentConfig, "{}\n");

  expect(wtProvisioningConfigPath(project)).toBe(parentConfig);
  expect(isWtProvisioned(project)).toBe(true);

  mkdirSync(join(project, ".wt"));
  writeFileSync(join(project, ".wt", "worktrees.json"), "not json\n");
  expect(isWtProvisioned(project)).toBe(false);
});

test("recognizes wt's legacy Cursor fallback", () => {
  const project = mkdtempSync(join(tmpdir(), "agent-canvas-wt-legacy-"));
  mkdirSync(join(project, ".cursor"));
  const legacyConfig = join(project, ".cursor", "worktrees.json");
  writeFileSync(legacyConfig, "{}\n");

  expect(wtProvisioningConfigPath(project)).toBe(legacyConfig);
});

test("finds provisioning added to the main checkout after a linked worktree was created", () => {
  const root = mkdtempSync(join(tmpdir(), "agent-canvas-wt-linked-"));
  const main = join(root, "main");
  const linked = join(root, "linked");
  mkdirSync(main);
  git(["init", "-b", "main"], main);
  git(["config", "user.email", "agent-canvas@example.test"], main);
  git(["config", "user.name", "Agent Canvas"], main);
  writeFileSync(join(main, "README.md"), "# repo\n");
  git(["add", "README.md"], main);
  git(["commit", "-m", "initial"], main);
  git(["worktree", "add", "-b", "old-worktree", linked], main);

  mkdirSync(join(main, ".wt"));
  const mainConfig = join(main, ".wt", "worktrees.json");
  writeFileSync(mainConfig, "{}\n");

  expect(realpathSync(wtProvisioningConfigPath(linked)!)).toBe(realpathSync(mainConfig));
  expect(isWtProvisioned(linked)).toBe(true);
});
