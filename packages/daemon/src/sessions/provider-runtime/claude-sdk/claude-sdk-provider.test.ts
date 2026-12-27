import { describe, expect, test } from "bun:test";
import { createProviderService } from "../provider-service";
import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  ProviderSessionBinding,
  RuntimeEvent,
  SessionRecord,
  StartSessionInput,
} from "@agent-canvas/shared";
import type {
  Options as SdkOptions,
  PermissionResult,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  createClaudeSdkProvider,
  type ClaudeSdkProviderDeps,
  type SdkQueryFn,
} from "./claude-sdk-provider";
import { exhaustionFinalText, exhaustionSdkMessages } from "./claude-sdk-exhaustion.test-fixture";
import type { SessionLibraryOverlayRuntime } from "../../session-library-overlay";

const instance: ProviderInstanceRecord = {
  id: "claude-sdk",
  kind: "claude-code",
  hostId: "host-1",
  label: "Claude (SDK)",
  transport: "claude-sdk",
  config: {},
  enabled: true,
  createdAt: "2026-07-07T00:00:00.000Z",
  updatedAt: "2026-07-07T00:00:00.000Z",
};

function sessionRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "session-1",
    hostId: "host-1",
    contextId: "context-1",
    runtimeAdapter: "claude-code",
    status: "created",
    title: "Test",
    prompt: "do a thing",
    createdAt: "2026-07-07T00:00:00.000Z",
    updatedAt: "2026-07-07T00:00:00.000Z",
    ...overrides,
  };
}

function contextRecord(): FilesystemContextRecord {
  return {
    id: "context-1",
    hostId: "host-1",
    path: "/tmp/context-1",
    type: "arbitrary_directory",
    label: "context-1",
    createdAt: "2026-07-07T00:00:00.000Z",
    lastUsedAt: "2026-07-07T00:00:00.000Z",
  };
}

function startInput(session: SessionRecord): StartSessionInput {
  return {
    session,
    context: contextRecord(),
    request: { runtimeAdapter: "claude-code", prompt: session.prompt },
  };
}

// A controllable fake of the SDK `query()`: `push` yields a message to the
// provider's consume loop; `captured` exposes the options (so tests inspect the
// canUseTool callback, resume, permissionMode, env).
function createFakeQuery() {
  let captured: { options?: SdkOptions; prompt?: AsyncIterable<SDKUserMessage> } = {};
  let interruptCount = 0;
  const controls: Array<{ method: string; value: unknown }> = [];
  const queue: SDKMessage[] = [];
  const waiters: ((result: IteratorResult<SDKMessage>) => void)[] = [];
  let ended = false;

  const push = (message: SDKMessage) => {
    const waiter = waiters.shift();
    if (waiter) waiter({ value: message, done: false });
    else queue.push(message);
  };
  const end = () => {
    ended = true;
    let waiter = waiters.shift();
    while (waiter) {
      waiter({ value: undefined as never, done: true });
      waiter = waiters.shift();
    }
  };

  const query = {
    initializationResult: async () => ({}),
    supportedModels: async () => [
      {
        value: "sonnet",
        displayName: "Sonnet",
        description: "Native",
        supportedEffortLevels: ["low", "high", "max"],
        supportsFastMode: true,
      },
    ],
    supportedCommands: async () => [
      { name: "review", description: "Review code", argumentHint: "path" },
    ],
    setModel: async (value: string) => {
      controls.push({ method: "setModel", value });
    },
    setPermissionMode: async (value: string) => {
      controls.push({ method: "setPermissionMode", value });
    },
    applyFlagSettings: async (value: unknown) => {
      controls.push({ method: "applyFlagSettings", value });
    },
    setMcpServers: async (value: unknown) => {
      controls.push({ method: "setMcpServers", value });
      return { added: [], removed: [], errors: {} as Record<string, string> };
    },
    mcpServerStatus: async () => [
      {
        name: "agent-canvas",
        status: "connected",
        tools: [
          "discover_workflow_primitives",
          "prepare_workflow_primitive",
          "get_workflow_proposal",
          "update_workflow_proposal",
          "inspect_workflow_project",
        ].map((name) => ({ name })),
      },
    ],
    next: (): Promise<IteratorResult<SDKMessage>> => {
      const item = queue.shift();
      if (item !== undefined) return Promise.resolve({ value: item, done: false });
      if (ended) return Promise.resolve({ value: undefined as never, done: true });
      return new Promise((resolve) => waiters.push(resolve));
    },
    return: (): Promise<IteratorResult<SDKMessage>> => {
      end();
      return Promise.resolve({ value: undefined as never, done: true });
    },
    throw: (error: unknown) => Promise.reject(error),
    interrupt: () => {
      interruptCount++;
      return Promise.resolve();
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };

  const runQuery: SdkQueryFn = ({ prompt, options }) => {
    captured = { prompt, options };
    return query as unknown as Query;
  };

  return {
    runQuery,
    push,
    end,
    getOptions: () => captured.options,
    getPrompt: () => captured.prompt,
    interruptCount: () => interruptCount,
    controls,
    query,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("SDK profile selection reaches the native boundary and rejects changed account history on resume", async () => {
  const session = sessionRecord();
  const config = {
    homePath: "/tmp/personal-claude",
    command: "/selected/native-claude",
    env: { GITHUB_TOKEN: "configured-agent-token" },
    settings: { env: { ANTHROPIC_AUTH_TOKEN: "legacy-provider-token" } },
  };
  const fake = createFakeQuery();
  let binding: ProviderSessionBinding | undefined;
  let launches = 0;
  const provider = createClaudeSdkProvider({
    instance: { ...instance, config },
    lookupSession: () => session,
    lookupBinding: () => binding,
    runQuery: (input) => {
      launches += 1;
      return fake.runQuery(input);
    },
  });
  try {
    binding = provider.startSession(startInput(session));
    expect(fake.getOptions()?.pathToClaudeCodeExecutable).toBe("/selected/native-claude");
    expect(fake.getOptions()?.env?.CLAUDE_CONFIG_DIR).toBe("/tmp/personal-claude");
    expect(fake.getOptions()?.env?.GITHUB_TOKEN).toBe("configured-agent-token");
    expect(fake.getOptions()?.env?.ANTHROPIC_AUTH_TOKEN).toBe("legacy-provider-token");
    expect((fake.getOptions()?.settings as { env?: unknown })?.env).toBeUndefined();
    expect(JSON.stringify(binding)).not.toContain("provider-token");
    expect(binding.runtimePayload?.claudeRuntime?.continuationKey).toBe(
      "claude:home:/tmp/personal-claude",
    );
    fake.end();
    await provider.stopSession(binding);
    session.adapterSessionId = "existing-native-thread";
    config.homePath = "/tmp/different-account";
    expect(() => provider.resumeSession({ session, context: contextRecord() })).toThrow(
      expect.objectContaining({ code: "identity_changed" }),
    );
    expect(launches).toBe(1);
  } finally {
    fake.end();
    if (binding) await provider.stopSession(binding);
  }
});

test("SDK invalid profiles and account-conflicting overlays fail before a native query is opened", () => {
  const session = sessionRecord();
  for (const config of [
    { homePath: 42 },
    { authMode: "subscription", env: { ANTHROPIC_API_KEY: "secret-canary" } },
  ]) {
    const fixture = buildProvider(session, undefined, config);
    expect(() => fixture.provider.startSession(startInput(session))).toThrow();
    expect(fixture.fake.getOptions()).toBeUndefined();
  }
  const fixture = buildProvider(session, {
    root: "/tmp/overlay",
    harness: "claude",
    processEnv: { CLAUDE_CONFIG_DIR: "/tmp/wrong-account" },
  });
  expect(() => fixture.provider.startSession(startInput(session))).toThrow(
    expect.objectContaining({ code: "configuration_conflict" }),
  );
  expect(fixture.fake.getOptions()).toBeUndefined();
});

function buildProvider(
  session: SessionRecord,
  overlay?: SessionLibraryOverlayRuntime,
  config: Record<string, unknown> = {},
  refreshAuthoringOverlay?: ClaudeSdkProviderDeps["refreshAuthoringOverlay"],
) {
  const fake = createFakeQuery();
  const statusUpdates: { sessionId: string; status: string }[] = [];
  const adapterIds: { sessionId: string; adapterSessionId: string }[] = [];
  const events: RuntimeEvent[] = [];
  const provider = createClaudeSdkProvider({
    instance: { ...instance, config },
    lookupSession: (id) => (id === session.id ? session : undefined),

    updateAdapterSessionId: (sessionId, adapterSessionId) =>
      adapterIds.push({ sessionId, adapterSessionId }),
    libraryOverlayFor: overlay ? () => overlay : undefined,
    refreshAuthoringOverlay,
    runQuery: fake.runQuery,
    now: () => "2026-07-07T00:00:00.000Z",
  });
  provider.onEvent((event) => events.push(event));
  return { provider, fake, events, statusUpdates, adapterIds };
}

describe("ClaudeSdkProvider", () => {
  const authoringOverlay = (credential: string): SessionLibraryOverlayRuntime => ({
    root: "/tmp/authoring-overlay",
    harness: "claude",
    claudeMcpServers: {
      "agent-canvas": {
        type: "http",
        url: "http://127.0.0.1:4127/mcp/workflow-authoring",
        headers: { Authorization: `Bearer ${credential}` },
      },
    },
  });

  test.each(["structured", "text"] as const)(
    "refreshes authoring credentials before delivering a %s answer after a long question wait",
    async (format) => {
      const session = sessionRecord();
      let refresh!: (overlay: SessionLibraryOverlayRuntime) => void;
      const { provider, fake, events } = buildProvider(
        session,
        authoringOverlay("expired"),
        {},
        () => new Promise((resolve) => (refresh = resolve)),
      );
      const binding = provider.startSession(startInput(session));
      try {
        let answered = false;
        const question = fake.getOptions()!.canUseTool!(
          "AskUserQuestion",
          { questions: [{ question: "Which build service?" }] },
          { toolUseID: "build", requestId: "build", signal: new AbortController().signal },
        ).then((result) => {
          answered = true;
          return result;
        });
        const request = events.find((event) => event.type === "user_input_request");
        if (request?.type !== "user_input_request") throw new Error("Question missing");
        const response =
          format === "structured"
            ? provider.respondToStructuredUserInput(binding, request.requestId, {
                [request.questions![0]!.id]: ["Depot"],
              })
            : provider.respondToUserInput(binding, request.requestId, "Depot");
        await flush();
        expect(answered).toBe(false);
        expect(provider.hasPendingRequest(binding, request.requestId)).toBe(true);
        refresh(authoringOverlay("renewed"));
        await response;
        expect(fake.controls).toContainEqual({
          method: "setMcpServers",
          value: {
            "agent-canvas": {
              ...authoringOverlay("renewed").claudeMcpServers!["agent-canvas"],
              alwaysLoad: true,
            },
          },
        });
        expect(await question).toMatchObject({
          behavior: "allow",
          updatedInput: { answers: { "Which build service?": "Depot" } },
        });
      } finally {
        void provider.stopSession(binding);
      }
    },
  );

  test("a reconnect failure keeps the question pending for retry instead of delivering its answer", async () => {
    const session = sessionRecord();
    const { provider, fake, events } = buildProvider(
      session,
      authoringOverlay("expired"),
      {},
      async () => authoringOverlay("renewed"),
    );
    fake.query.setMcpServers = async () => ({
      added: [],
      removed: [],
      errors: { "agent-canvas": "offline" },
    });
    const binding = provider.startSession(startInput(session));
    try {
      void fake.getOptions()!.canUseTool!(
        "AskUserQuestion",
        { questions: [{ question: "Which build service?" }] },
        { toolUseID: "build", requestId: "build", signal: new AbortController().signal },
      );
      const request = events.find((event) => event.type === "user_input_request");
      if (request?.type !== "user_input_request") throw new Error("Question missing");
      await expect(
        provider.respondToStructuredUserInput(binding, request.requestId, {
          [request.questions![0]!.id]: ["Depot"],
        }),
      ).rejects.toThrow("could not reconnect");
      expect(provider.hasPendingRequest(binding, request.requestId)).toBe(true);
    } finally {
      void provider.stopSession(binding);
    }
  });

  test("a partial authoring tool catalog blocks a follow-up before it reaches Claude", async () => {
    const session = sessionRecord({ prompt: "" });
    const { provider, fake } = buildProvider(session, authoringOverlay("expired"), {}, async () =>
      authoringOverlay("renewed"),
    );
    const binding = provider.startSession(startInput(session));
    const prompt = fake.getPrompt()![Symbol.asyncIterator]();
    let delivered = false;
    void prompt.next().then(() => (delivered = true));
    fake.query.mcpServerStatus = async () => [
      { name: "agent-canvas", status: "connected", tools: [{ name: "inspect_workflow_project" }] },
    ];
    try {
      await expect(provider.sendStructuredTurn(binding, { text: "Continue" })).rejects.toThrow(
        "complete workflow authoring tool set is unavailable",
      );
      await flush();
      expect(delivered).toBe(false);
    } finally {
      void provider.stopSession(binding);
    }
  });

  test("ordinary coding follow-ups do not refresh workflow authoring credentials", async () => {
    const session = sessionRecord({ prompt: "" });
    let refreshes = 0;
    const { provider, fake } = buildProvider(session, undefined, {}, async () => {
      refreshes++;
      return authoringOverlay("unrelated");
    });
    const binding = provider.startSession(startInput(session));
    try {
      await provider.sendStructuredTurn(binding, { text: "Continue" });
      expect(refreshes).toBe(0);
      expect(fake.controls.some((control) => control.method === "setMcpServers")).toBe(false);
    } finally {
      void provider.stopSession(binding);
    }
  });

  test("an expired SDK input request cannot accept a human answer", async () => {
    const session = sessionRecord();
    const { provider, fake, events } = buildProvider(session);
    const binding = provider.startSession(startInput(session));
    const controller = new AbortController();
    void fake.getOptions()!.canUseTool!(
      "AskUserQuestion",
      { questions: [{ question: "JSON or text?" }] },
      { toolUseID: "expired-input", requestId: "expired-input", signal: controller.signal },
    );
    const request = events.find((event) => event.type === "user_input_request");
    if (request?.type !== "user_input_request") throw new Error("Input request missing");
    expect(provider.hasPendingRequest(binding, request.requestId)).toBe(true);
    controller.abort();
    expect(provider.hasPendingRequest(binding, request.requestId)).toBe(false);
    expect(() => provider.respondToUserInput(binding, request.requestId, "JSON")).toThrow(
      "no longer pending",
    );
    void provider.stopSession(binding);
  });

  test("proposal-bound primitive tools inherit the authoring grant without allowing other tools", async () => {
    const session = sessionRecord();
    const { provider, fake, events } = buildProvider(session);
    const input = startInput(session);
    input.request.workflowAuthoring = { proposalId: "proposal", ownerHostId: "local" };
    const binding = provider.startSession(input);
    try {
      for (const name of [
        "discover_workflow_primitives",
        "prepare_workflow_primitive",
        "inspect_workflow_project",
      ]) {
        expect(
          await fake.getOptions()!.canUseTool!(
            `mcp__agent-canvas__${name}`,
            {},
            { toolUseID: name, requestId: name, signal: new AbortController().signal },
          ),
        ).toEqual({ behavior: "allow", updatedInput: {} });
      }
      expect(events.filter((event) => event.type === "approval_request")).toHaveLength(0);
      const pending = fake.getOptions()!.canUseTool!(
        "Bash",
        { command: "echo blocked" },
        { toolUseID: "shell", requestId: "shell", signal: new AbortController().signal },
      );
      await flush();
      expect(
        events.some((event) => event.type === "approval_request" && event.tool === "Bash"),
      ).toBe(true);
      provider.respondToApproval(binding, "shell", "deny", "Outside proposal authority");
      expect((await pending)?.behavior).toBe("deny");
    } finally {
      void provider.stopSession(binding);
    }
  });
  test("SDK consume boundary emits exact root authority after reconstructed exhaustion deltas", async () => {
    const { provider, fake, events } = buildProvider(sessionRecord());
    const binding = provider.startSession(startInput(sessionRecord()));
    try {
      // Fake SDK transport exercises the real adapter, not a live provider run.
      for (const { message } of exhaustionSdkMessages()) fake.push(message as SDKMessage);
      await flush();
      expect(
        events
          .filter(
            (event) =>
              event.type === "message_chunk" &&
              event.role === "assistant" &&
              event.contentMode === "snapshot",
          )
          .map((event) => (event.type === "message_chunk" ? event.text : "")),
      ).toEqual([exhaustionFinalText]);
      expect(events.find((event) => event.type === "turn_finished")).toMatchObject({
        stopReason: "end_turn",
        assistantTextSnapshot: exhaustionFinalText,
      });
      provider.sendTurn(binding, "Separate root turn without a final assistant message");
      fake.push({
        type: "result",
        subtype: "success",
        is_error: false,
        stop_reason: "end_turn",
      } as SDKMessage);
      await flush();
      expect(events.filter((event) => event.type === "turn_finished").at(-1)).not.toHaveProperty(
        "assistantTextSnapshot",
      );
      fake.push({
        type: "assistant",
        message: { id: "interrupted", content: [{ type: "text", text: "old unfinished turn" }] },
      } as SDKMessage);
      await flush();
      provider.sendTurn(binding, "New turn after interruption, without the previous result");
      fake.push({
        type: "result",
        subtype: "success",
        is_error: false,
        stop_reason: "end_turn",
      } as SDKMessage);
      await flush();
      expect(events.filter((event) => event.type === "turn_finished").at(-1)).not.toHaveProperty(
        "assistantTextSnapshot",
      );
    } finally {
      void provider.stopSession(binding);
      fake.end();
    }
  });
  test("SDK consume loop retains a synthetic API error then deduplicates a later streamed turn", async () => {
    const { provider, fake, events } = buildProvider(sessionRecord());
    const binding = provider.startSession(startInput(sessionRecord()));
    const error = "API Error: 400 tools.34.custom.input_schema: JSON schema is invalid.";
    fake.push({
      type: "assistant",
      error: "unknown",
      parent_tool_use_id: null,
      message: { id: "synthetic", model: "<synthetic>", content: [{ type: "text", text: error }] },
    } as unknown as SDKMessage);
    fake.push({
      type: "result",
      subtype: "success",
      is_error: true,
      result: error,
      stop_reason: "stop_sequence",
      usage: { input_tokens: 0, output_tokens: 0 },
    } as unknown as SDKMessage);
    await flush();
    expect(
      events.filter((event) => event.type === "message_chunk" && event.role === "assistant"),
    ).toEqual([expect.objectContaining({ text: error })]);
    expect(events.find((event) => event.type === "turn_finished")).toMatchObject({
      stopReason: "error_provider",
    });
    provider.sendTurn(binding, "A separate next turn");
    fake.push({
      type: "stream_event",
      parent_tool_use_id: null,
      event: { type: "message_start", message: { id: "next" } },
    } as unknown as SDKMessage);
    fake.push({
      type: "stream_event",
      parent_tool_use_id: null,
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done" } },
    } as unknown as SDKMessage);
    fake.push({
      type: "assistant",
      parent_tool_use_id: null,
      message: { id: "next", content: [{ type: "text", text: "Done" }] },
    } as unknown as SDKMessage);
    fake.push({
      type: "result",
      subtype: "success",
      is_error: false,
      stop_reason: "end_turn",
    } as SDKMessage);
    await flush();
    expect(
      events.flatMap((event) =>
        event.type === "message_chunk" && event.role === "assistant" ? [event.text] : [],
      ),
    ).toEqual([error, "Done", "Done"]);
    expect(
      events.filter((event) => event.type === "turn_finished").map((event) => event.stopReason),
    ).toEqual(["error_provider", "end_turn"]);
    void provider.stopSession(binding);
    fake.end();
  });

  test.each(["assistant", "result-success", "result-error"] as const)(
    "%s authentication failure retires the process and resumes the same conversation with fresh credentials",
    async (failure) => {
      const session = sessionRecord();
      const first = createFakeQuery();
      const second = createFakeQuery();
      const config = {
        homePath: "/tmp/Claude profile",
        env: { CLAUDE_CODE_OAUTH_TOKEN: "expired-secret-canary" },
      };
      let launches = 0;
      const events: RuntimeEvent[] = [];
      const provider = createClaudeSdkProvider({
        instance: { ...instance, config },
        lookupSession: () => session,
        updateAdapterSessionId: (_id, nativeId) => {
          session.adapterSessionId = nativeId;
        },
        runQuery: (input) => (++launches === 1 ? first : second).runQuery(input),
      });
      provider.onEvent((event) => {
        events.push(event);
        if (event.type === "session_status") session.status = event.status;
      });
      const binding = provider.startSession(startInput(session));
      try {
        first.push({
          type: "system",
          subtype: "init",
          session_id: "native-auth-resume",
        } as SDKMessage);
        const error = "Failed to authenticate: OAuth session expired and could not be refreshed";
        if (failure === "assistant")
          first.push({
            type: "assistant",
            error: "authentication_failed",
            parent_tool_use_id: null,
            message: { id: "auth-error", content: [{ type: "text", text: error }] },
          } as unknown as SDKMessage);
        first.push({
          type: "result",
          subtype: failure === "result-error" ? "error_during_execution" : "success",
          is_error: true,
          result: error,
          errors: [error],
        } as unknown as SDKMessage);
        await flush();

        expect(first.getOptions()?.abortController?.signal.aborted).toBe(true);
        expect(session.adapterSessionId).toBe("native-auth-resume");
        expect(session.status).toBe("running");
        expect(events.filter((event) => event.type === "error")).toEqual([
          expect.objectContaining({
            fatal: false,
            message: expect.stringContaining("claude auth login"),
          }),
        ]);
        const guidance = events.find((event) => event.type === "error");
        expect(guidance?.type === "error" && guidance.message).toContain("CLAUDE_CONFIG_DIR");
        expect(guidance?.type === "error" && guidance.message).toContain("/tmp/Claude profile");
        expect(guidance?.type === "error" && guidance.message).toContain("this conversation");
        expect(JSON.stringify(events)).not.toContain("expired-secret-canary");
        expect(events.filter((event) => event.type === "turn_finished")).toHaveLength(1);
        expect(launches).toBe(1);
        await expect(provider.discoverCatalog(binding)).rejects.toThrow("No Claude SDK connection");
        expect(launches).toBe(1);

        // Simulate login changing the configured credential; the old process
        // must never receive this submission or any later native frames.
        config.env.CLAUDE_CODE_OAUTH_TOKEN = "renewed-secret-canary";
        await provider.sendStructuredTurn(binding, { text: "Continue after login" });
        expect(launches).toBe(2);
        expect(second.getOptions()?.resume).toBe("native-auth-resume");
        expect(second.getOptions()?.cwd).toBe("/tmp/context-1");
        expect(second.getOptions()?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("renewed-secret-canary");
        const prompt = await second.getPrompt()![Symbol.asyncIterator]().next();
        expect(prompt.value).toMatchObject({
          session_id: "native-auth-resume",
          message: { content: [{ type: "text", text: "Continue after login" }] },
        });
        first.push({
          type: "system",
          subtype: "init",
          session_id: "stale-native-id",
        } as SDKMessage);
        second.push({ type: "result", subtype: "success", is_error: false } as SDKMessage);
        await flush();
        expect(session.adapterSessionId).toBe("native-auth-resume");
        expect(events.filter((event) => event.type === "turn_finished")).toHaveLength(2);
        expect(events.filter((event) => event.type === "turn_finished").at(-1)).toMatchObject({
          stopReason: "end_turn",
        });
      } finally {
        first.end();
        second.end();
        await provider.stopSession(binding);
      }
    },
  );

  test.each(["prose", "subagent"] as const)(
    "%s authentication text does not retire the root connection",
    async (source) => {
      const { provider, fake, events } = buildProvider(sessionRecord());
      const binding = provider.startSession(startInput(sessionRecord()));
      try {
        fake.push({
          type: "assistant",
          ...(source === "subagent" ? { error: "authentication_failed" } : {}),
          parent_tool_use_id: source === "subagent" ? "child-tool" : null,
          message: {
            id: "auth-prose",
            content: [{ type: "text", text: "Not logged in. Please run /login." }],
          },
        } as unknown as SDKMessage);
        fake.push({ type: "result", subtype: "success", is_error: false } as SDKMessage);
        await flush();
        expect(fake.getOptions()?.abortController?.signal.aborted).toBe(false);
        expect(events.filter((event) => event.type === "error")).toHaveLength(0);
        expect(events.find((event) => event.type === "turn_finished")).toMatchObject({
          stopReason: "end_turn",
        });
        provider.sendTurn(binding, "Continue on the same process");
        expect(fake.getOptions()?.abortController?.signal.aborted).toBe(false);
      } finally {
        fake.end();
        await provider.stopSession(binding);
      }
    },
  );

  test("an SDK authentication exception completes the failed turn without disabling native resume", async () => {
    const session = sessionRecord();
    const second = createFakeQuery();
    const events: RuntimeEvent[] = [];
    let launches = 0;
    let firstOptions: SdkOptions | undefined;
    const provider = createClaudeSdkProvider({
      instance,
      lookupSession: () => session,
      updateAdapterSessionId: (_id, nativeId) => {
        session.adapterSessionId = nativeId;
      },
      runQuery: (input) => {
        if (++launches !== 1) return second.runQuery(input);
        firstOptions = input.options;
        return (async function* () {
          yield {
            type: "system",
            subtype: "init",
            session_id: "native-exception-resume",
          } as SDKMessage;
          await input.prompt[Symbol.asyncIterator]().next();
          throw new Error(
            "Failed to authenticate: OAuth session expired and could not be refreshed",
          );
        })() as unknown as Query;
      },
    });
    provider.onEvent((event) => {
      events.push(event);
      if (event.type === "session_status") session.status = event.status;
    });
    const binding = provider.startSession(startInput(session));
    try {
      await flush();
      const turn = events.find((event) => event.type === "turn_started");
      expect(events.find((event) => event.type === "error")).toMatchObject({
        fatal: false,
        turnId: turn?.turnId,
        message: expect.stringContaining("claude auth login"),
      });
      expect(events.filter((event) => event.type === "turn_finished")).toEqual([
        expect.objectContaining({ turnId: turn?.turnId, stopReason: "error_provider" }),
      ]);
      expect(firstOptions?.abortController?.signal.aborted).toBe(true);
      expect(session.status).toBe("running");
      provider.sendTurn(binding, "Continue after login");
      expect(launches).toBe(2);
      expect(second.getOptions()?.resume).toBe("native-exception-resume");
    } finally {
      second.end();
      await provider.stopSession(binding);
    }
  });

  test("session models override provider defaults on start and post-restart resume", () => {
    const session = sessionRecord({
      launchOptions: { model: "haiku" },
      adapterSessionId: "native-model-session",
    });
    const { provider, fake } = buildProvider(session, undefined, { model: "opus" });
    const binding = provider.startSession(startInput(session));
    expect(fake.getOptions()?.model).toBe("haiku");
    void provider.stopSession(binding);
    const restarted = buildProvider(session, undefined, { model: "sonnet" });
    restarted.provider.sendTurn(binding, "Continue");
    expect(restarted.fake.getOptions()?.model).toBe("haiku");
    expect(restarted.fake.getOptions()?.resume).toBe("native-model-session");
    void restarted.provider.stopSession(binding);
  });

  test("fresh work sessions honor the provider model when no session override exists", () => {
    const session = sessionRecord();
    const { provider, fake } = buildProvider(session, undefined, { model: "sonnet" });
    const binding = provider.startSession(startInput(session));
    expect(fake.getOptions()?.model).toBe("sonnet");
    void provider.stopSession(binding);
  });
  test("capabilities are structured, no terminal", () => {
    const session = sessionRecord();
    const { provider } = buildProvider(session);
    const caps = provider.capabilities();
    expect(caps.structuredApprovals).toBe(true);
    expect(caps.terminalSurface).toBe(false);
    expect(caps.nativeResume).toBe(true);
  });

  test("synthesizes a session identity through a tool-free one-turn SDK query", async () => {
    const session = sessionRecord();
    const { provider, fake } = buildProvider(session, undefined, {
      model: "opus",
      namingModel: "haiku",
    });

    const pending = provider.synthesizeSessionIdentity({
      prompt: "Fix session naming and keep worktree socket paths short",
      context: contextRecord(),
      runtimeAdapter: "claude-code",
    });
    fake.push({
      type: "result",
      subtype: "success",
      result: "",
      structured_output: {
        title: "Short Provider-Synthesized Session Names",
        worktreeSlug: "short-session-names",
      },
      errors: [],
    } as unknown as SDKMessage);

    await expect(pending).resolves.toEqual({
      title: "Short Provider-Synthesized Session Names",
      worktreeSlug: "short-session",
    });
    expect(fake.getOptions()?.maxTurns).toBe(1);
    expect(fake.getOptions()?.model).toBe("haiku");
    expect(fake.getOptions()?.tools).toEqual([]);
    expect(fake.getOptions()?.persistSession).toBe(false);
    expect(fake.getOptions()?.outputFormat?.type).toBe("json_schema");
    expect(fake.getOptions()?.env?.NO_FERMAT).toBe("1");
    expect(fake.getOptions()?.env?.NO_FILETOFISH).toBe("1");
    const iterator = fake.getPrompt()![Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(JSON.stringify(first.value)).toContain("<request>");
  });

  test("startSession launches query, pushes the prompt, emits turn_started + user chunk", async () => {
    const session = sessionRecord();
    const { provider, fake, events } = buildProvider(session);

    const binding = provider.startSession(startInput(session));
    expect(binding.providerInstanceId).toBe("claude-sdk");
    expect(binding.runtimePayload).toMatchObject({
      transport: "claude-sdk",
      cwd: "/tmp/context-1",
      claudeRuntime: { profile: { hostId: instance.hostId, instanceId: instance.id } },
    });
    expect(fake.getOptions()?.cwd).toBe("/tmp/context-1");
    expect(fake.getOptions()?.includePartialMessages).toBe(true);
    expect(fake.getOptions()?.permissionMode).toBe("default");
    // CLAUDECODE is stripped from the child env so the SDK CLI does not refuse.
    expect(fake.getOptions()?.env?.CLAUDECODE).toBeUndefined();

    const types = events.map((e) => e.type);
    expect(types).toContain("turn_started");
    const userChunk = events.find((e) => e.type === "message_chunk");
    expect(userChunk).toBeDefined();
    if (userChunk?.type !== "message_chunk") throw new Error("narrow");
    expect(userChunk.role).toBe("user");
    expect(userChunk.text).toBe("do a thing");

    // The initial prompt is pushed into the streaming-input queue.
    const iterator = fake.getPrompt()![Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    expect((first.value as SDKUserMessage).type).toBe("user");
  });

  test.each([undefined, "0", "1"])(
    "native task tools default on and respect override %s",
    async (override) => {
      const session = sessionRecord();
      const { provider, fake } = buildProvider(
        session,
        undefined,
        override === undefined ? {} : { env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: override } },
      );
      const binding = provider.startSession(startInput(session));
      try {
        expect(fake.getOptions()?.env?.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe(override ?? "1");
      } finally {
        fake.end();
        await provider.stopSession(binding);
      }
    },
  );

  test.each(["local_agent", "local_workflow"])(
    "native %s lifecycle emits transitions once with launch provenance",
    async (taskType) => {
      const session = sessionRecord();
      const { provider, fake, events } = buildProvider(session);
      const binding = provider.startSession(startInput(session));
      try {
        const rootTurn = events.find((event) => event.type === "turn_started")!.turnId;
        expect(fake.getOptions()?.hooks?.SubagentStart).toBeUndefined();
        expect(fake.getOptions()?.hooks?.SubagentStop).toBeUndefined();
        fake.push({ type: "system", subtype: "init", session_id: "native" } as SDKMessage);
        fake.push({
          type: "assistant",
          parent_tool_use_id: null,
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "launch", name: "Agent", input: {} }],
          },
        } as SDKMessage);
        fake.push({
          type: "system",
          subtype: "task_started",
          task_id: "agent-1",
          tool_use_id: "launch",
          task_type: taskType,
          description: "Reply CHILD_OK",
        } as SDKMessage);
        fake.push({
          type: "system",
          subtype: "task_progress",
          task_id: "agent-1",
          description: "Reply CHILD_OK",
        } as SDKMessage);
        // The terminal can arrive after the parent ends and a different turn starts.
        fake.push({
          type: "result",
          subtype: "success",
          result: "parent done",
          usage: {},
        } as SDKMessage);
        await flush();
        await provider.sendStructuredTurn(binding, { text: "Next parent turn" });
        fake.push({
          type: "system",
          subtype: "task_updated",
          task_id: "agent-1",
          patch: { status: "completed" },
        } as SDKMessage);
        fake.push({
          type: "system",
          subtype: "task_notification",
          task_id: "agent-1",
          tool_use_id: "launch",
          status: "completed",
          summary: "CHILD_OK",
        } as SDKMessage);
        fake.push({
          type: "system",
          subtype: "task_progress",
          task_id: "agent-1",
          description: "late progress",
        } as SDKMessage);
        await flush();
        const work = events.filter((event) => event.type === "child_work_status");
        expect(work.map((event) => event.status)).toEqual(["in_progress", "completed"]);
        for (const event of work)
          expect(event).toMatchObject({
            workId: "agent-1",
            workKind: taskType === "local_agent" ? "subagent" : "workflow",
            threadId: "native:task:agent-1",
            parentThreadId: "native",
            turnId: rootTurn,
            parentTurnId: rootTurn,
          });
        expect(
          events.some((event) => event.type === "notice" && event.text.includes("CHILD_OK")),
        ).toBe(true);
      } finally {
        fake.end();
        await provider.stopSession(binding);
      }
    },
  );

  test("resumeSession launches with the native id and does not dispatch a user turn", () => {
    const session = sessionRecord({ adapterSessionId: "sdk-resume-1" });
    const { provider, fake, events } = buildProvider(session);
    const input = startInput(session);

    provider.resumeSession({ session, context: input.context });

    expect(fake.getOptions()?.resume).toBe("sdk-resume-1");
    expect(events.some((event) => event.type === "turn_started")).toBe(false);
    expect(events.some((event) => event.type === "message_chunk")).toBe(false);
  });

  test.each([
    ["completed", "completed", "completed"],
    ["failed", "failed", "failed"],
    ["killed", "stopped", "cancelled"],
  ] as const)(
    "native %s preserves pause, resume and a new lifecycle for the same child",
    async (nativeStatus, notificationStatus, status) => {
      const session = sessionRecord();
      const { provider, fake, events } = buildProvider(session);
      const binding = provider.startSession(startInput(session));
      const start = {
        type: "system",
        subtype: "task_started",
        task_id: "agent-1",
        task_type: "local_agent",
        description: "Work",
      } as SDKMessage;
      try {
        fake.push(start);
        for (const nativeStatus of ["paused", "paused", "running", "running"] as const)
          fake.push({
            type: "system",
            subtype: "task_updated",
            task_id: "agent-1",
            patch: { status: nativeStatus },
          } as SDKMessage);
        fake.push({
          type: "system",
          subtype: "task_updated",
          task_id: "agent-1",
          patch: { status: nativeStatus },
        } as SDKMessage);
        fake.push({
          type: "system",
          subtype: "task_notification",
          task_id: "agent-1",
          status: notificationStatus,
          summary: "Done",
        } as SDKMessage);
        fake.push(start);
        await flush();
        expect(
          events.filter((event) => event.type === "child_work_status").map((event) => event.status),
        ).toEqual(["in_progress", "paused", "in_progress", status, "in_progress"]);
      } finally {
        fake.end();
        await provider.stopSession(binding);
      }
    },
  );

  test("passes the compiled native Claude executable to the SDK", () => {
    const key = "AGENT_CANVAS_CLAUDE_SDK_EXECUTABLE";
    const previous = process.env[key];
    process.env[key] = "/tmp/embedded-claude";
    try {
      const session = sessionRecord();
      const { provider, fake } = buildProvider(session);
      provider.startSession(startInput(session));
      expect(fake.getOptions()?.pathToClaudeCodeExecutable).toBe("/tmp/embedded-claude");
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });

  test("bypassPermissions maps to permissionMode bypassPermissions (canUseTool still passed)", () => {
    const session = sessionRecord({ launchOptions: { bypassPermissions: true } });
    const { provider, fake } = buildProvider(session);
    provider.startSession(startInput(session));
    expect(fake.getOptions()?.permissionMode).toBe("bypassPermissions");
    // canUseTool is still provided so AskUserQuestion works under bypass.
    expect(typeof fake.getOptions()?.canUseTool).toBe("function");
  });

  test("maps every typed mode to the native Claude SDK permission mode", () => {
    const matrix = [
      ["approval-required", "default"],
      ["auto-accept-edits", "acceptEdits"],
      ["auto", "auto"],
      ["full-access", "bypassPermissions"],
    ] as const;
    for (const [runtimeMode, permissionMode] of matrix) {
      const session = sessionRecord({ launchOptions: { runtimeMode } });
      const harness = buildProvider(session);
      harness.provider.startSession(startInput(session));
      expect(harness.fake.getOptions()?.permissionMode).toBe(permissionMode);
    }
  });

  test("passes session MCPs directly to the SDK and disables duplicate plugin discovery", () => {
    const session = sessionRecord();
    const { provider, fake } = buildProvider(session, {
      root: "/tmp/overlay",
      harness: "claude",
      claudePluginDir: "/tmp/overlay/plugin",
      claudeMcpServers: {
        "private-http": {
          type: "http",
          url: "http://127.0.0.1:4127/mcp/private",
          headers: { authorization: "Bearer ephemeral" },
          command: "must-not-survive",
          args: [],
        },
      },
    });

    provider.startSession(startInput(session));

    expect(fake.getOptions()?.plugins).toEqual([
      { type: "local", path: "/tmp/overlay/plugin", skipMcpDiscovery: true },
    ]);
    expect(fake.getOptions()?.mcpServers).toEqual({
      "private-http": {
        type: "http",
        url: "http://127.0.0.1:4127/mcp/private",
        headers: { authorization: "Bearer ephemeral" },
        alwaysLoad: true,
      },
    });
  });

  test("system init captures the SDK session_id and flips to running", async () => {
    const session = sessionRecord();
    const { provider, fake, events, adapterIds } = buildProvider(session);
    provider.startSession(startInput(session));

    fake.push({
      type: "system",
      subtype: "init",
      session_id: "sdk-xyz",
      model: "claude-opus-4-8",
    } as SDKMessage);
    await flush();

    // A native user echo after init must not duplicate the pre-init synthetic user item.
    fake.push({
      type: "user",
      uuid: "11111111-2222-3333-4444-555555555555",
      session_id: "sdk-xyz",
      message: { role: "user", content: [{ type: "text", text: session.prompt }] },
      parent_tool_use_id: null,
    } as SDKMessage);
    await flush();
    expect(
      events.filter((event) => event.type === "message_chunk" && event.role === "user"),
    ).toHaveLength(1);
    expect(adapterIds).toContainEqual({ sessionId: "session-1", adapterSessionId: "sdk-xyz" });
    expect(events.some((e) => e.type === "session_status" && e.status === "running")).toBe(true);
  });

  test("a gated tool routes through canUseTool -> approval_request -> respondToApproval resolves allow", async () => {
    const session = sessionRecord();
    const { provider, fake, events } = buildProvider(session);
    const binding = provider.startSession(startInput(session));

    const options = fake.getOptions()!;
    const results: PermissionResult[] = [];
    const canUse = options.canUseTool!;
    const permissionPromise = canUse(
      "Bash",
      { command: "rm -rf build" },
      {
        toolUseID: "req-1",
        requestId: "req-1",
        signal: new AbortController().signal,
        title: "Review command",
      },
    ).then((result) => {
      if (result) results.push(result);
    });
    await flush();

    const approval = events.find((e) => e.type === "approval_request");
    expect(approval).toBeDefined();
    if (approval?.type !== "approval_request") throw new Error("narrow");
    expect(approval.requestId).toBe("req-1");
    expect(approval.tool).toBe("Bash");
    expect(approval.detail).toEqual({
      title: "Review command",
      input: { command: "rm -rf build" },
    });
    expect(provider.hasPendingRequest?.(binding, "req-1")).toBe(true);

    expect(approval.approvalId).toBeString();
    expect(approval.bindingId).toBeString();
    const occurrence = { approvalId: approval.approvalId!, bindingId: approval.bindingId! };
    expect(
      provider.respondToApproval(binding, "req-1", "allow", undefined, {
        ...occurrence,
        bindingId: "old-connection",
      }),
    ).toEqual({ status: "stale" });
    expect(
      provider.respondToApproval(binding, "req-1", "allow", undefined, {
        ...occurrence,
        approvalId: "different-occurrence",
      }),
    ).toEqual({ status: "stale" });
    expect(results).toHaveLength(0);
    expect(provider.respondToApproval(binding, "req-1", "allow", undefined, occurrence)).toEqual({
      status: "accepted",
    });
    await permissionPromise;
    expect(provider.hasPendingRequest?.(binding, "req-1")).toBe(false);
    expect(results[0]).toEqual({ behavior: "allow", updatedInput: { command: "rm -rf build" } });
    expect(provider.respondToApproval(binding, "req-1", "allow", undefined, occurrence)).toEqual({
      status: "not_found",
    });
    void provider.stopSession(binding);
    expect(provider.respondToApproval(binding, "req-1", "allow", undefined, occurrence)).toEqual({
      status: "not_found",
    });
  });

  test("deny resolves canUseTool with behavior deny + note as message", async () => {
    const session = sessionRecord();
    const { provider, fake } = buildProvider(session);
    const binding = provider.startSession(startInput(session));

    const results: PermissionResult[] = [];
    void fake.getOptions()!.canUseTool!(
      "Write",
      { path: "/etc/hosts" },
      {
        toolUseID: "req-2",
        requestId: "req-2",
        signal: new AbortController().signal,
      },
    ).then((result) => {
      if (result) results.push(result);
    });
    await flush();

    provider.respondToApproval(binding, "req-2", "deny", "not allowed");
    await flush();
    expect(results[0]).toEqual({ behavior: "deny", message: "not allowed" });
  });

  test("a cancelled SDK permission cannot subsequently be accepted", async () => {
    const session = sessionRecord();
    const { provider, fake, events } = buildProvider(session);
    const binding = provider.startSession(startInput(session));
    const abort = new AbortController();
    const permission = fake.getOptions()!.canUseTool!(
      "Write",
      { path: "cancelled.txt" },
      { toolUseID: "cancelled", requestId: "cancelled", signal: abort.signal },
    );
    const request = events.find((event) => event.type === "approval_request");
    if (request?.type !== "approval_request") throw new Error("Approval missing");
    abort.abort();
    expect(await permission).toMatchObject({ behavior: "deny" });
    expect(
      provider.respondToApproval(binding, request.requestId, "allow", undefined, {
        approvalId: request.approvalId!,
        bindingId: request.bindingId!,
      }),
    ).toEqual({ status: "not_found" });
    void provider.stopSession(binding);
  });

  test("AskUserQuestion -> user_input_request -> respondToUserInput packs the answer", async () => {
    const session = sessionRecord();
    const { provider, fake, events } = buildProvider(session);
    const binding = provider.startSession(startInput(session));

    const input = {
      questions: [
        {
          question: "Which package manager?",
          header: "PkgMgr",
          options: [
            { label: "bun", description: "fast" },
            { label: "npm", description: "default" },
          ],
        },
      ],
    };
    const results: PermissionResult[] = [];
    void fake.getOptions()!.canUseTool!("AskUserQuestion", input, {
      toolUseID: "q-1",
      requestId: "q-1",
      signal: new AbortController().signal,
    }).then((result) => {
      if (result) results.push(result);
    });
    await flush();

    const question = events.find((e) => e.type === "user_input_request");
    expect(question).toBeDefined();
    if (question?.type !== "user_input_request") throw new Error("narrow");
    expect(question.requestId).not.toBe("q-1");
    expect(question.prompt).toContain("Which package manager?");
    expect(question.prompt).toContain("bun / npm");

    await provider.respondToUserInput(binding, question.requestId, "bun");
    await flush();
    expect(results[0]).toEqual({
      behavior: "allow",
      updatedInput: { ...input, answers: { "Which package manager?": "bun" } },
    });
  });

  test("interruptTurn calls query.interrupt()", () => {
    const session = sessionRecord();
    const { provider, fake } = buildProvider(session);
    const binding = provider.startSession(startInput(session));
    provider.interruptTurn(binding);
    expect(fake.interruptCount()).toBe(1);
  });

  test("sendTurn with no live connection lazily resumes via resume: adapterSessionId", () => {
    // Simulate a post-restart binding: no connection in memory, but the session
    // has a persisted adapterSessionId and the binding carries cwd.
    const session = sessionRecord({ adapterSessionId: "sdk-resume-1" });
    const { provider, fake } = buildProvider(session, {
      root: "/tmp/overlay",
      harness: "claude",
      claudePluginDir: "/tmp/overlay/plugin",
      claudeMcpServers: {
        private: { command: "private-mcp", args: ["serve"] },
      },
    });
    const binding: ProviderSessionBinding = {
      sessionId: session.id,
      providerInstanceId: "claude-sdk",
      adapterSessionId: "sdk-resume-1",
      runtimePayload: { transport: "claude-sdk", cwd: "/tmp/context-1" },
      status: "running",
    };

    provider.sendTurn(binding, "continue please");
    // A fresh query is launched with the resume option pointing at the SDK id.
    expect(fake.getOptions()?.resume).toBe("sdk-resume-1");
    expect(fake.getOptions()?.cwd).toBe("/tmp/context-1");
    expect(fake.getOptions()?.plugins).toEqual([
      { type: "local", path: "/tmp/overlay/plugin", skipMcpDiscovery: true },
    ]);
    expect(fake.getOptions()?.mcpServers).toEqual({
      private: { command: "private-mcp", args: ["serve"], alwaysLoad: true },
    });
  });

  test("portable relocation SessionStore is passed to the native SDK resume", () => {
    const session = sessionRecord({ adapterSessionId: "sdk-resume-1" });
    const fake = createFakeQuery();
    const sessionStore = {
      append: async () => undefined,
      load: async () => [{ type: "user", uuid: "entry-1" }],
    };
    const provider = createClaudeSdkProvider({
      instance,
      lookupSession: () => session,
      runQuery: fake.runQuery,
      sessionStoreFor: () => sessionStore,
      now: () => "2026-07-07T00:00:00.000Z",
    });

    provider.startSession(startInput(session));
    expect(fake.getOptions()?.resume).toBe("sdk-resume-1");
    expect(fake.getOptions()?.sessionStore).toBe(sessionStore);
  });

  test("sendTurn cannot resume without an adapterSessionId -> emits a non-fatal error", () => {
    const session = sessionRecord(); // no adapterSessionId
    const { provider, events } = buildProvider(session);
    const binding: ProviderSessionBinding = {
      sessionId: session.id,
      providerInstanceId: "claude-sdk",
      runtimePayload: { transport: "claude-sdk", cwd: "/tmp/context-1" },
      status: "running",
    };
    provider.sendTurn(binding, "hi");
    const error = events.find((e) => e.type === "error");
    expect(error).toBeDefined();
    if (error?.type !== "error") throw new Error("narrow");
    expect(error.fatal).toBe(false);
    expect(error.message).toContain("adapterSessionId");
  });
});

test("Claude structured turns use SDK controls, rich blocks, and advertised catalog", async () => {
  const session = sessionRecord({ prompt: "" });
  const { provider, fake, events } = buildProvider(session);
  const binding = provider.startSession(startInput(session));
  try {
    const catalog = await provider.discoverCatalog(binding);
    expect(catalog.models).toMatchObject([
      {
        id: "sonnet",
        reasoningEfforts: ["low", "high", "max"],
        serviceTiers: ["standard", "fast"],
      },
    ]);
    expect(catalog.commands).toEqual([
      { name: "review", description: "Review code", inputHint: "path" },
    ]);
    await provider.sendStructuredTurn(binding, {
      text: "inspect",
      model: "sonnet",
      mode: "plan",
      reasoningEffort: "high",
      serviceTier: "standard",
      attachments: [{ type: "image", url: "data:image/png;base64,aGVsbG8=" }],
    });
    expect(fake.controls).toEqual([
      { method: "setModel", value: "sonnet" },
      { method: "setPermissionMode", value: "plan" },
      { method: "applyFlagSettings", value: { effortLevel: "high", fastMode: false } },
    ]);
    const prompt = await fake.getPrompt()![Symbol.asyncIterator]().next();
    expect(prompt.value.message.content).toEqual([
      { type: "text", text: "inspect" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } },
    ]);
    await expect(provider.sendStructuredTurn(binding, { text: "overlap" })).rejects.toThrow(
      "already active",
    );
    expect(
      events.find((event) => event.type === "message_chunk" && event.role === "user"),
    ).toMatchObject({
      turnId: events.find((e) => e.type === "turn_started")?.turnId,
      itemId: `user:${events.find((e) => e.type === "turn_started")?.turnId}`,
      contentMode: "snapshot",
    });
    fake.push({ type: "result", subtype: "success", stop_reason: "end_turn" } as SDKMessage);
    await flush();
    let compacted = false;
    const completion = provider.compact(binding).then(() => {
      compacted = true;
    });
    expect((await fake.getPrompt()![Symbol.asyncIterator]().next()).value.message.content).toEqual([
      { type: "text", text: "/compact" },
    ]);
    expect(compacted).toBe(false);
    fake.push({ type: "result", subtype: "success", stop_reason: "end_turn" } as SDKMessage);
    await completion;
    expect(compacted).toBe(true);
  } finally {
    void provider.stopSession(binding);
  }
});

test("Claude session approval rescopes persistent suggestions and supports native whole-tool fallback", async () => {
  const session = sessionRecord();
  const { provider, fake, events } = buildProvider(session);
  const binding = provider.startSession(startInput(session));
  try {
    for (const suggestions of [
      undefined,
      [
        {
          type: "addRules" as const,
          rules: [{ toolName: "Bash", ruleContent: "echo:*" }],
          behavior: "allow" as const,
          destination: "localSettings" as const,
        },
      ],
    ]) {
      const pending = fake.getOptions()!.canUseTool!(
        "Bash",
        { command: "echo ok" },
        {
          toolUseID: "session-permission",
          requestId: "session-permission",
          signal: new AbortController().signal,
          suggestions,
        },
      );
      await flush();
      const approval = events.filter((event) => event.type === "approval_request").at(-1)!;
      expect(
        approval.type === "approval_request" &&
          approval.choices?.some((choice) => choice.id === "session" && choice.scope === "session"),
      ).toBe(true);
      expect(
        provider.respondToApproval(
          binding,
          "session-permission",
          "allow",
          undefined,
          undefined,
          "session",
        ),
      ).toEqual({ status: "accepted" });
      const result = await pending;
      expect(result).toMatchObject({
        behavior: "allow",
        updatedPermissions: [
          {
            type: "addRules",
            destination: "session",
            behavior: "allow",
            rules: [{ toolName: "Bash", ...(suggestions ? { ruleContent: "echo:*" } : {}) }],
          },
        ],
      });
    }
  } finally {
    void provider.stopSession(binding);
  }
});

test("Claude delayed child output retains the exact native root tool launch turn", async () => {
  const session = sessionRecord();
  const { provider, fake, events } = buildProvider(session);
  const binding = provider.startSession(startInput(session));
  try {
    const root = events.find((event) => event.type === "turn_started")!.turnId;
    fake.push({
      type: "assistant",
      uuid: "root-assistant",
      session_id: "native",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id: "launch-child", name: "Agent", input: { prompt: "work" } },
        ],
      },
    } as unknown as SDKMessage);
    fake.push({
      type: "result",
      subtype: "success",
      session_id: "native",
      result: "root done",
      usage: {},
    } as unknown as SDKMessage);
    fake.push({
      type: "assistant",
      uuid: "child-assistant",
      session_id: "native",
      parent_tool_use_id: "launch-child",
      message: { role: "assistant", content: [{ type: "text", text: "late child" }] },
    } as unknown as SDKMessage);
    await flush();
    expect(
      events.find((event) => event.type === "message_chunk" && event.text === "late child"),
    ).toMatchObject({ parentTurnId: root });
  } finally {
    void provider.stopSession(binding);
  }
});

test("Claude native background snapshots and patches preserve liveness without invented ancestry", async () => {
  const session = sessionRecord();
  const { provider, fake, events } = buildProvider(session);
  const binding = provider.startSession(startInput(session));
  try {
    fake.push({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        { task_id: "recovered", task_type: "local_bash", description: "Recovered native shell" },
      ],
    } as unknown as SDKMessage);
    fake.push({
      type: "system",
      subtype: "task_updated",
      task_id: "recovered",
      patch: { status: "paused" },
    } as unknown as SDKMessage);
    fake.push({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [],
    } as unknown as SDKMessage);
    await flush();
    const work = events.filter((event) => event.type === "child_work_status");
    expect(work.map((event) => event.type === "child_work_status" && event.status)).toEqual([
      "in_progress",
      "paused",
      "inactive",
    ]);
    expect(work.every((event) => !event.parentTurnId && !event.turnId)).toBe(true);
    expect(work[0]).toMatchObject({ workKind: "background" });
    await expect(
      provider.sendStructuredTurn(binding, { text: "must remain fenced by root" }),
    ).rejects.toThrow("active");
  } finally {
    void provider.stopSession(binding);
  }
});

test("replaced Claude query cannot adopt late native init or emit lifecycle into the current connection", async () => {
  const session = sessionRecord();
  const old = createFakeQuery(),
    current = createFakeQuery();
  let calls = 0;
  const statuses: string[] = [];
  const nativeIds: string[] = [],
    events: RuntimeEvent[] = [];
  const provider = createClaudeSdkProvider({
    instance,
    lookupSession: () => session,
    runQuery: (input) => (++calls === 1 ? old : current).runQuery(input),
    updateAdapterSessionId: (_, id) => nativeIds.push(id),
  });
  provider.onEvent((event) => events.push(event));
  const first = provider.startSession(startInput(session));
  void provider.stopSession(first);
  const second = provider.startSession(startInput(session));
  try {
    const before = events.length;
    const statusBefore = statuses.length;
    old.push({ type: "system", subtype: "init", session_id: "stale-native" } as SDKMessage);
    await flush();
    expect(nativeIds).toEqual([]);
    expect(events).toHaveLength(before);
    expect(statuses).toHaveLength(statusBefore);
    current.push({ type: "system", subtype: "init", session_id: "current-native" } as SDKMessage);
    await flush();
    expect(nativeIds).toEqual(["current-native"]);
    void provider.stopSession(second);
    const stoppedCount = events.length;
    current.push({ type: "system", subtype: "init", session_id: "stopped-native" } as SDKMessage);
    await flush();
    expect(events).toHaveLength(stoppedCount);
    expect(nativeIds).toEqual(["current-native"]);
  } finally {
    old.end();
    current.end();
    void provider.stopSession(first);
  }
});

test("rejected native identity fails the query before reporting a running lifecycle", async () => {
  const session = sessionRecord();
  const fake = createFakeQuery(),
    events: RuntimeEvent[] = [];
  const provider = createClaudeSdkProvider({
    instance,
    lookupSession: () => session,
    runQuery: fake.runQuery,
    updateAdapterSessionId: () => {
      throw new Error("Native identity mismatch");
    },
  });
  provider.onEvent((event) => events.push(event));
  const binding = provider.startSession(startInput(session));
  try {
    fake.push({ type: "system", subtype: "init", session_id: "wrong-native" } as SDKMessage);
    await flush();
    expect(
      events.some((event) => event.type === "session_status" && event.status === "running"),
    ).toBe(false);
    expect(
      events.some(
        (event) => event.type === "error" && event.message === "Native identity mismatch",
      ),
    ).toBe(true);
  } finally {
    void provider.stopSession(binding);
  }
});

test("lazy catalog resume followed by accepted input survives deferred recovery without opening a second SDK query", async () => {
  const session = sessionRecord({ adapterSessionId: "sdk-existing", status: "running" });
  const fake = createFakeQuery(),
    events: RuntimeEvent[] = [];
  let queries = 0;
  const provider = createClaudeSdkProvider({
    instance,
    lookupSession: () => session,
    runQuery: (input) => {
      queries++;
      return fake.runQuery(input);
    },
  });
  provider.onEvent((event) => events.push(event));
  const binding: ProviderSessionBinding = {
    sessionId: session.id,
    providerInstanceId: instance.id,
    adapterSessionId: session.adapterSessionId,
    status: session.status,
    runtimePayload: { cwd: contextRecord().path },
  };
  try {
    await provider.discoverCatalog(binding);
    await provider.sendStructuredTurn(binding, {
      text: "already accepted",
      submissionId: "exact-submission",
    });
    const started = events.find((event) => event.type === "turn_started");
    expect(started?.submissionId).toBe("exact-submission");
    const resumed = provider.resumeSession({ session, context: contextRecord() });
    expect(queries).toBe(1);
    expect(resumed.adapterSessionId).toBe("sdk-existing");
    expect(() => provider.startSession(startInput(session))).toThrow(
      "already has an owned native connection",
    );
    expect(() =>
      provider.resumeSession({
        session: { ...session, adapterSessionId: "wrong-native" },
        context: contextRecord(),
      }),
    ).toThrow("differs from the owned connection");
    const input = fake.getPrompt();
    expect(typeof input).not.toBe("string");
    if (typeof input === "string" || !input) throw new Error("Expected streaming SDK input");
    const message = await input[Symbol.asyncIterator]().next();
    expect(message.value?.message.content).toEqual([{ type: "text", text: "already accepted" }]);
    fake.push({
      type: "result",
      subtype: "success",
      session_id: "sdk-existing",
      stop_reason: "end_turn",
      result: "done",
      total_cost_usd: 0,
      usage: {},
    } as SDKMessage);
    await flush();
    expect(
      events.some((event) => event.type === "turn_finished" && event.turnId === started?.turnId),
    ).toBe(true);
    expect(
      events.filter((event) => event.type === "message_chunk" && event.role === "user"),
    ).toHaveLength(1);
  } finally {
    void provider.stopSession(binding);
  }
});

test("passive catalog and recovery reads do not revive an explicitly stopped Claude session", async () => {
  const session = sessionRecord({ adapterSessionId: "sdk-existing", status: "stopped" });
  const fake = createFakeQuery();
  let queries = 0;
  const provider = createClaudeSdkProvider({
    instance,
    lookupSession: () => session,
    runQuery: (input) => {
      queries++;
      return fake.runQuery(input);
    },
  });
  const binding: ProviderSessionBinding = {
    sessionId: session.id,
    providerInstanceId: instance.id,
    adapterSessionId: session.adapterSessionId,
    status: session.status,
    runtimePayload: { cwd: contextRecord().path },
  };
  try {
    await expect(provider.discoverCatalog(binding)).rejects.toThrow("No Claude SDK connection");
    expect((await provider.reconcileNativeTurn(binding, "old-turn")).state).toBe("unknown");
    expect(queries).toBe(0);
    provider.resumeSession({ session, context: contextRecord() });
    await provider.discoverCatalog(binding);
    expect(queries).toBe(1);
  } finally {
    void provider.stopSession(binding);
  }
});

test("explicit input can lazily resume a finished disconnected Claude session without passive catalog revival", async () => {
  const session = sessionRecord({ adapterSessionId: "sdk-finished", status: "finished" });
  const fake = createFakeQuery();
  let queries = 0;
  const provider = createClaudeSdkProvider({
    instance,
    lookupSession: () => session,
    runQuery: (input) => {
      queries++;
      return fake.runQuery(input);
    },
  });
  const binding: ProviderSessionBinding = {
    sessionId: session.id,
    providerInstanceId: instance.id,
    adapterSessionId: session.adapterSessionId,
    status: session.status,
    runtimePayload: { cwd: contextRecord().path },
  };
  try {
    await expect(provider.discoverCatalog(binding)).rejects.toThrow("No Claude SDK connection");
    expect(queries).toBe(0);
    await provider.sendStructuredTurn(binding, { text: "explicit followup" });
    expect(queries).toBe(1);
    expect(fake.getOptions()?.resume).toBe("sdk-finished");
    const input = fake.getPrompt();
    if (!input || typeof input === "string") throw new Error("Expected streaming input");
    expect((await input[Symbol.asyncIterator]().next()).value?.message.content).toEqual([
      { type: "text", text: "explicit followup" },
    ]);
  } finally {
    void provider.stopSession(binding);
  }
});

test("explicit resume replaces an exhausted SDK query and a failed query instead of reusing a dead connection", async () => {
  for (const outcome of ["exhausted", "failed"]) {
    const session = sessionRecord({
      adapterSessionId: "sdk-existing",
      status: "running",
      prompt: "",
    });
    const first = createFakeQuery(),
      second = createFakeQuery();
    let queries = 0;
    const provider = createClaudeSdkProvider({
      instance,
      lookupSession: () => session,
      runQuery: (input) => {
        queries++;
        if (outcome === "failed" && queries === 1)
          throw new Error("controlled native startup failure");
        return (queries === 1 ? first : second).runQuery(input);
      },
    });
    const input = { session, context: contextRecord() };
    const binding = provider.resumeSession(input);
    try {
      first.end();
      await flush();
      provider.resumeSession(input);
      expect(queries).toBe(2);
      await provider.sendStructuredTurn(binding, { text: "one explicit followup" });
      const prompt = second.getPrompt();
      if (!prompt || typeof prompt === "string") throw new Error("Expected streaming input");
      expect((await prompt[Symbol.asyncIterator]().next()).value?.message.content).toEqual([
        { type: "text", text: "one explicit followup" },
      ]);
    } finally {
      void provider.stopSession(binding);
      first.end();
      second.end();
    }
  }
});

test("a resumed root SDK result without a locally owned turn cannot complete interrupted durable work", async () => {
  const session = sessionRecord({
    adapterSessionId: "sdk-existing",
    status: "running",
    prompt: "",
  });
  const fake = createFakeQuery(),
    events: RuntimeEvent[] = [];
  const provider = createClaudeSdkProvider({
    instance,
    lookupSession: () => session,
    runQuery: fake.runQuery,
  });
  provider.onEvent((event) => events.push(event));
  const binding = provider.resumeSession({ session, context: contextRecord() });
  try {
    for (const subtype of ["success", "error_during_execution"] as const)
      fake.push({
        type: "result",
        subtype,
        session_id: "sdk-existing",
        uuid: "11111111-2222-3333-4444-555555555555",
        stop_reason: "end_turn",
        result: "unscoped native output",
        errors: ["unscoped provider failure"],
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
      } as unknown as SDKMessage);
    await flush();
    expect(events.filter((event) => event.type === "turn_finished")).toHaveLength(0);
    expect(
      events.filter(
        (event) => event.type === "notice" && event.text.includes("remains unconfirmed"),
      ),
    ).toHaveLength(1);
    expect(
      events.some(
        (event) => event.type === "error" && event.message === "unscoped provider failure",
      ),
    ).toBe(true);
    const catalog = await provider.discoverCatalog(binding);
    expect(catalog.metadata?.protocolDiagnostics).toMatchObject({
      unscopedResults: 2,
      lastUnscopedResult: {
        subtype: "error_during_execution",
        nativeResultId: "11111111-2222-3333-4444-555555555555",
      },
    });
    expect((await provider.reconcileNativeTurn(binding, "durable-interrupted-turn")).state).toBe(
      "unknown",
    );
    await provider.sendStructuredTurn(binding, {
      text: "explicit locally admitted input",
      submissionId: "new-submission",
    });
    const started = events.find((event) => event.type === "turn_started");
    fake.push({
      type: "result",
      subtype: "success",
      session_id: "sdk-existing",
      stop_reason: "end_turn",
      result: "done",
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
    } as unknown as SDKMessage);
    await flush();
    const finished = events.filter((event) => event.type === "turn_finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]?.turnId).toBe(started?.turnId);
    expect(events.filter((event) => event.type === "usage").at(-1)?.turnId).toBe(started?.turnId);
  } finally {
    void provider.stopSession(binding);
  }
});

test("late mismatched or malformed native results do not finish or tag a fresh local turn", async () => {
  const session = sessionRecord({
    adapterSessionId: "sdk-existing",
    status: "running",
    prompt: "",
  });
  const fake = createFakeQuery(),
    events: RuntimeEvent[] = [];
  const provider = createClaudeSdkProvider({
    instance,
    lookupSession: () => session,
    runQuery: fake.runQuery,
  });
  provider.onEvent((event) => events.push(event));
  const binding = provider.resumeSession({ session, context: contextRecord() });
  try {
    await provider.sendStructuredTurn(binding, { text: "fresh input" });
    const current = events.find((event) => event.type === "turn_started")!.turnId!;
    const old = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    for (const correlation of [
      { user_message_uuid: old },
      { user_message_uuids: [old] },
      { user_message_uuid: null },
      { user_message_uuid: current, user_message_uuids: [old] },
    ]) {
      const before = events.length;
      fake.push({
        type: "result",
        subtype: "error_during_execution",
        session_id: "sdk-existing",
        errors: ["old native error"],
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
        ...correlation,
      } as unknown as SDKMessage);
      await flush();
      const added = events.slice(before);
      expect(added.some((event) => event.type === "turn_finished")).toBe(false);
      expect(
        added
          .filter((event) => event.type === "usage" || event.type === "error")
          .every((event) => event.turnId === undefined),
      ).toBe(true);
      await expect(
        provider.sendStructuredTurn(binding, { text: "must remain fenced" }),
      ).rejects.toThrow("already active");
    }
    fake.push({
      type: "result",
      subtype: "success",
      session_id: "sdk-existing",
      user_message_uuid: old,
      user_message_uuids: [old, current],
      stop_reason: "end_turn",
      result: "fresh done",
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
    } as unknown as SDKMessage);
    await flush();
    expect(events.filter((event) => event.type === "turn_finished")).toHaveLength(1);
    expect(events.find((event) => event.type === "turn_finished")?.turnId).toBe(current);
    expect(events.filter((event) => event.type === "usage").at(-1)?.turnId).toBe(current);
    expect((await provider.discoverCatalog(binding)).metadata?.protocolDiagnostics).toMatchObject({
      lastResultCorrelation: {
        status: "matched",
        userMessageUuid: old,
        userMessageUuids: [old, current],
      },
    });
  } finally {
    void provider.stopSession(binding);
  }
});

test("only credential-fenced daemon catalog discovery bypasses native MCP approval", async () => {
  const record = sessionRecord();
  const overlay: SessionLibraryOverlayRuntime = {
    root: "/tmp/catalog-overlay",
    harness: "claude",
    processEnv: {
      AGENT_CANVAS_DAEMON_URL: "http://127.0.0.1:4127",
      AGENT_CANVAS_SESSION_CAPABILITY: "private-catalog-capability",
    },
    claudeMcpServers: {
      "agent-canvas": {
        url: "http://127.0.0.1:4127/mcp/agent-canvas",
        headers: { authorization: "Bearer private-catalog-capability" },
      },
    },
  };
  const f = buildProvider(record, overlay);
  const binding = f.provider.startSession(startInput(record));
  try {
    const callback = f.fake.getOptions()!.canUseTool!;
    const result = await callback(
      "mcp__agent-canvas__list_integration_catalog",
      {},
      {
        toolUseID: "catalog",
        requestId: "catalog",
        signal: new AbortController().signal,
      },
    );
    expect(result?.behavior).toBe("allow");
    expect(f.events.some((e) => e.type === "approval_request")).toBe(false);
    const external = callback(
      "mcp__agent-canvas__request_integration_authorization",
      { setupPlanId: "plan" },
      {
        toolUseID: "grant",
        requestId: "grant",
        signal: new AbortController().signal,
      },
    );
    await flush();
    const request = f.events.find((e) => e.type === "approval_request");
    expect(request?.type).toBe("approval_request");
    f.fake.end();
    await f.provider.stopSession(binding);
    expect((await external)?.behavior).toBe("deny");
  } finally {
    f.fake.end();
    await f.provider.stopSession(binding);
  }
  const forged = buildProvider(record, {
    ...overlay,
    processEnv: { ...overlay.processEnv, AGENT_CANVAS_SESSION_CAPABILITY: "different-capability" },
  });
  const forgedBinding = forged.provider.startSession(startInput(record));
  try {
    const result = forged.fake.getOptions()!.canUseTool!(
      "mcp__agent-canvas__list_integration_catalog",
      {},
      {
        toolUseID: "catalog",
        requestId: "catalog",
        signal: new AbortController().signal,
      },
    );
    await flush();
    expect(forged.events.some((e) => e.type === "approval_request")).toBe(true);
    forged.fake.end();
    await forged.provider.stopSession(forgedBinding);
    expect((await result)?.behavior).toBe("deny");
  } finally {
    forged.fake.end();
    await forged.provider.stopSession(forgedBinding);
  }
});

test("native continuation readiness requires observed identity and zero-inference status output", async () => {
  for (const scenario of ["success", "wrong-native", "inference", "queued"]) {
    const fake = createFakeQuery();
    const session = sessionRecord({
      adapterSessionId: "native-original",
      prompt: "",
      status: "running",
    });
    const provider = createClaudeSdkProvider({
      instance,
      lookupSession: () => session,
      runQuery: fake.runQuery,
    });
    const events: RuntimeEvent[] = [];
    provider.onEvent((event) => events.push(event));
    const binding = provider.resumeSession({ session, context: contextRecord() });
    const ready = provider.confirmNativeResume(binding);
    const input = await fake.getPrompt()![Symbol.asyncIterator]().next();
    expect(input.value?.message.content).toBe("/status");
    fake.push({
      type: "system",
      subtype: "init",
      session_id: scenario === "wrong-native" ? "wrong" : "native-original",
    } as SDKMessage);
    if (scenario !== "wrong-native") {
      fake.push({
        type: "assistant",
        session_id: "native-original",
        message: { role: "assistant", content: [{ type: "text", text: "local status output" }] },
      } as SDKMessage);
      fake.push({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "native-original",
        queued_turn_count: scenario === "queued" ? 1 : 0,
        duration_ms: 0,
        duration_api_ms: 0,
        num_turns: 0,
        result: "",
        stop_reason: null,
        total_cost_usd: 0,
        permission_denials: [],
        uuid: crypto.randomUUID(),
        modelUsage: {
          restoredModel: {
            inputTokens: 200,
            outputTokens: 40,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            webSearchRequests: 0,
            costUSD: 0,
            contextWindow: 200000,
            maxOutputTokens: 4096,
          },
        },
        usage: {
          input_tokens: scenario === "inference" ? 1 : 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
          inference_geo: "",
          iterations: [],
          output_tokens_details: { thinking_tokens: 0 },
          server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
          service_tier: "standard",
          speed: "standard",
        },
      } as SDKMessage);
    }
    try {
      if (scenario === "success") {
        const receipt = await ready;
        expect(receipt).toMatchObject({
          providerInstanceId: instance.id,
          adapterSessionId: "native-original",
          runtimeGenerationId: binding.runtimePayload?.claudeRuntime?.runtimeGenerationId,
        });
        expect(
          events.some((event) =>
            ["turn_started", "turn_finished", "message_chunk"].includes(event.type),
          ),
        ).toBe(false);
      } else await expect(ready).rejects.toThrow();
      expect(session.adapterSessionId).toBe("native-original");
    } finally {
      fake.end();
      await provider.stopSession(binding);
    }
  }
});

test("ordinary SDK lazy resume rotates the persisted generation without mutating an old binding", async () => {
  const first = createFakeQuery(),
    second = createFakeQuery();
  let queries = 0;
  const session = sessionRecord({
    adapterSessionId: "native-original",
    status: "running",
    prompt: "",
  });
  const provider = createClaudeSdkProvider({
    instance,
    lookupSession: () => session,
    lookupBinding: (id) => service.getBinding(id),
    persistBinding: (binding, expected) => service.persistRuntimeBinding(binding, expected),
    runQuery: (args) => (queries++ === 0 ? first : second).runQuery(args),
  });
  const service = createProviderService({ defaultProvider: provider });
  const initial = service.start(session, contextRecord(), {
    runtimeAdapter: "claude-code",
    providerInstanceId: instance.id,
    prompt: "",
  });
  const oldGeneration = initial.runtimePayload?.claudeRuntime?.runtimeGenerationId;
  first.end();
  await provider.stopSession(initial);
  const admitted: RuntimeEvent[] = [];
  service.onEvent((event) => admitted.push(event));
  service.followUp(session, "explicit next input");
  const current = service.getBinding(session.id)!;
  expect(queries).toBe(2);
  expect(current.runtimePayload?.claudeRuntime?.runtimeGenerationId).not.toBe(oldGeneration);
  expect(admitted[0]).toMatchObject({
    type: "session_status",
    status: "starting",
    runtimeGenerationId: current.runtimePayload?.claudeRuntime?.runtimeGenerationId,
  });
  expect(admitted.findIndex((event) => event.type === "turn_started")).toBeGreaterThan(0);
  expect(initial.runtimePayload?.claudeRuntime?.runtimeGenerationId).toBe(oldGeneration);
  expect(() => service.persistRuntimeBinding(initial)).toThrow("superseded");
  second.end();
  await service.stop(session);
});

test("passive SDK reads cannot reconnect while Stop owns cleanup or after archive", async () => {
  for (const status of ["stopping", "archived"] as const) {
    const session = sessionRecord({ adapterSessionId: "native", status });
    let queries = 0;
    const fake = createFakeQuery();
    const provider = createClaudeSdkProvider({
      instance,
      lookupSession: () => session,
      runQuery: (args) => {
        queries++;
        return fake.runQuery(args);
      },
    });
    const binding = {
      sessionId: session.id,
      providerInstanceId: instance.id,
      adapterSessionId: "native",
      status,
      runtimePayload: { cwd: contextRecord().path },
    };
    await expect(provider.discoverCatalog(binding)).rejects.toThrow("No Claude SDK connection");
    expect((await provider.reconcileNativeTurn(binding, "old-turn")).state).toBe("unknown");
    expect(queries).toBe(0);
  }
});

test("explicit empty-input SDK recovery publishes its admitted generation after persistence", async () => {
  const original = createFakeQuery();
  const fake = createFakeQuery();
  const session = sessionRecord({ status: "stopped", adapterSessionId: "native", prompt: "" });
  let queries = 0;
  const provider = createClaudeSdkProvider({
    instance,
    lookupSession: () => session,
    lookupBinding: (id) => service.getBinding(id),
    runQuery: (args) => {
      queries++;
      return (queries === 1 ? original : fake).runQuery(args);
    },
  });
  const service = createProviderService({ defaultProvider: provider });
  const initial = service.start(session, contextRecord(), {
    runtimeAdapter: "claude-code",
    prompt: "",
  });
  original.end();
  await provider.stopSession(initial);
  const events: RuntimeEvent[] = [];
  service.onEvent((e) => {
    if (e.type === "session_status")
      expect(
        service.getBinding(session.id)?.runtimePayload?.claudeRuntime?.runtimeGenerationId,
      ).toBe(e.runtimeGenerationId);
    events.push(e);
  });
  const first = await service.resume(session, contextRecord());
  const again = await service.resume(session, contextRecord());
  expect(first.status).toBe("starting");
  expect(again.status).toBe("starting");
  expect(queries).toBe(2);
  expect(events.filter((e) => e.type === "session_status").map((e) => e.status)).toEqual([
    "starting",
    "starting",
  ]);
  expect(events.some((e) => e.type === "turn_started" || e.type === "message_chunk")).toBe(false);
  fake.end();
  await service.stop(session);
});
