import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { statSync } from "node:fs";
import { httpError } from "../http";
import { COMPILED_CLAUDE_EXECUTABLE_ENV } from "../sessions/provider-runtime/claude-sdk/one-shot-query";

const require = createRequire(import.meta.url);

export function claudeSdkExecutableCandidates(
  platform = process.platform,
  arch = process.arch,
  preferMusl = platform === "linux" &&
    typeof process.report?.getReport === "function" &&
    (process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header
      ?.glibcVersionRuntime === undefined,
): string[] {
  const packageName = `@anthropic-ai/claude-agent-sdk-${platform}-${arch}`;
  const executable = platform === "win32" ? "claude.exe" : "claude";
  if (platform === "linux") {
    const packages = preferMusl
      ? [`${packageName}-musl`, packageName]
      : [packageName, `${packageName}-musl`];
    return packages.map((name) => `${name}/${executable}`);
  }
  if (platform === "android")
    return [`@anthropic-ai/claude-agent-sdk-linux-${arch}-android/${executable}`];
  return [`${packageName}/${executable}`];
}

export function preflightAuthoringDirectory(path: string) {
  try {
    if (statSync(path).isDirectory()) return;
  } catch {
    // Give the same actionable error for a missing or inaccessible directory.
  }
  throw httpError(409, `The app-managed workflow authoring directory is unavailable: ${path}`);
}

export function preflightClaudeAuthoringExecutable() {
  const override = process.env[COMPILED_CLAUDE_EXECUTABLE_ENV]?.trim();
  let executable = override;
  if (!executable) {
    for (const candidate of claudeSdkExecutableCandidates()) {
      try {
        executable = require.resolve(candidate);
        if (statSync(executable).isFile()) break;
      } catch {
        // Match the SDK's first installed executable in platform preference order.
      }
      executable = undefined;
    }
    if (!executable) {
      throw httpError(
        409,
        `Claude SDK native executable for ${process.platform}-${process.arch} is unavailable on this host. Install the matching SDK package or set ${COMPILED_CLAUDE_EXECUTABLE_ENV}.`,
      );
    }
  }
  const result = spawnSync(executable, ["--version"], {
    timeout: 5_000,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    const reason = result.error?.message ?? result.stderr?.trim() ?? `exit ${result.status}`;
    throw httpError(
      409,
      `Claude SDK executable at ${executable} cannot run on this host: ${reason}. Set ${COMPILED_CLAUDE_EXECUTABLE_ENV} to a compatible executable and retry.`,
    );
  }
}
