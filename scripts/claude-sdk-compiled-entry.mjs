import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { binPathFor } from "@vscode/ripgrep-universal";

export const CLAUDE_SDK_EXECUTABLE_ENV = "AGENT_CANVAS_CLAUDE_SDK_EXECUTABLE";

export function claudeSdkNativePackage(platform = process.platform, arch = process.arch, libc) {
  if (arch !== "arm64" && arch !== "x64") {
    throw new Error(`Claude Agent SDK does not provide a native CLI for ${platform}-${arch}.`);
  }

  if (platform === "darwin") {
    return {
      packageName: `@anthropic-ai/claude-agent-sdk-darwin-${arch}`,
      executableName: "claude",
    };
  }
  if (platform === "win32") {
    return {
      packageName: `@anthropic-ai/claude-agent-sdk-win32-${arch}`,
      executableName: "claude.exe",
    };
  }
  if (platform === "linux") {
    const report =
      typeof process.report?.getReport === "function" ? process.report.getReport() : undefined;
    const musl =
      libc === "musl" ||
      (libc === undefined &&
        report !== undefined &&
        report.header?.glibcVersionRuntime === undefined);
    return {
      packageName: `@anthropic-ai/claude-agent-sdk-linux-${arch}${musl ? "-musl" : ""}`,
      executableName: "claude",
    };
  }
  throw new Error(`Claude Agent SDK does not provide a native CLI for ${platform}-${arch}.`);
}

function compiledPlatformForTarget(target = "bun") {
  if (target === "bun") return { os: process.platform, arch: process.arch };
  const match = /^bun-(darwin|linux|windows)-(arm64|x64)(?:-(baseline|modern))?(?:-(musl))?$/.exec(
    target,
  );
  if (!match || (match[4] && match[1] !== "linux")) {
    throw new Error(`Unsupported compiled daemon target: ${target}`);
  }
  return {
    os: match[1] === "windows" ? "win32" : match[1],
    arch: match[2],
    libc: match[4] ?? "glibc",
  };
}

export function claudeSdkPackageForTarget(target = "bun") {
  const { os, arch, libc } = compiledPlatformForTarget(target);
  return claudeSdkNativePackage(os, arch, libc);
}

export function ripgrepPathForTarget(target = "bun") {
  const { os, arch } = compiledPlatformForTarget(target);
  const path = binPathFor({ os, arch });
  if (!existsSync(path)) throw new Error(`Bundled ripgrep is unavailable for ${target}: ${path}`);
  return path;
}

/**
 * Installed daemons have no node_modules. Embed the recipient's Claude CLI
 * and ripgrep as Bun file assets, extract them to executable paths, then import
 * the daemon. Local, desktop, and fleet builds all use this entry.
 */
export function writeCompiledDaemonEntry({ root, directory, target = "bun" }) {
  const { packageName, executableName } = claudeSdkPackageForTarget(target);
  const ripgrepPath = ripgrepPathForTarget(target);
  const ripgrepPackageLicense = join(dirname(dirname(dirname(ripgrepPath))), "LICENSE");
  const ripgrepNotices = join(root, "packages/daemon/resources/ripgrep-notices.txt");
  mkdirSync(directory, { recursive: true });
  const entryPath = join(directory, "agent-canvas-daemon-entry.mjs");
  const identityPath = join(directory, "agent-canvas-daemon.identity");
  writeFileSync(identityPath, "agent-canvas-daemon-compiled-v1\n");
  const daemonSource = relative(directory, join(root, "packages/daemon/src/index.ts")).replaceAll(
    "\\",
    "/",
  );
  const daemonImport = daemonSource.startsWith(".") ? daemonSource : `./${daemonSource}`;
  const nativeSpecifier = `${packageName}/${executableName}`;

  writeFileSync(
    entryPath,
    [
      'import "reflect-metadata";',
      `import nativeClaudeExecutable from ${JSON.stringify(nativeSpecifier)} with { type: "file" };`,
      `import nativeRipgrepExecutable from ${JSON.stringify(ripgrepPath)} with { type: "file" };`,
      `import ripgrepPackageLicense from ${JSON.stringify(ripgrepPackageLicense)} with { type: "file" };`,
      `import ripgrepNotices from ${JSON.stringify(ripgrepNotices)} with { type: "file" };`,
      `import daemonIdentityAsset from ${JSON.stringify(identityPath)} with { type: "file" };`,
      'import { extractFromBunfs } from "@anthropic-ai/claude-agent-sdk/extract";',
      'if (!daemonIdentityAsset) throw new Error("Compiled daemon identity asset is unavailable.");',
      'if (!ripgrepPackageLicense || !ripgrepNotices) throw new Error("Bundled ripgrep notices are unavailable.");',
      `process.env.${CLAUDE_SDK_EXECUTABLE_ENV} = process.env.${CLAUDE_SDK_EXECUTABLE_ENV}?.trim() || extractFromBunfs(nativeClaudeExecutable);`,
      "process.env.AGENT_CANVAS_RIPGREP_EXECUTABLE = process.env.AGENT_CANVAS_RIPGREP_EXECUTABLE?.trim() || extractFromBunfs(nativeRipgrepExecutable);",
      `await import(${JSON.stringify(daemonImport)});`,
      "",
    ].join("\n"),
  );
  return entryPath;
}
