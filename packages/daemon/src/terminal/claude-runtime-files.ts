import type { JsonlCursorStore } from "./jsonl-cursor-store";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionRecord } from "@agent-canvas/shared";
import { commandPath } from "../system/commands";

type ClaudeRuntimeFileState = {
  hookOffsets: JsonlCursorStore;
  hookSeen: Map<string, Set<string>>;
  transcriptSeen: Map<string, Set<string>>;
};

export function createClaudeRuntimeFiles(
  runtimeDir: string,
  session: SessionRecord,
  state: ClaudeRuntimeFileState,
  runLabel?: string,
) {
  const sessionRuntimeDir = runLabel
    ? join(runtimeDir, "claude-code", session.id, runLabel)
    : join(runtimeDir, "claude-code", session.id);
  mkdirSync(sessionRuntimeDir, { recursive: true });

  const hookLog = join(sessionRuntimeDir, "hook-events.jsonl");
  const hookScript = join(sessionRuntimeDir, "hook-logger.mjs");
  const settingsPath = join(sessionRuntimeDir, "settings.json");

  writeFileSync(
    hookScript,
    `
import { appendFileSync } from 'node:fs'

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)

let input = {}
try {
  input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
} catch (error) {
  input = { parseError: error instanceof Error ? error.message : String(error) }
}

appendFileSync(${JSON.stringify(hookLog)}, JSON.stringify({
  timestamp: new Date().toISOString(),
  input
}) + '\\n')
`,
    { mode: 0o755 },
  );

  // Claude executes hooks through a sanitized shell environment, so PATH can
  // differ from the daemon's even though remote installs guarantee Bun. Embed
  // the resolved executable path instead of relying on command lookup.
  const bunPath = commandPath("bun");
  const hookCommand = `${JSON.stringify(bunPath || "bun")} ${JSON.stringify(hookScript)}`;
  const hook = { hooks: [{ type: "command", command: hookCommand }] };
  const rtkPath = commandPath("rtk");
  const preToolUseHooks = [
    hook,
    ...(rtkPath
      ? [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: `${JSON.stringify(rtkPath)} hook claude` }],
          },
        ]
      : []),
  ];
  writeFileSync(
    settingsPath,
    JSON.stringify(
      {
        attribution: {
          commit: "",
          pr: "",
        },
        includeCoAuthoredBy: false,
        hooks: {
          SessionStart: [hook],
          UserPromptSubmit: [hook],
          PreToolUse: preToolUseHooks,
          PermissionRequest: [hook],
          PostToolUse: [hook],
          PostToolUseFailure: [hook],
          // Stop fires at the end of every assistant turn (even under
          // --dangerously-skip-permissions), giving the Claude PTY path a real
          // turn_finished so pendingApprovals clear and activeTurn resolves.
          Stop: [hook],
          StopFailure: [hook],
          Notification: [hook],
          Elicitation: [hook],
          ElicitationResult: [hook],
          // These hooks are the durable liveness boundary for provider work
          // that can continue after the parent Stop hook closes its turn.
          SubagentStart: [hook],
          SubagentStop: [hook],
          SessionEnd: [hook],
          // NOTE: FileChanged was registered here but never fired in practice
          // (0 records observed); file changes surface via the git-diff endpoint
          // and PostToolUse(Edit/Write) instead. Dropped as inert.
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(hookLog, "");
  // Fire and forget with its rejection routed: this runs inside the synchronous
  // runtime-file preparation, and the position it clears is only an
  // optimisation — losing the clear replays already-recorded rows, which the
  // dedupe absorbs.
  void state.hookOffsets.forget(claudeHookStateKey(session.id, hookLog)).catch((error: unknown) => {
    console.error(`Clearing the hook cursor for session ${session.id} failed.`, error);
  });
  state.hookSeen.set(claudeHookStateKey(session.id, hookLog), new Set());
  if (!state.transcriptSeen.has(session.id)) state.transcriptSeen.set(session.id, new Set());

  return { sessionRuntimeDir, hookLog, settingsPath };
}

export function claudeHookStateKey(sessionId: string, hookLog: string) {
  return `${sessionId}:${hookLog}`;
}
