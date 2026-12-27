import { describe, expect, test } from "bun:test";
import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  RuntimeEvent,
  SessionRecord,
  StartSessionInput,
} from "@agent-canvas/shared";
import { createCodexAppServerProvider, type SpawnedAppServer } from "./codex-app-server-provider";

function makeServerHarness() {
  let dataHandler: (chunk: string) => void = () => undefined;
  const exitHandlers: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];

  const feed = (message: unknown) => dataHandler(`${JSON.stringify(message)}\n`);
  const child = {
    stdin: {
      write(chunk: string) {
        const message = JSON.parse(chunk) as {
          id?: number;
          method: string;
        };
        if (message.id === undefined) return true;
        queueMicrotask(() => {
          if (message.method === "initialize") {
            feed({ id: message.id, result: {} });
          } else if (message.method === "thread/start") {
            feed({
              id: message.id,
              result: {
                thread: { id: "thread-1" },
                model: "gpt-5.6-sol",
                modelProvider: "openai",
              },
            });
          } else if (message.method === "turn/start") {
            feed({ id: message.id, result: { turn: { id: "turn-1" } } });
          }
        });
        return true;
      },
    },
    stdout: {
      on(event: string, handler: (chunk: string) => void) {
        if (event === "data") dataHandler = handler;
        return this;
      },
    },
    on(event: "exit", handler: (code: number | null, signal: NodeJS.Signals | null) => void) {
      if (event === "exit") exitHandlers.push(handler);
      return this;
    },
    kill() {
      return true;
    },
  } as unknown as SpawnedAppServer;

  return { child, feed };
}

function fixtures(): {
  instance: ProviderInstanceRecord;
  input: StartSessionInput;
  session: SessionRecord;
} {
  const timestamp = "2026-07-26T00:00:00.000Z";
  const instance: ProviderInstanceRecord = {
    id: "codex-app-server",
    kind: "codex-cli",
    hostId: "local",
    label: "Codex",
    transport: "codex-app-server",
    config: {},
    enabled: true,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const session: SessionRecord = {
    id: "session-1",
    hostId: "local",
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "created",
    title: "usage attribution",
    prompt: "",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const context: FilesystemContextRecord = {
    id: "context-1",
    hostId: "local",
    path: process.cwd(),
    type: "repo_worktree",
    label: "worktree",
    createdAt: timestamp,
    lastUsedAt: timestamp,
  };
  return {
    instance,
    session,
    input: { session, context, request: { runtimeAdapter: "codex-cli", prompt: "" } },
  };
}

const tokenUsage = (totalTokens: number) => ({
  total: {
    totalTokens,
    inputTokens: totalTokens - 10,
    cachedInputTokens: 5,
    outputTokens: 10,
    reasoningOutputTokens: 2,
  },
  last: {
    totalTokens,
    inputTokens: totalTokens - 10,
    cachedInputTokens: 5,
    outputTokens: 10,
    reasoningOutputTokens: 2,
  },
  modelContextWindow: 200000,
});

async function settleHandshake() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

describe("Codex app-server usage attribution", () => {
  test("native settings update model selection and usage without adopting child settings", async () => {
    const { child, feed } = makeServerHarness();
    const { instance, input, session } = fixtures();
    const events: RuntimeEvent[] = [];
    const metadata: Array<{ reportedModel?: string; modelProvider?: string }> = [];
    const provider = createCodexAppServerProvider({
      instance,
      lookupSession: () => session,
      spawnAppServer: () => child,
      updateRuntimeMetadata: (_sessionId, value) => metadata.push(value),
    });
    provider.onEvent((event) => events.push(event));
    const binding = provider.startSession(input);
    try {
      await settleHandshake();
      feed({
        method: "thread/tokenUsage/updated",
        params: { threadId: "thread-1", turnId: "before-switch", tokenUsage: tokenUsage(40) },
      });
      feed({
        method: "thread/settings/updated",
        params: {
          threadId: "thread-1",
          threadSettings: { model: "gpt-6-sol", modelProvider: "openai" },
        },
      });
      feed({
        method: "thread/settings/updated",
        params: { threadId: "child-thread", threadSettings: { model: "gpt-6-luna" } },
      });
      // Partial/irrelevant updates must not erase the accepted model/provider.
      feed({
        method: "thread/settings/updated",
        params: { threadId: "thread-1", threadSettings: { model: " ", effort: "low" } },
      });
      feed({
        method: "thread/tokenUsage/updated",
        params: { threadId: "thread-1", turnId: "after-switch", tokenUsage: tokenUsage(50) },
      });
      expect(
        events.flatMap((event) => (event.type === "usage" ? [event.usage.model] : [])),
      ).toEqual(["gpt-5.6-sol", "gpt-6-sol"]);
      expect(metadata).toEqual([
        { reportedModel: "gpt-5.6-sol", modelProvider: "openai" },
        { reportedModel: "gpt-6-sol", modelProvider: "openai" },
      ]);
    } finally {
      void provider.stopSession(binding);
    }
  });

  test("keeps earlier usage on the selected model and attributes later usage to a reroute", async () => {
    const { child, feed } = makeServerHarness();
    const { instance, input, session } = fixtures();
    const events: RuntimeEvent[] = [];
    const metadata: Array<{ reportedModel?: string; modelProvider?: string }> = [];
    const provider = createCodexAppServerProvider({
      instance,
      lookupSession: () => session,
      spawnAppServer: () => child,
      updateRuntimeMetadata: (_sessionId, value) => metadata.push(value),
      now: () => "2026-07-26T00:00:00.000Z",
    });
    provider.onEvent((event) => events.push(event));
    const binding = provider.startSession(input);
    await settleHandshake();

    feed({
      method: "thread/tokenUsage/updated",
      params: { threadId: "thread-1", turnId: "turn-1", tokenUsage: tokenUsage(40) },
    });
    feed({
      method: "model/rerouted",
      params: {
        threadId: "thread-1",
        turnId: "turn-2",
        fromModel: "gpt-5.6-sol",
        toModel: "gpt-5.5-codex",
        reason: "highRiskCyberActivity",
      },
    });
    feed({
      method: "thread/tokenUsage/updated",
      params: { threadId: "thread-1", turnId: "turn-2", tokenUsage: tokenUsage(50) },
    });

    const usage = events
      .filter((event): event is Extract<RuntimeEvent, { type: "usage" }> => event.type === "usage")
      .map((event) => event.usage);
    expect(usage).toHaveLength(2);
    expect(usage[0]).toMatchObject({
      model: "gpt-5.6-sol",
      metadata: { modelProvider: "openai" },
    });
    expect(usage[1]).toMatchObject({
      model: "gpt-5.5-codex",
      metadata: { modelProvider: "openai" },
    });
    expect(metadata).toEqual([
      { reportedModel: "gpt-5.6-sol", modelProvider: "openai" },
      { reportedModel: "gpt-5.5-codex", modelProvider: "openai" },
    ]);

    void provider.stopSession(binding);
  });
});
