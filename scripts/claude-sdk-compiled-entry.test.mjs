import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claudeSdkPackageForTarget,
  ripgrepPathForTarget,
  writeCompiledDaemonEntry,
} from "./claude-sdk-compiled-entry.mjs";

const directories = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

test("fleet compile targets select the recipient's native package, not the controller's", () => {
  for (const [target, suffix, executableName] of [
    ["bun-darwin-arm64", "darwin-arm64", "claude"],
    ["bun-darwin-x64", "darwin-x64", "claude"],
    ["bun-linux-arm64", "linux-arm64", "claude"],
    ["bun-linux-x64", "linux-x64", "claude"],
    ["bun-linux-x64-baseline", "linux-x64", "claude"],
    ["bun-linux-arm64-musl", "linux-arm64-musl", "claude"],
    ["bun-windows-x64", "win32-x64", "claude.exe"],
  ]) {
    expect(claudeSdkPackageForTarget(target)).toEqual({
      packageName: `@anthropic-ai/claude-agent-sdk-${suffix}`,
      executableName,
    });
  }
  expect(() => claudeSdkPackageForTarget("bun-darwin-arm64-musl")).toThrow("Unsupported");
  expect(() => claudeSdkPackageForTarget("bun-linux-mips")).toThrow("Unsupported");
});

test("the fleet entry embeds the native executable and database-worker-compatible daemon entry", () => {
  const root = mkdtempSync(join(tmpdir(), "ac-sdk-fleet-entry-"));
  directories.push(root);
  const entry = writeCompiledDaemonEntry({
    root,
    directory: join(root, ".tmp", "entry"),
    target: "bun-darwin-arm64",
  });
  const source = readFileSync(entry, "utf8");
  expect(source).toContain("@anthropic-ai/claude-agent-sdk-darwin-arm64/claude");
  expect(source).toContain('with { type: "file" }');
  expect(source).toContain(ripgrepPathForTarget("bun-darwin-arm64"));
  expect(source).toContain("ripgrep-notices.txt");
  expect(source).toContain(
    "AGENT_CANVAS_RIPGREP_EXECUTABLE?.trim() || extractFromBunfs(nativeRipgrepExecutable)",
  );
  expect(source).toContain(
    "AGENT_CANVAS_CLAUDE_SDK_EXECUTABLE?.trim() || extractFromBunfs(nativeClaudeExecutable)",
  );
  expect(source).toContain('await import("../../packages/daemon/src/index.ts")');
});

test("ripgrep assets follow the recipient platform, including static Linux binaries", () => {
  for (const [target, directory, name] of [
    ["bun-darwin-arm64", "darwin-arm64", "rg"],
    ["bun-darwin-x64", "darwin-x64", "rg"],
    ["bun-linux-arm64", "linux-arm64", "rg"],
    ["bun-linux-x64-baseline", "linux-x64", "rg"],
    ["bun-linux-arm64-musl", "linux-arm64", "rg"],
    ["bun-windows-x64", "win32-x64", "rg.exe"],
    ["bun-windows-arm64", "win32-arm64", "rg.exe"],
  ])
    expect(ripgrepPathForTarget(target)).toEndWith(join("bin", directory, name));
  expect(() => ripgrepPathForTarget("bun-linux-mips")).toThrow("Unsupported");
});
