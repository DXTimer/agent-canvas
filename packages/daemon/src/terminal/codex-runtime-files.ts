import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionRecord } from "@agent-canvas/shared";

export function createCodexRuntimeFiles(
  runtimeDir: string,
  session: SessionRecord,
  runLabel: string,
) {
  const sessionRuntimeDir = join(runtimeDir, "codex-cli", session.id);
  const runDir = join(sessionRuntimeDir, runLabel);
  mkdirSync(runDir, { recursive: true });
  const stdoutLog = join(runDir, "events.jsonl");
  const stderrLog = join(runDir, "stderr.log");
  writeFileSync(stdoutLog, "");
  writeFileSync(stderrLog, "");
  return { sessionRuntimeDir, runDir, stdoutLog, stderrLog };
}

export function createCodexPtyRuntimeFiles(
  runtimeDir: string,
  session: SessionRecord,
  runLabel: string,
) {
  const sessionRuntimeDir = join(runtimeDir, "codex-cli", session.id);
  const runDir = join(sessionRuntimeDir, runLabel);
  mkdirSync(runDir, { recursive: true });
  const terminalLog = join(runDir, "terminal.log");
  writeFileSync(terminalLog, "");
  return { sessionRuntimeDir, runDir, terminalLog };
}
