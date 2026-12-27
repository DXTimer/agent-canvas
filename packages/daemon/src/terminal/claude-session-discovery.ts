import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { NormalizedEventRecord } from "@agent-canvas/shared";
import { cleanTerminalText } from "./text";

export function findClaudeResumeId(events: NormalizedEventRecord[]) {
  for (const event of events.slice().reverse()) {
    const text = cleanTerminalText(`${event.summary}\n${event.body ?? ""}`);
    const match = text.match(/\bclaude\s+--resume\s+([a-f0-9-]{12,})/i);
    if (match?.[1]) return match[1];
  }
  return "";
}

export function findClaudeHookSessionId(runtimeDir: string, sessionId: string) {
  const sessionRuntimeDir = join(runtimeDir, "claude-code", sessionId);
  if (!existsSync(sessionRuntimeDir)) return "";
  const hookLogs = [join(sessionRuntimeDir, "hook-events.jsonl")];
  for (const entry of readdirSync(sessionRuntimeDir, { withFileTypes: true })) {
    if (entry.isDirectory())
      hookLogs.push(join(sessionRuntimeDir, entry.name, "hook-events.jsonl"));
  }
  for (const hookLog of hookLogs.reverse()) {
    if (!existsSync(hookLog)) continue;
    const lines = readFileSync(hookLog, "utf8").trim().split("\n").reverse();
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as { input?: Record<string, unknown> };
        const candidate = parsed.input?.session_id;
        if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
      } catch {
        // Ignore malformed hook diagnostics.
      }
    }
  }
  return "";
}

export function latestClaudeHookLog(runtimeDir: string, sessionId: string) {
  const sessionRuntimeDir = join(runtimeDir, "claude-code", sessionId);
  if (!existsSync(sessionRuntimeDir)) return undefined;
  const candidates: string[] = [];
  const topLevel = join(sessionRuntimeDir, "hook-events.jsonl");
  if (existsSync(topLevel)) candidates.push(topLevel);
  for (const entry of readdirSync(sessionRuntimeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const hookLog = join(sessionRuntimeDir, entry.name, "hook-events.jsonl");
    if (existsSync(hookLog)) candidates.push(hookLog);
  }
  candidates.sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs);
  return candidates[0];
}
