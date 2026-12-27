import { query as nativeQuery } from "@anthropic-ai/claude-agent-sdk";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderInstanceRecord, RuntimeEvent, SessionRecord } from "@agent-canvas/shared";
import { createClaudeSdkProvider } from "./claude-sdk-provider";

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 80_000;
  while (!predicate()) {
    if (Date.now() >= deadline)
      throw new Error("Claude authentication recovery observation timed out.");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test.skipIf(process.env.AGENT_CANVAS_LIVE_PROVIDER_ACCEPTANCE !== "1")(
  "real Claude authentication failure reloads credentials and resumes the same conversation",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "claude-sdk-auth-recovery-"));
    const timestamp = new Date().toISOString();
    const nonce = `MEMORY-${crypto.randomUUID()}`;
    const session: SessionRecord = {
      id: crypto.randomUUID(),
      hostId: "local",
      contextId: "claude-auth-recovery",
      runtimeAdapter: "claude-code",
      status: "created",
      title: "Claude authentication recovery acceptance",
      prompt: `Remember this exact string for later: ${nonce}. Reply with READY.`,
      launchOptions: { runtimeMode: "approval-required", model: "haiku" },
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const env: Record<string, string> = {
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
    };
    const instance: ProviderInstanceRecord = {
      id: "claude-auth-recovery-live",
      kind: "claude-code",
      hostId: "local",
      transport: "claude-sdk",
      label: "Claude SDK live authentication recovery",
      config: { env },
      enabled: true,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const events: RuntimeEvent[] = [];
    const launches: Array<{ resume?: string; signal?: AbortSignal }> = [];
    const nativeErrors: string[] = [];
    const provider = createClaudeSdkProvider({
      instance,
      lookupSession: () => session,
      updateAdapterSessionId: (_id, nativeId) => {
        session.adapterSessionId = nativeId;
      },
      // All frames and lifecycle controls come from the real Anthropic SDK.
      runQuery: ({ prompt, options }) => {
        launches.push({ resume: options?.resume, signal: options?.abortController?.signal });
        const query = nativeQuery({
          prompt,
          options: { ...options, settingSources: [], tools: [], strictMcpConfig: true },
        });
        return new Proxy(query, {
          get(target, key) {
            if (key === Symbol.asyncIterator)
              return async function* () {
                for await (const message of target) {
                  if (message.type === "assistant" && message.error)
                    nativeErrors.push(message.error);
                  yield message;
                }
              };
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    });
    provider.onEvent((event) => {
      events.push(event);
      if (event.type === "session_status") session.status = event.status;
    });
    const binding = provider.startSession({
      session,
      context: {
        id: session.contextId,
        hostId: "local",
        path: cwd,
        type: "arbitrary_directory",
        label: "Disposable Claude authentication acceptance",
        createdAt: timestamp,
        lastUsedAt: timestamp,
      },
      request: { runtimeAdapter: "claude-code", prompt: session.prompt },
    });
    const finished = () => events.filter((event) => event.type === "turn_finished");
    try {
      await waitFor(
        () => finished().length === 1 || events.some((event) => event.type === "error"),
      );
      expect(events.filter((event) => event.type === "error")).toEqual([]);
      expect(finished()[0]).toMatchObject({ stopReason: "end_turn" });
      const nativeId = session.adapterSessionId;
      expect(nativeId).toBeTruthy();
      await provider.stopSession(binding);

      // Override only the disposable process's token to obtain a real upstream
      // authentication rejection. Stored credentials are never replaced.
      env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-invalid-auth-recovery-acceptance";
      await provider.sendStructuredTurn(binding, { text: "Reply with CHECK." });
      await waitFor(
        () =>
          finished().length === 2 || events.some((event) => event.type === "error" && event.fatal),
      );
      expect(nativeErrors).toContain("authentication_failed");
      expect(finished()[1]).toMatchObject({ stopReason: "error_provider" });
      expect(launches[1]?.signal?.aborted).toBe(true);
      expect(events.filter((event) => event.type === "error")).toEqual([
        expect.objectContaining({
          fatal: false,
          message: expect.stringContaining("claude auth login"),
        }),
      ]);
      expect(session.adapterSessionId).toBe(nativeId);
      expect(session.status).toBe("running");

      // Reload the working native login, as happens after interactive re-login.
      delete env.CLAUDE_CODE_OAUTH_TOKEN;
      const recoveryStart = events.length;
      await provider.sendStructuredTurn(binding, {
        text: "What exact string did I ask you to remember before CHECK? Reply with only that string.",
      });
      await waitFor(
        () =>
          finished().length === 3 ||
          events.slice(recoveryStart).some((event) => event.type === "error"),
      );
      expect(launches).toHaveLength(3);
      expect(launches[2]?.resume).toBe(nativeId);
      expect(finished()[2]).toMatchObject({ stopReason: "end_turn" });
      expect(events.slice(recoveryStart).filter((event) => event.type === "error")).toEqual([]);
      const answer = events
        .slice(recoveryStart)
        .flatMap((event) =>
          event.type === "message_chunk" && event.role === "assistant" ? [event.text] : [],
        )
        .join("");
      expect(answer).toContain(nonce);
      expect(session.adapterSessionId).toBe(nativeId);
      console.info(
        `[Claude Agent SDK live auth recovery] nativeSession=${nativeId} queries=${launches.length} authenticationFailure=${nativeErrors.includes("authentication_failed")} conversationMemoryPreserved=true`,
      );
    } finally {
      await provider.stopSession(binding);
      await rm(cwd, { recursive: true, force: true });
    }
  },
  260_000,
);
