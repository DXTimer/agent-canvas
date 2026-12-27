import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function readClaudeTerminalLog(runtimeDir: string, sessionId: string) {
  const sessionRuntimeDir = join(runtimeDir, "claude-code", sessionId);
  if (!existsSync(sessionRuntimeDir)) return "";

  const chunks: string[] = [];
  const topLevelLog = join(sessionRuntimeDir, "terminal.log");
  if (existsSync(topLevelLog)) chunks.push(readFileSync(topLevelLog, "utf8"));

  for (const entry of readdirSync(sessionRuntimeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const logPath = join(sessionRuntimeDir, entry.name, "terminal.log");
    if (existsSync(logPath)) chunks.push(readFileSync(logPath, "utf8"));
  }

  return chunks.join("");
}

export function readCodexTerminalLog(runtimeDir: string, sessionId: string) {
  const sessionRuntimeDir = join(runtimeDir, "codex-cli", sessionId);
  if (!existsSync(sessionRuntimeDir)) return "";

  const chunks: string[] = [];
  for (const entry of readdirSync(sessionRuntimeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const terminalLog = join(sessionRuntimeDir, entry.name, "terminal.log");
    const stdoutLog = join(sessionRuntimeDir, entry.name, "events.jsonl");
    const stderrLog = join(sessionRuntimeDir, entry.name, "stderr.log");
    if (existsSync(terminalLog)) chunks.push(readFileSync(terminalLog, "utf8"));
    if (existsSync(stdoutLog)) chunks.push(readFileSync(stdoutLog, "utf8"));
    if (existsSync(stderrLog)) chunks.push(readFileSync(stderrLog, "utf8"));
  }
  return chunks.join("\n");
}
