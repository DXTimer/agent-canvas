import { binPathFor } from "@vscode/ripgrep-universal";

/** Compiled releases set this to the extracted, target-specific embedded binary. */
export function ripgrepExecutable(): string {
  return (
    process.env.AGENT_CANVAS_RIPGREP_EXECUTABLE?.trim() ||
    binPathFor({ os: process.platform, arch: process.arch })
  );
}
