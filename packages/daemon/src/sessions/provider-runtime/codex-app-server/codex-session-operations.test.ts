import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { RuntimeEvent, StartSessionInput } from "@agent-canvas/shared";
import { buildCodexTurnParams, createCodexAppServerProvider } from "./codex-app-server-provider";

function namingHarness(
  failure: (attempt: number) => string | undefined,
  historyMode: "legacy" | "paginated" = "legacy",
  root = false,
  unsafeFeature = false,
  turnResult?: unknown,
  nativeRequest?: (method: string, params: Record<string, unknown>) => unknown,
) {
  const stdout = new PassThrough();
  const names: string[] = [];
  const nativeThreads = new Map<string, unknown>();
  const responses: unknown[] = [];
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  let launchArgs: string[] = [];
  const metadata: Record<string, unknown>[] = [];
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: new PassThrough(),
    stdin: {
      write(
        chunk: string,
        encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
        completion?: (error?: Error | null) => void,
      ) {
        const callback = typeof encodingOrCallback === "function" ? encodingOrCallback : completion;
        const { id, method, params } = JSON.parse(chunk);
        if (id === undefined) return true;
        if (method === undefined) {
          responses.push(JSON.parse(chunk));
          callback?.();
          return true;
        }
        requests.push({ method, params });
        queueMicrotask(() => {
          let result: unknown = {};
          let error: { code: number; message: string } | undefined;
          if (method === "thread/start")
            result = {
              thread: { id: "naming-thread", historyMode },
              ...(root ? { sandbox: { type: "readOnly" }, approvalPolicy: "never" } : {}),
            };
          if (method === "config/read")
            result = {
              config: {
                features: {
                  shell_tool: unsafeFeature,
                  unified_exec: false,
                  multi_agent: false,
                  js_repl: false,
                  code_mode: false,
                  apply_patch_freeform: false,
                  enable_mcp_apps: false,
                  apps: false,
                  browser_use: false,
                  computer_use: false,
                  image_generation: false,
                  hooks: false,
                  multi_agent_v2: false,
                  plugins: false,
                  skill_mcp_dependency_install: false,
                  view_image: false,
                },
                web_search: "disabled",
              },
            };
          if (method === "mcpServerStatus/list")
            result = {
              data: [
                {
                  name: "maestro",
                  tools: {
                    list_work: {},
                    inspect_work: {},
                    list_targets: {},
                    preflight_task: {},
                    ask_clarification: {},
                    delegate_task: {},
                    follow_up_work: {},
                    stop_work: {},
                    set_objective_state: {},
                    speak: {},
                  },
                  resources: [],
                  resourceTemplates: [],
                },
              ],
              nextCursor: null,
            };
          if (method === "thread/read")
            result = {
              thread: nativeThreads.get(params.threadId as string) ?? {
                turns: [{ id: "retained-turn" }],
              },
            };
          if (method === "turn/start")
            result = turnResult ?? {
              turn: { id: params.threadId === "child-native" ? "child-next" : "root-next" },
            };
          if (method === "thread/turns/list") {
            result = params.cursor
              ? { data: [{ id: "turn-1" }], nextCursor: null }
              : { data: [{ id: "turn-3" }, { id: "turn-2" }], nextCursor: "older-turns" };
          }
          if (method === "thread/name/set") {
            names.push(params.name);
            const message = failure(names.length);
            if (message) error = { code: -32603, message };
          }
          result = nativeRequest?.(method, params) ?? result;
          stdout.write(`${JSON.stringify({ id, ...(error ? { error } : { result }) })}\n`);
        });
        return true;
      },
    },
    kill() {
      return true;
    },
  });
  const timestamp = "2026-09-08T00:00:00.000Z";
  const input: StartSessionInput = {
    session: {
      id: "naming-session",
      hostId: "local",
      contextId: "naming-context",
      runtimeAdapter: "codex-cli",
      title: "Initial title",
      prompt: "",
      status: "created",
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    context: {
      id: "naming-context",
      hostId: "local",
      path: process.cwd(),
      type: "repo_worktree",
      label: "Naming test",
      createdAt: timestamp,
      lastUsedAt: timestamp,
    },
    request: { runtimeAdapter: "codex-cli", prompt: root ? "Inspect existing work" : "" },
  };
  const provider = createCodexAppServerProvider({
    instance: {
      id: "codex-app-server",
      kind: "codex-cli",
      hostId: "local",
      label: "Codex",
      transport: "codex-app-server",
      config: {},
      enabled: true,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    lookupSession: () => input.session,
    maestroSessionProfile: () => (root ? { model: "gpt-5.6-luna" } : undefined),
    updateRuntimeMetadata: (_id, value) => metadata.push(value),
    spawnAppServer: (_cwd, _env, args) => {
      launchArgs = args ?? [];
      return child;
    },
  });
  const events: RuntimeEvent[] = [];
  provider.onEvent((event) => events.push(event));
  const binding = provider.startSession(input);
  return {
    provider,
    binding,
    events,
    names,
    requests,
    launchArgs,
    metadata,
    stdout,
    responses,
    nativeThreads,
    child,
    input,
  };
}

test("runtime refresh requires native idle and no background terminals", async () => {
  for (const [status, data, cursor, allowed] of [
    ["idle", [], null, true],
    [undefined, [], null, false],
    ["active", [], null, false],
    ["idle", [{ id: "background" }], null, false],
    ["idle", [], "more", false],
  ] as const) {
    const h = namingHarness(
      () => undefined,
      "legacy",
      false,
      false,
      undefined,
      (method) => {
        if (method === "thread/read")
          return { thread: { status: status ? { type: status } : undefined } };
        if (method === "thread/backgroundTerminals/list") return { data, nextCursor: cursor };
      },
    );
    if (allowed) await h.provider.assertRuntimeRefreshable(h.binding);
    else await expect(h.provider.assertRuntimeRefreshable(h.binding)).rejects.toThrow("idle state");
  }
});
test("runtime refresh rejects a native activity change during the idle probe", async () => {
  const h = namingHarness(
    () => undefined,
    "legacy",
    false,
    false,
    undefined,
    (method) => {
      if (method === "thread/read") return { thread: { status: { type: "idle" } } };
      if (method === "thread/backgroundTerminals/list") {
        h.stdout.write(
          JSON.stringify({
            method: "thread/status/changed",
            params: { threadId: "naming-thread", status: { type: "active", activeFlags: [] } },
          }) + "\n",
        );
        return { data: [], nextCursor: null };
      }
    },
  );
  await expect(h.provider.assertRuntimeRefreshable(h.binding)).rejects.toThrow(
    "activity could not be verified",
  );
});

test("native snapshots seed idle, retain child scope, and clear only observed native flags", async () => {
  const h = namingHarness(
    () => undefined,
    "legacy",
    false,
    false,
    undefined,
    (method) =>
      method === "thread/start"
        ? { thread: { id: "naming-thread", status: { type: "idle" } } }
        : undefined,
  );
  const observe = (threadId: string, status: unknown) =>
    h.stdout.write(
      `${JSON.stringify({
        method: "thread/status/changed",
        params: { threadId, status },
      })}\n`,
    );
  try {
    await h.provider.renameSession(h.binding, "Ready");
    expect(h.events).toContainEqual(
      expect.objectContaining({
        type: "runtime_observation",
        threadId: "naming-thread",
        activity: "idle",
      }),
    );
    observe("naming-thread", { type: "active", activeFlags: ["waitingOnUserInput"] });
    const waiting = h.events
      .slice()
      .reverse()
      .find(
        (event) => event.type === "runtime_observation" && event.attention?.state === "waiting",
      );
    expect(waiting).toMatchObject({
      attention: { id: "codex:naming-thread:waitingOnUserInput", state: "waiting" },
    });
    const count = h.events.length;
    observe("naming-thread", { type: "active", activeFlags: ["waitingOnUserInput"] });
    expect(h.events).toHaveLength(count);
    observe("child-native", { type: "idle" });
    expect(h.events.slice(count)).toHaveLength(3);
    expect(
      h.events
        .slice(count)
        .every(
          (event) => event.threadId === "child-native" && event.parentThreadId === "naming-thread",
        ),
    ).toBe(true);
    observe("naming-thread", { type: "notLoaded" });
    expect(h.events.at(-1)).toMatchObject({ type: "runtime_observation", activity: "unavailable" });
    expect(h.events.at(-1)).not.toHaveProperty("attention");
    observe("naming-thread", { type: "idle" });
    expect(h.events.at(-1)).toMatchObject({
      attention: { id: "codex:naming-thread:waitingOnUserInput", state: "resolved" },
    });
    h.child.emit("exit", 0);
    expect(h.events.at(-2)).toMatchObject({ type: "runtime_observation", activity: "unavailable" });
    expect(h.events.at(-1)).toMatchObject({
      type: "session_status",
      status: "finished",
      termination: { reason: "exit", exitCode: 0 },
    });
  } finally {
    void h.provider.stopSession(h.binding);
  }
});

test("a thread read repairs missed status pushes but cannot overwrite a newer native notification", async () => {
  let duringRead: (() => void) | undefined;
  const h = namingHarness(
    () => undefined,
    "legacy",
    false,
    false,
    undefined,
    (method) => {
      if (method !== "thread/read") return undefined;
      duringRead?.();
      return { thread: { id: "naming-thread", status: { type: "idle" }, turns: [] } };
    },
  );
  try {
    await h.provider.renameSession(h.binding, "Ready");
    await h.provider.fetchThreadHistory(h.binding);
    expect(
      h.events
        .slice()
        .reverse()
        .find((event) => event.type === "runtime_observation" && event.activity),
    ).toMatchObject({ activity: "idle" });
    duringRead = () =>
      h.stdout.write(
        `${JSON.stringify({
          method: "thread/status/changed",
          params: {
            threadId: "naming-thread",
            status: { type: "active", activeFlags: ["waitingOnApproval"] },
          },
        })}\n`,
      );
    await h.provider.fetchThreadHistory(h.binding);
    expect(
      h.events
        .slice()
        .reverse()
        .find((event) => event.type === "runtime_observation" && event.activity),
    ).toMatchObject({ activity: "running" });
    expect(
      h.events
        .slice()
        .reverse()
        .find(
          (event) => event.type === "runtime_observation" && event.attention?.kind === "approval",
        ),
    ).toMatchObject({ attention: { state: "waiting" } });
  } finally {
    void h.provider.stopSession(h.binding);
  }
});

test("an app-server that leaves shell tools enabled is rejected before receiving a Maestro turn", async () => {
  const { provider, binding, requests, events } = namingHarness(
    () => undefined,
    "legacy",
    true,
    true,
  );
  try {
    await expect(provider.renameSession(binding, "Root")).rejects.toThrow(
      "did not disable the Maestro feature shell_tool",
    );
    expect(requests.some((request) => request.method === "turn/start")).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: "error", fatal: true }));
  } finally {
    void provider.stopSession(binding);
  }
});

test("native approval delivery rejects missing requests and disconnected Codex sessions", async () => {
  const { provider, binding } = namingHarness(() => undefined);
  await provider.renameSession(binding, "Ready");
  expect(provider.hasPendingRequest?.(binding, "expired")).toBe(false);
  expect(await provider.respondToApproval(binding, "expired", "allow")).toEqual({
    status: "not_found",
  });
  void provider.stopSession(binding);
  expect(await provider.respondToApproval(binding, "expired", "deny")).toEqual({
    status: "not_found",
  });
});

test("Codex server request resolution invalidates the native pending request", async () => {
  const { provider, binding, stdout } = namingHarness(() => undefined);
  await provider.renameSession(binding, "Ready");
  stdout.write(
    `${JSON.stringify({ id: 800, method: "item/commandExecution/requestApproval", params: { command: "echo test" } })}\n`,
  );
  expect(provider.hasPendingRequest(binding, "800")).toBe(true);
  stdout.write(
    `${JSON.stringify({ method: "serverRequest/resolved", params: { threadId: "naming-thread", requestId: 800 } })}\n`,
  );
  expect(provider.hasPendingRequest(binding, "800")).toBe(false);
  void provider.stopSession(binding);
});

test("native Codex input preserves question identities and sends the human answers once", async () => {
  const { provider, binding, stdout, events, responses, requests } = namingHarness(() => undefined);
  await provider.renameSession(binding, "Ready");
  expect(requests.find((request) => request.method === "thread/start")?.params).toMatchObject({
    config: { features: { default_mode_request_user_input: true } },
  });
  stdout.write(
    `${JSON.stringify({
      id: 801,
      method: "item/tool/requestUserInput",
      params: {
        threadId: "naming-thread",
        turnId: "turn",
        itemId: "input",
        questions: [
          {
            id: "channel",
            header: "Channel",
            question: "Which channel?",
            isSecret: false,
            options: [{ label: "Stable", description: "Release" }],
          },
          {
            id: "region",
            header: "Region",
            question: "Which region?",
            isSecret: false,
            options: null,
          },
        ],
      },
    })}\n`,
  );
  const inputRequest = events.find((event) => event.type === "user_input_request");
  if (inputRequest?.type !== "user_input_request") throw new Error("Input request missing");
  expect(provider.hasPendingRequest(binding, inputRequest.requestId)).toBe(true);
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "user_input_request",
      requestId: inputRequest.requestId,
      questions: [
        expect.objectContaining({ id: "channel", question: "Which channel?" }),
        expect.objectContaining({ id: "region", question: "Which region?" }),
      ],
    }),
  );
  await expect(
    provider.respondToUserInput(binding, inputRequest.requestId, "Stable"),
  ).rejects.toThrow("each question");
  await provider.respondToUserInput(
    binding,
    inputRequest.requestId,
    JSON.stringify({ channel: "Stable", region: "EU" }),
  );
  expect(responses).toContainEqual({
    jsonrpc: "2.0",
    id: 801,
    result: { answers: { channel: { answers: ["Stable"] }, region: { answers: ["EU"] } } },
  });
  expect(provider.hasPendingRequest(binding, inputRequest.requestId)).toBe(false);
  await expect(
    provider.respondToUserInput(binding, inputRequest.requestId, "again"),
  ).rejects.toThrow("no longer pending");
  void provider.stopSession(binding);
});

test("a daemon-owned Maestro profile disables native execution and pins read-only thread policy", async () => {
  const { provider, binding, requests, launchArgs, metadata } = namingHarness(
    () => undefined,
    "legacy",
    true,
  );
  try {
    await provider.renameSession(binding, "Root");
    expect(launchArgs).toContain("features.shell_tool=false");
    expect(launchArgs).toContain("features.apps=false");
    expect(launchArgs).toContain("features.browser_use=false");
    expect(launchArgs).toContain("features.computer_use=false");
    expect(launchArgs).toContain("features.image_generation=false");
    expect(launchArgs).toContain("features.multi_agent=false");
    expect(launchArgs).toContain("features.js_repl=false");
    expect(launchArgs).toContain("--strict-config");
    expect(requests.find((request) => request.method === "thread/start")?.params).toMatchObject({
      model: "gpt-5.6-luna",
      sandbox: "read-only",
      approvalPolicy: "never",
    });
    expect(metadata).toContainEqual(
      expect.objectContaining({
        maestroToolProfile: expect.objectContaining({
          sandbox: "readOnly",
          tools: [
            "ask_clarification",
            "delegate_task",
            "follow_up_work",
            "inspect_work",
            "list_targets",
            "list_work",
            "preflight_task",
            "set_objective_state",
            "speak",
            "stop_work",
          ],
        }),
      }),
    );
  } finally {
    void provider.stopSession(binding);
  }
});

test("native stderr is drained without copying native payloads into public lifecycle errors", async () => {
  const { provider, binding, events, child } = namingHarness(() => undefined);
  try {
    await provider.renameSession(binding, "Ready");
    child.stderr.write("access_token=do-not-persist\nFailed to open native transcript\n");
    child.emit("exit", 1, null);
    const error = events.find((event) => event.type === "error");
    expect(error?.message).toContain("exited with code 1");
    expect(error?.message).not.toContain("Failed to open native transcript");
    expect(error?.message).not.toContain("do-not-persist");
  } finally {
    void provider.stopSession(binding);
  }
});

test("approval responses are fenced by occurrence and connection with explicit outcomes", async () => {
  const { provider, binding, events, stdout, responses } = namingHarness(() => undefined);
  try {
    await provider.renameSession(binding, "Ready");
    stdout.write(
      `${JSON.stringify({ id: 501, method: "item/commandExecution/requestApproval", params: { threadId: "naming-thread", turnId: "turn-1", itemId: "item-1", command: "echo approval" } })}\n`,
    );
    for (let i = 0; i < 30; i++) await Promise.resolve();
    const request = events.find((event) => event.type === "approval_request");
    if (request?.type !== "approval_request") throw new Error("Approval event missing");
    expect(request.approvalId).toBeString();
    expect(request.bindingId).toBeString();
    const occurrence = { approvalId: request.approvalId!, bindingId: request.bindingId! };
    expect(
      await provider.respondToApproval(binding, request.requestId, "allow", undefined, {
        ...occurrence,
        bindingId: "old-connection",
      }),
    ).toEqual({ status: "stale" });
    expect(
      await provider.respondToApproval(binding, request.requestId, "allow", undefined, {
        ...occurrence,
        approvalId: "different-occurrence",
      }),
    ).toEqual({ status: "stale" });
    expect(responses).toHaveLength(0);
    expect(
      await provider.respondToApproval(binding, request.requestId, "allow", undefined, occurrence),
    ).toEqual({ status: "accepted" });
    expect(responses).toHaveLength(1);
    expect(
      await provider.respondToApproval(binding, request.requestId, "deny", undefined, occurrence),
    ).toEqual({ status: "not_found" });
    void provider.stopSession(binding);
    expect(
      await provider.respondToApproval(binding, request.requestId, "allow", undefined, occurrence),
    ).toEqual({ status: "not_found" });
  } finally {
    void provider.stopSession(binding);
  }
});

test("native sub-agent spawns retain their original parent turn and scope form resolutions", async () => {
  const { provider, binding, events, stdout } = namingHarness(() => undefined);
  const notify = (method: string, params: unknown) =>
    stdout.write(`${JSON.stringify({ method, params })}\n`);
  try {
    await provider.renameSession(binding, "Ready");
    notify("item/completed", {
      threadId: "naming-thread",
      turnId: "spawn-turn",
      item: {
        type: "subAgentActivity",
        kind: "started",
        agentThreadId: "child-native",
        agentPath: "/root/child",
      },
    });
    notify("item/completed", {
      threadId: "naming-thread",
      turnId: "later-turn",
      item: {
        type: "collabAgentToolCall",
        tool: "wait",
        senderThreadId: "naming-thread",
        receiverThreadIds: ["child-native", "naming-thread"],
      },
    });
    notify("item/completed", {
      threadId: "naming-thread",
      turnId: "later-turn",
      item: {
        type: "subAgentActivity",
        kind: "started",
        agentThreadId: "naming-thread",
        agentPath: "/root",
      },
    });
    notify("turn/started", { threadId: "child-native", turn: { id: "child-turn" } });
    stdout.write(
      `${JSON.stringify({
        id: 811,
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "child-native",
          turnId: "child-turn",
          mode: "form",
          message: "Child preference",
          requestedSchema: {
            type: "object",
            required: ["enabled"],
            properties: { enabled: { type: "boolean" } },
          },
        },
      })}\n`,
    );
    for (let i = 0; i < 30; i++) await Promise.resolve();
    const question = events.find((event) => event.type === "user_input_request")!;
    expect(question).toMatchObject({
      threadId: "child-native",
      turnId: "child-turn",
      parentThreadId: "naming-thread",
      parentTurnId: "spawn-turn",
    });
    expect(events.find((event) => event.type === "turn_started")).toMatchObject({
      parentTurnId: "spawn-turn",
    });
    await provider.respondToStructuredUserInput(binding, question.requestId, { enabled: ["Yes"] });
    notify("serverRequest/resolved", { requestId: 811 });
    notify("turn/started", { threadId: "naming-thread", turn: { id: "root-next" } });
    for (let i = 0; i < 30; i++) await Promise.resolve();
    const resolutions = events.filter((event) => event.type === "user_input_resolved");
    expect(resolutions).toHaveLength(1);
    expect(resolutions[0]).toMatchObject({
      requestId: question.requestId,
      threadId: "child-native",
      turnId: "child-turn",
      parentTurnId: "spawn-turn",
    });
    expect(
      events.find((event) => event.type === "turn_started" && event.turnId === "root-next")
        ?.parentThreadId,
    ).toBeUndefined();
  } finally {
    void provider.stopSession(binding);
  }
});

test("new rollout retries finish before a queued user rename", async () => {
  const { provider, binding, events, names } = namingHarness((attempt) =>
    attempt <= 2
      ? "failed to set thread name: rollout at /tmp/new-thread.jsonl is empty"
      : undefined,
  );
  try {
    await provider.renameSession(binding, "User title");
    expect(names).toEqual(["Initial title", "Initial title", "Initial title", "User title"]);
    expect(events.filter((event) => event.type === "error")).toEqual([]);
  } finally {
    void provider.stopSession(binding);
  }
});

test("unrelated rename errors are not retried and remain visible", async () => {
  const { provider, binding, events, names } = namingHarness(() => "permission denied");
  try {
    await expect(provider.renameSession(binding, "User title")).rejects.toThrow(
      "permission denied",
    );
    expect(names).toEqual(["Initial title", "User title"]);
    expect(events).toContainEqual(expect.objectContaining({ type: "error", fatal: false }));
  } finally {
    void provider.stopSession(binding);
  }
});

for (const historyMode of ["legacy", "paginated"] as const) {
  test(`${historyMode} rollback uses the native history contract`, async () => {
    const { provider, binding, events, requests } = namingHarness(() => undefined, historyMode);
    try {
      await provider.renameSession(binding, "Ready");
      const result = await provider.rewind(binding, 3);
      expect(result.retainedTurnIds).toEqual(
        historyMode === "legacy" ? ["retained-turn"] : ["turn-3", "turn-2", "turn-1"],
      );
      expect(events).toContainEqual(
        expect.objectContaining({ type: "notice", text: "Rolled back 3 turn(s)." }),
      );
      if (historyMode === "legacy") {
        expect(requests).toContainEqual({
          method: "thread/rollback",
          params: { threadId: "naming-thread", numTurns: 3 },
        });
        expect(requests.some((request) => request.method === "thread/revert")).toBe(false);
      } else {
        expect(
          requests.filter((request) => request.method === "thread/turns/list").slice(0, 2),
        ).toEqual([
          {
            method: "thread/turns/list",
            params: { threadId: "naming-thread", sortDirection: "desc", limit: 3, cursor: null },
          },
          {
            method: "thread/turns/list",
            params: {
              threadId: "naming-thread",
              sortDirection: "desc",
              limit: 1,
              cursor: "older-turns",
            },
          },
        ]);
        expect(requests).toContainEqual({
          method: "thread/revert",
          params: { threadId: "naming-thread", beforeTurnId: "turn-1" },
        });
        expect(requests.some((request) => request.method === "thread/rollback")).toBe(false);
      }
    } finally {
      void provider.stopSession(binding);
    }
  });
}

test("child completion cannot overwrite root interrupt target and root completion clears it", async () => {
  const { provider, binding, stdout, requests, events } = namingHarness(() => undefined);
  try {
    await provider.renameSession(binding, "Ready");
    const notify = (method: string, threadId: string, id: string) =>
      stdout.write(
        `${JSON.stringify({ method, params: { threadId, turn: { id, status: "completed" } } })}\n`,
      );
    notify("turn/started", "naming-thread", "root-turn");
    notify("turn/started", "child-thread", "child-turn");
    notify("turn/completed", "child-thread", "child-turn");
    provider.interruptTurn(binding);
    expect(requests.filter((r) => r.method === "turn/interrupt").at(-1)?.params.turnId).toBe(
      "root-turn",
    );
    expect(
      events.find((e) => e.type === "turn_finished" && e.turnId === "child-turn")?.parentThreadId,
    ).toBe("naming-thread");
    notify("turn/completed", "naming-thread", "root-turn");
    provider.interruptTurn(binding);
    expect(requests.filter((r) => r.method === "turn/interrupt")).toHaveLength(1);
  } finally {
    void provider.stopSession(binding);
  }
});

test("native questions answer by question id and cannot be answered twice", async () => {
  const { provider, binding, stdout, responses, events } = namingHarness(() => undefined);
  try {
    await provider.renameSession(binding, "Ready");
    stdout.write(
      `${JSON.stringify({ id: 600, method: "item/tool/requestUserInput", params: { threadId: "naming-thread", turnId: "t", itemId: "q", questions: [{ id: "choice", header: "Choose", question: "Which?", options: [{ label: "A", description: "First" }] }] } })}\n`,
    );
    expect(
      events.some((e) => e.type === "user_input_request" && e.questions?.[0]?.id === "choice"),
    ).toBe(true);
    const question = events.find((e) => e.type === "user_input_request");
    if (question?.type !== "user_input_request") throw new Error("Missing question");
    const publicId = question.requestId;
    expect(publicId).not.toBe("600");
    await expect(
      provider.respondToStructuredUserInput(binding, "600", { choice: ["A"] }),
    ).rejects.toThrow("no longer pending");
    await provider.respondToStructuredUserInput(binding, publicId, { choice: ["A"] });
    expect(responses).toContainEqual({
      jsonrpc: "2.0",
      id: 600,
      result: { answers: { choice: { answers: ["A"] } } },
    });
    expect(events.some((e) => e.type === "user_input_resolved" && e.requestId === publicId)).toBe(
      true,
    );
    await expect(
      provider.respondToStructuredUserInput(binding, publicId, { choice: ["A"] }),
    ).rejects.toThrow("no longer pending");
  } finally {
    void provider.stopSession(binding);
  }
});

test("permission escalation grants requested permissions only after approval and expires resolved requests", async () => {
  const { provider, binding, stdout, responses } = namingHarness(() => undefined);
  try {
    await provider.renameSession(binding, "Ready");
    const permissions = { network: { enabled: true } };
    stdout.write(
      `${JSON.stringify({ id: 601, method: "item/permissions/requestApproval", params: { threadId: "naming-thread", permissions } })}\n`,
    );
    await provider.respondToApproval(binding, "601", "allow");
    expect(responses).toContainEqual({
      jsonrpc: "2.0",
      id: 601,
      result: { permissions, scope: "turn" },
    });
    stdout.write(
      `${JSON.stringify({ id: 602, method: "item/permissions/requestApproval", params: { threadId: "naming-thread", permissions } })}\n`,
    );
    stdout.write(
      `${JSON.stringify({ method: "serverRequest/resolved", params: { requestId: 602 } })}\n`,
    );
    expect(await provider.respondToApproval(binding, "602", "allow")).toEqual({
      status: "not_found",
    });
  } finally {
    void provider.stopSession(binding);
  }
});

test("rich Codex turns retain native inputs and per-turn settings", () => {
  const params = buildCodexTurnParams("thread", {
    text: "inspect",
    model: "model",
    reasoningEffort: "high",
    serviceTier: "fast",
    mode: "plan",
    skills: [{ name: "review", path: "/skills/review/SKILL.md" }],
    attachments: [
      { type: "local_image", path: "/tmp/image.png" },
      { type: "resource", path: "/tmp/source.ts", name: "source" },
    ],
  });
  expect(params).toMatchObject({
    threadId: "thread",
    model: "model",
    effort: "high",
    serviceTier: "fast",
    collaborationMode: { mode: "plan", settings: { model: "model", reasoning_effort: "high" } },
  });
  expect(params.input).toEqual([
    { type: "text", text: "inspect", text_elements: [] },
    { type: "localImage", path: "/tmp/image.png" },
    {
      type: "text",
      text: 'Attached file "source": "/tmp/source.ts". Read this local attachment from disk using your file tools.',
      text_elements: [],
    },
    { type: "skill", name: "review", path: "/skills/review/SKILL.md" },
  ]);
});

test("feedback forwards explicit upload options and active turns fence rewind", async () => {
  const { provider, binding, requests, stdout } = namingHarness(() => undefined);
  try {
    await provider.renameSession(binding, "Ready");
    await provider.feedback(binding, {
      classification: "bug",
      reason: "reproduction",
      includeLogs: false,
    });
    expect(requests).toContainEqual({
      method: "feedback/upload",
      params: {
        threadId: "naming-thread",
        classification: "bug",
        reason: "reproduction",
        includeLogs: false,
      },
    });
    stdout.write(
      `${JSON.stringify({ method: "turn/started", params: { threadId: "naming-thread", turn: { id: "active" } } })}\n`,
    );
    await expect(provider.rewind(binding, 1)).rejects.toThrow("active Codex turn");
  } finally {
    void provider.stopSession(binding);
  }
});

test("MCP forms preserve primitive answers and scoped approvals require advertised choices", async () => {
  const { provider, binding, stdout, responses, events } = namingHarness(() => undefined);
  try {
    await provider.renameSession(binding, "Ready");
    stdout.write(
      `${JSON.stringify({ id: 810, method: "mcpServer/elicitation/request", params: { threadId: "naming-thread", mode: "form", message: "Configure", requestedSchema: { type: "object", required: ["count", "enabled"], properties: { count: { type: "integer", minimum: 1 }, enabled: { type: "boolean" }, color: { type: "string", enum: ["red", "blue"] } } } } })}\n`,
    );
    const question = events.find((e) => e.type === "user_input_request");
    if (question?.type !== "user_input_request") throw new Error("Missing question");
    await expect(
      provider.respondToStructuredUserInput(binding, question.requestId, {
        count: ["bad"],
        enabled: ["Yes"],
        color: ["red"],
      }),
    ).rejects.toThrow("integer");
    await provider.respondToStructuredUserInput(binding, question.requestId, {
      count: ["2"],
      enabled: ["Yes"],
      color: ["red"],
    });
    expect(responses).toContainEqual(
      expect.objectContaining({
        id: 810,
        result: {
          action: "accept",
          content: { count: 2, enabled: true, color: "red" },
          _meta: null,
        },
      }),
    );
    stdout.write(
      `${JSON.stringify({ id: 811, method: "item/commandExecution/requestApproval", params: { threadId: "naming-thread", turnId: "turn", itemId: "command", command: "echo hi" } })}\n`,
    );
    expect(
      events.find((event) => event.type === "approval_request" && event.requestId === "811"),
    ).toMatchObject({
      choices: expect.arrayContaining([
        { id: "session", label: "Allow for session", decision: "allow", scope: "session" },
      ]),
    });
    await expect(
      provider.respondToApproval(binding, "811", "allow", undefined, undefined, "unknown"),
    ).rejects.toThrow("not available");
    expect(
      await provider.respondToApproval(binding, "811", "allow", undefined, undefined, "session"),
    ).toEqual({ status: "accepted" });
    expect(responses).toContainEqual(
      expect.objectContaining({ id: 811, result: { decision: "acceptForSession" } }),
    );
  } finally {
    void provider.stopSession(binding);
  }
});

test("asynchronous Codex questions steer active turns, start idle turns and dismiss without RPC answers", async () => {
  const { provider, binding, stdout, requests, events, responses } = namingHarness(() => undefined);
  const notify = (method: string, params: unknown) =>
    stdout.write(JSON.stringify({ method, params }) + "\n");
  const question = (id: string) =>
    notify("item/completed", {
      threadId: "naming-thread",
      turnId: "t",
      item: {
        type: "agentMessage",
        id,
        text: "",
        delivery: "async",
        questions: [{ title: "Which color?", options: ["Blue"] }],
      },
    });
  try {
    await provider.renameSession(binding, "Ready");
    notify("turn/started", { threadId: "naming-thread", turn: { id: "t" } });
    question("async-1");
    const first = events.find((e) => e.type === "user_input_request");
    if (first?.type !== "user_input_request") throw new Error("Missing question");
    expect(first.responseMode).toBe("message");
    await provider.respondToStructuredUserInput(binding, first.requestId, { "0": ["Blue"] });
    expect(requests.at(-1)).toMatchObject({
      method: "turn/steer",
      params: {
        expectedTurnId: "t",
        input: [{ type: "text", text: "Which color?\nBlue", text_elements: [] }],
      },
    });
    expect(responses).toHaveLength(0);
    await expect(
      provider.respondToStructuredUserInput(binding, first.requestId, { "0": ["Blue"] }),
    ).rejects.toThrow("already resolved");
    notify("turn/completed", { threadId: "naming-thread", turn: { id: "t", status: "completed" } });
    question("async-2");
    await provider.respondToStructuredUserInput(binding, "codex-async:naming-thread:async-2", {
      "0": ["Blue"],
    });
    expect(requests.at(-1)?.method).toBe("turn/start");
    question("async-3");
    const count = requests.length;
    await provider.dismissUserInput(binding, "codex-async:naming-thread:async-3");
    expect(requests).toHaveLength(count);
    expect(events.at(-1)).toMatchObject({
      type: "user_input_resolved",
      requestId: "codex-async:naming-thread:async-3",
    });
  } finally {
    void provider.stopSession(binding);
  }
});

test("native failed compaction rejects and delayed interrupts cannot target another turn", async () => {
  const { provider, binding, stdout, requests } = namingHarness(() => undefined);
  try {
    await provider.renameSession(binding, "Ready");
    const compact = provider.compact(binding);
    const failure = compact.then(
      () => "unexpected success",
      (error) => String(error),
    );
    for (let i = 0; i < 10; i++) await Promise.resolve();
    stdout.write(
      JSON.stringify({
        method: "turn/started",
        params: { threadId: "naming-thread", turn: { id: "compact-1" } },
      }) + "\n",
    );
    stdout.write(
      JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "naming-thread",
          turn: { id: "compact-1", status: "failed", error: { message: "native compact failure" } },
        },
      }) + "\n",
    );
    expect(await failure).toContain("native compact failure");
    stdout.write(
      JSON.stringify({
        method: "turn/started",
        params: { threadId: "naming-thread", turn: { id: "next-turn" } },
      }) + "\n",
    );
    provider.interruptTurn(binding, "compact-1");
    expect(requests.filter((request) => request.method === "turn/interrupt")).toHaveLength(0);
    provider.interruptTurn(binding, "next-turn");
    expect(requests.find((request) => request.method === "turn/interrupt")?.params.turnId).toBe(
      "next-turn",
    );
  } finally {
    void provider.stopSession(binding);
  }
});

test("asynchronous child answers validate native ancestry, steer the child and recover archived questions", async () => {
  const { provider, binding, requests, stdout, nativeThreads } = namingHarness(() => undefined);
  try {
    await provider.renameSession(binding, "Ready");
    stdout.write(
      JSON.stringify({
        method: "turn/started",
        params: { threadId: "naming-thread", turn: { id: "root-live" } },
      }) + "\n",
    );
    nativeThreads.set("child-native", {
      parentThreadId: "naming-thread",
      turns: [{ id: "child-live", status: "inProgress" }],
    });
    stdout.write(
      JSON.stringify({
        method: "item/completed",
        params: {
          threadId: "child-native",
          turnId: "child-live",
          item: {
            type: "agentMessage",
            id: "child-question",
            text: "Pick",
            delivery: "async",
            questions: [{ title: "Pick", options: ["A"] }],
          },
        },
      }) + "\n",
    );
    await provider.respondToStructuredUserInput(
      binding,
      "codex-async:child-native:child-question",
      { "0": ["A"] },
    );
    expect(requests.find((request) => request.method === "turn/steer")?.params).toMatchObject({
      threadId: "child-native",
      expectedTurnId: "child-live",
    });
    nativeThreads.set("child-native", {
      parentThreadId: "naming-thread",
      turns: [
        {
          id: "old-child",
          status: "completed",
          items: [
            {
              type: "agentMessage",
              id: "archived-question",
              text: "Archived",
              delivery: "async",
              questions: [{ title: "Archived", options: ["B"] }],
            },
          ],
        },
      ],
    });
    await provider.respondToStructuredUserInput(
      binding,
      "codex-async:child-native:archived-question",
      { "0": ["B"] },
    );
    expect(requests.find((request) => request.method === "turn/start")?.params.threadId).toBe(
      "child-native",
    );
    provider.interruptTurn(binding, "root-live");
    expect(requests.find((request) => request.method === "turn/interrupt")?.params.turnId).toBe(
      "root-live",
    );
    nativeThreads.set("unrelated", { parentThreadId: null, turns: [] });
    await expect(
      provider.respondToStructuredUserInput(binding, "codex-async:unrelated:question", {
        "0": ["no"],
      }),
    ).rejects.toThrow("thread tree");
  } finally {
    void provider.stopSession(binding);
  }
});

test("native recovery requires exact status and snapshots, and restores exact-turn interruption", async () => {
  const harness = namingHarness(() => undefined);
  const { provider, binding, nativeThreads, requests } = harness;
  nativeThreads.set("naming-thread", {
    turns: [{ id: "recover-turn", status: "inProgress", items: [] }],
  });
  expect((await provider.reconcileNativeTurn(binding, "recover-turn")).state).toBe("active");
  await provider.interruptTurn(binding, "recover-turn");
  expect(
    requests.some(
      (request) => request.method === "turn/interrupt" && request.params.turnId === "recover-turn",
    ),
  ).toBe(true);
  nativeThreads.set("naming-thread", {
    turns: [
      {
        id: "recover-turn",
        status: "completed",
        items: [{ type: "agentMessage", id: "answer", text: "authoritative answer" }],
      },
    ],
  });
  const completed = await provider.reconcileNativeTurn(binding, "recover-turn");
  expect(completed.state).toBe("completed");
  expect("assistantTextSnapshot" in completed && completed.assistantTextSnapshot).toBe(
    "authoritative answer",
  );
  expect((await provider.reconcileNativeTurn(binding, "missing-turn")).state).toBe("unknown");
  void provider.stopSession(binding);
});

for (const result of [
  {},
  { turn: { id: "bad\nturn" } },
  { turn: { id: 123 } },
  { threadId: "child-native", turn: { id: "valid-child-turn" } },
]) {
  test(`invalid or foreign native admission cannot publish root submission proof: ${JSON.stringify(result)}`, async () => {
    const { provider, binding, events } = namingHarness(
      () => undefined,
      "legacy",
      false,
      false,
      result,
    );
    try {
      await expect(
        provider.sendStructuredTurn!(binding, { text: "prompt", submissionId: "submission-proof" }),
      ).rejects.toThrow("valid root turn identity");
      expect(events.filter((event) => event.submissionId === "submission-proof")).toHaveLength(0);
    } finally {
      void provider.stopSession(binding);
    }
  });
}

test("paginated recovery hydrates exact full items instead of treating a display summary as authoritative", async () => {
  const initial = {
    type: "userMessage",
    id: "initial",
    content: [{ type: "text", text: "prompt", text_elements: [] }],
  };
  const answer = {
    type: "userMessage",
    id: "steered",
    content: [{ type: "text", text: "answer", text_elements: [] }],
  };
  const { provider, binding, requests } = namingHarness(
    () => undefined,
    "paginated",
    false,
    false,
    undefined,
    (method, params) => {
      if (method === "thread/turns/list")
        return {
          data: [{ id: "recover", status: "completed", itemsView: "summary", items: [initial] }],
        };
      if (method === "thread/items/list")
        return params.cursor
          ? {
              data: [
                { turnId: "recover", item: answer },
                {
                  turnId: "recover",
                  item: { type: "agentMessage", id: "final", text: "full answer" },
                },
              ],
              nextCursor: null,
            }
          : { data: [{ turnId: "recover", item: initial }], nextCursor: "next" };
    },
  );
  try {
    const result = await provider.reconcileNativeTurn(binding, "recover");
    expect(result.state).toBe("completed");
    if (result.state !== "completed") throw new Error("Expected completed");
    expect(result.assistantTextSnapshot).toBe("full answer");
    expect(
      result.events?.filter((event) => event.type === "message_chunk" && event.role === "user"),
    ).toMatchObject([{ itemId: "user:recover", nativeItemId: "initial" }, { itemId: "steered" }]);
    expect(
      requests
        .filter((request) => request.method === "thread/items/list")
        .map((request) => request.params),
    ).toEqual([
      {
        threadId: "naming-thread",
        turnId: "recover",
        sortDirection: "asc",
        limit: 100,
        cursor: null,
      },
      {
        threadId: "naming-thread",
        turnId: "recover",
        sortDirection: "asc",
        limit: 100,
        cursor: "next",
      },
    ]);
  } finally {
    void provider.stopSession(binding);
  }
});

for (const malformed of ["foreign-turn", "repeated-cursor"] as const)
  test(`paginated recovery stays uncertain on ${malformed}`, async () => {
    const { provider, binding } = namingHarness(
      () => undefined,
      "paginated",
      false,
      false,
      undefined,
      (method) => {
        if (method === "thread/turns/list")
          return {
            data: [{ id: "recover", status: "completed", itemsView: "notLoaded", items: [] }],
          };
        if (method === "thread/items/list")
          return {
            data: [
              {
                turnId: malformed === "foreign-turn" ? "other" : "recover",
                item: { type: "agentMessage", id: "final", text: "unsafe" },
              },
            ],
            nextCursor: malformed === "repeated-cursor" ? "same" : null,
          };
      },
    );
    try {
      expect((await provider.reconcileNativeTurn(binding, "recover")).state).toBe("unknown");
    } finally {
      void provider.stopSession(binding);
    }
  });

for (const scenario of [
  "repeated-turn-cursor",
  "unknown-view",
  "omitted-view",
  "item-page-budget",
  "oversized-item-page",
] as const)
  test(`bounded native recovery remains unknown: ${scenario}`, async () => {
    let itemPages = 0;
    const { provider, binding, requests } = namingHarness(
      () => undefined,
      "paginated",
      false,
      false,
      undefined,
      (method) => {
        if (method === "thread/turns/list") {
          if (scenario === "repeated-turn-cursor") return { data: [], nextCursor: "same" };
          return {
            data: [
              {
                id: "recover",
                status: "completed",
                items: [],
                ...(scenario === "omitted-view"
                  ? {}
                  : { itemsView: scenario === "unknown-view" ? "new-view" : "summary" }),
              },
            ],
          };
        }
        if (method === "thread/items/list") {
          itemPages++;
          return scenario === "oversized-item-page"
            ? {
                data: Array.from({ length: 101 }, (_, i) => ({
                  turnId: "recover",
                  item: { type: "agentMessage", id: `item-${i}`, text: "" },
                })),
              }
            : { data: [], nextCursor: `page-${itemPages}` };
        }
      },
    );
    try {
      expect((await provider.reconcileNativeTurn(binding, "recover")).state).toBe("unknown");
      if (scenario === "item-page-budget") expect(itemPages).toBe(1000);
      if (scenario === "repeated-turn-cursor")
        expect(requests.filter((request) => request.method === "thread/turns/list")).toHaveLength(
          2,
        );
    } finally {
      void provider.stopSession(binding);
    }
  });

test("recovery resume reuses the owned Codex connection and never replays initial input", async () => {
  const { provider, binding, requests, input } = namingHarness(() => undefined);
  try {
    await provider.renameSession(binding, "Ready");
    const resumed = provider.resumeSession({
      session: { ...input.session, adapterSessionId: "naming-thread", status: "running" },
      context: input.context,
    });
    expect(resumed.adapterSessionId).toBe("naming-thread");
    expect(requests.filter((request) => request.method === "thread/start")).toHaveLength(1);
    expect(requests.filter((request) => request.method === "thread/resume")).toHaveLength(0);
    expect(requests.filter((request) => request.method === "turn/start")).toHaveLength(0);
    expect(() =>
      provider.startSession({
        ...input,
        request: { ...input.request, prompt: "must not be discarded" },
      }),
    ).toThrow("already has an owned native connection");
    expect(() =>
      provider.resumeSession({
        session: { ...input.session, adapterSessionId: "other" },
        context: input.context,
      }),
    ).toThrow("differs from the owned connection");
  } finally {
    void provider.stopSession(binding);
  }
});
