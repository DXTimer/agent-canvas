import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionRecord } from "@agent-canvas/shared";
import { createMemoryJsonlCursorStore } from "./jsonl-cursor-store";
import { commandPath } from "../system/commands";
import { createClaudeRuntimeFiles } from "./claude-runtime-files";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Claude runtime hook files", () => {
  test("use the Bun runtime guaranteed by remote daemon installs", () => {
    const root = mkdtempSync(join(tmpdir(), "agent-canvas-claude-hooks-"));
    roots.push(root);
    const timestamp = new Date().toISOString();
    const session: SessionRecord = {
      id: "session-1",
      hostId: "host-1",
      contextId: "context-1",
      runtimeAdapter: "claude-code",
      status: "starting",
      title: "Hook portability",
      prompt: "test",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const files = createClaudeRuntimeFiles(root, session, {
      hookOffsets: createMemoryJsonlCursorStore(),
      hookSeen: new Map(),
      transcriptSeen: new Map(),
    });
    const settings = JSON.parse(readFileSync(files.settingsPath, "utf8")) as {
      attribution: { commit: string; pr: string };
      includeCoAuthoredBy: boolean;
      hooks: {
        SessionStart: { hooks: { command: string }[] }[];
        SubagentStart: { hooks: { command: string }[] }[];
        SubagentStop: { hooks: { command: string }[] }[];
        PostToolUseFailure: { hooks: { command: string }[] }[];
        StopFailure: { hooks: { command: string }[] }[];
        Elicitation: { hooks: { command: string }[] }[];
        ElicitationResult: { hooks: { command: string }[] }[];
        PreToolUse: {
          matcher?: string;
          hooks: { type: string; command: string }[];
        }[];
      };
    };
    const bunPath = commandPath("bun");
    expect(bunPath).toBeTruthy();
    expect(settings.attribution).toEqual({ commit: "", pr: "" });
    expect(settings.includeCoAuthoredBy).toBe(false);
    expect(settings.hooks.SessionStart[0]?.hooks[0]?.command).toStartWith(
      `${JSON.stringify(bunPath)} `,
    );
    expect(settings.hooks.SubagentStart[0]?.hooks[0]?.command).toBe(
      settings.hooks.SessionStart[0]?.hooks[0]?.command,
    );
    expect(settings.hooks.SubagentStop[0]?.hooks[0]?.command).toBe(
      settings.hooks.SessionStart[0]?.hooks[0]?.command,
    );
    for (const eventName of [
      "PostToolUseFailure",
      "StopFailure",
      "Elicitation",
      "ElicitationResult",
    ] as const) {
      expect(settings.hooks[eventName][0]?.hooks[0]?.command).toBe(
        settings.hooks.SessionStart[0]?.hooks[0]?.command,
      );
    }
    const rtkPath = commandPath("rtk");
    const rtkHook = settings.hooks.PreToolUse.find((hook) => hook.matcher === "Bash");
    if (rtkPath) {
      expect(rtkHook).toEqual({
        matcher: "Bash",
        hooks: [
          {
            type: "command",
            command: `${JSON.stringify(rtkPath)} hook claude`,
          },
        ],
      });
    } else {
      expect(rtkHook).toBeUndefined();
    }

    execFileSync(bunPath, [join(files.sessionRuntimeDir, "hook-logger.mjs")], {
      input: JSON.stringify({ hook_event_name: "SessionStart", session_id: session.id }),
    });
    const record = JSON.parse(readFileSync(files.hookLog, "utf8").trim()) as {
      input: { hook_event_name: string; session_id: string };
    };
    expect(record.input).toEqual({
      hook_event_name: "SessionStart",
      session_id: session.id,
    });
  });
});
