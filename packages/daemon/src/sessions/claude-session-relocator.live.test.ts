import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deleteSession,
  getSessionMessages,
  importSessionToStore,
  query,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { PortableClaudeSessionStore } from "./claude-relocation-session-store";
import { localClaudeRelocationVersions } from "./claude-session-relocator";

const runLive = process.env.AGENT_CANVAS_LIVE_RELOCATION_ACCEPTANCE === "1" ? test : test.skip;

runLive(
  "real Claude Agent SDK exports and resumes an exact portable session",
  async () => {
    const sourceCwd = await mkdtemp(join(tmpdir(), "agent-canvas-claude-source-"));
    const targetCwd = await mkdtemp(join(tmpdir(), "agent-canvas-claude-target-"));
    let sessionId: string | undefined;
    try {
      for await (const message of query({
        prompt: "Reply with exactly: relocation-source-ok",
        options: {
          cwd: sourceCwd,
          maxTurns: 1,
          permissionMode: "plan",
          tools: [],
        },
      })) {
        sessionId ??= nativeSessionId(message);
      }
      expect(sessionId).toBeTruthy();

      const store = new PortableClaudeSessionStore();
      await importSessionToStore(sessionId!, store, {
        dir: sourceCwd,
        includeSubagents: true,
      });
      expect(store.hasMainTranscript(sessionId!)).toBe(true);
      expect(
        await getSessionMessages(sessionId!, {
          dir: targetCwd,
          sessionStore: store,
        }),
      ).not.toHaveLength(0);

      let resumedSessionId: string | undefined;
      let resumedText = "";
      for await (const message of query({
        prompt: "Reply with exactly: relocation-target-ok",
        options: {
          cwd: targetCwd,
          resume: sessionId,
          sessionStore: store,
          maxTurns: 1,
          permissionMode: "plan",
          tools: [],
        },
      })) {
        resumedSessionId ??= nativeSessionId(message);
        if (message.type === "assistant") {
          resumedText += message.message.content
            .flatMap((block: { type?: unknown; text?: unknown }) =>
              block.type === "text" && typeof block.text === "string" ? [block.text] : [],
            )
            .join("");
        }
      }
      expect(resumedSessionId).toBe(sessionId);
      expect(resumedText).toContain("relocation-target-ok");
      console.info(
        `[claude relocation live] sdk=${JSON.stringify(localClaudeRelocationVersions())} session=${sessionId} source=${sourceCwd} target=${targetCwd}`,
      );
    } finally {
      if (sessionId) await deleteSession(sessionId, { dir: sourceCwd }).catch(() => undefined);
      await rm(sourceCwd, { recursive: true, force: true });
      await rm(targetCwd, { recursive: true, force: true });
    }
  },
  180_000,
);

function nativeSessionId(message: SDKMessage): string | undefined {
  return "session_id" in message && typeof message.session_id === "string"
    ? message.session_id
    : undefined;
}
