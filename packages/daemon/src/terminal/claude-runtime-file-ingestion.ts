import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { SessionRecord } from "@agent-canvas/shared";

export async function ingestKnownClaudeRuntimeFiles({
  runtimeDir,
  getSession,
  ingestClaudeHookEvents,
}: {
  runtimeDir: string;
  getSession: (sessionId: string) => SessionRecord | undefined;
  ingestClaudeHookEvents: (
    sessionId: string,
    hookLog: string,
    options?: { recordHooks?: boolean },
  ) => Promise<void> | void;
}) {
  const claudeRuntimeDir = join(runtimeDir, "claude-code");
  if (!existsSync(claudeRuntimeDir)) return;

  for (const entry of readdirSync(claudeRuntimeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sessionId = entry.name;
    if (!getSession(sessionId)) continue;
    const sessionRuntimeDir = join(claudeRuntimeDir, sessionId);
    // Awaited so callers that need the ingested state — the usage backfill, the
    // relocation quiesce — observe it, rather than reading a snapshot taken
    // before the work landed.
    await ingestClaudeHookEvents(sessionId, join(sessionRuntimeDir, "hook-events.jsonl"), {
      recordHooks: false,
    });

    for (const runEntry of readdirSync(sessionRuntimeDir, { withFileTypes: true })) {
      if (runEntry.isDirectory()) {
        await ingestClaudeHookEvents(
          sessionId,
          join(sessionRuntimeDir, runEntry.name, "hook-events.jsonl"),
          { recordHooks: false },
        );
      }
    }
  }
}
