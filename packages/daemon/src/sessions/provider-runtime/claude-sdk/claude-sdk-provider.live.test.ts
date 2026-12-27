import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { query as nativeClaudeQuery, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  RuntimeEvent,
  SessionRecord,
  StartSessionInput,
} from "@agent-canvas/shared";
import { createGraphManager } from "../../../canvas/graph-manager";
import { upsertHarnessOutputFromRuntimeEvent } from "../../../canvas/harness-outputs";
import { initializeDaemonDatabase } from "../../../db/schema";
import { createClaudeSdkProvider, type SdkQueryFn } from "./claude-sdk-provider";

const runLive = process.env.AGENT_CANVAS_LIVE_PROVIDER_ACCEPTANCE === "1" ? test : test.skip;
const now = () => new Date().toISOString();

function fixtures(): { instance: ProviderInstanceRecord; input: StartSessionInput } {
  const instance: ProviderInstanceRecord = {
    id: "claude-sdk-live",
    kind: "claude-code",
    hostId: "local",
    label: "Claude Agent SDK (live)",
    transport: "claude-sdk",
    config: {},
    enabled: true,
    createdAt: now(),
    updatedAt: now(),
  };
  const session: SessionRecord = {
    id: `live-${Date.now()}`,
    hostId: "local",
    contextId: "ctx-live",
    runtimeAdapter: "claude-code",
    status: "created",
    title: "Claude Agent SDK live smoke",
    prompt: "Reply with exactly one word: pong",
    createdAt: now(),
    updatedAt: now(),
  };
  const context: FilesystemContextRecord = {
    id: "ctx-live",
    hostId: "local",
    path: process.cwd(),
    type: "repo_worktree",
    label: "worktree",
    createdAt: now(),
    lastUsedAt: now(),
  };
  return {
    instance,
    input: {
      session,
      context,
      request: { runtimeAdapter: "claude-code", prompt: session.prompt },
    },
  };
}

function liveCanvas(sessionId: string) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const timestamp = now();
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "live-canvas",
    "Live provider acceptance",
    timestamp,
    timestamp,
  );
  const graph = createGraphManager(db);
  graph.createObject({
    id: "live-session-object",
    kind: "session",
    referencedRecordKind: "session",
    referencedRecordId: sessionId,
    createdBy: "live-acceptance",
    timestamp,
  });
  graph.createPresentation({
    id: "live-session-presentation",
    canvasId: "live-canvas",
    objectId: "live-session-object",
    kind: "card",
    x: 100,
    y: 100,
    width: 260,
    height: 132,
    createdBy: "live-acceptance",
    timestamp,
  });
  return db;
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return predicate();
}

// Observe the actual SDK boundary without replacing any native frames or controls.
function observeNativeQuery(observe: (message: SDKMessage) => void): SdkQueryFn {
  return ({ prompt, options }) => {
    const query = nativeClaudeQuery({ prompt, options });
    return new Proxy(query, {
      get(target, key) {
        if (key === Symbol.asyncIterator)
          return async function* () {
            for await (const message of target) {
              observe(message);
              yield message;
            }
          };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
}

describe("ClaudeSdkProvider (live)", () => {
  test("real SDK identifies a missing context instead of blaming the native binary", async () => {
    const { instance, input } = fixtures();
    input.context.path = join(tmpdir(), `agent-canvas-missing-context-${crypto.randomUUID()}`);
    const events: RuntimeEvent[] = [];
    const provider = createClaudeSdkProvider({
      instance,
      lookupSession: () => input.session,
      now,
    });
    provider.onEvent((event) => events.push(event));

    provider.startSession(input);

    expect(await waitFor(() => events.some((event) => event.type === "error"), 5_000)).toBe(true);
    expect(events.find((event) => event.type === "error")).toMatchObject({
      type: "error",
      message: `Cannot start Claude Code: context path ${input.context.path} does not exist. Choose an existing context and retry.`,
      fatal: true,
    });
  });

  runLive(
    "real SDK synthesizes a bounded session identity",
    async () => {
      const { instance, input } = fixtures();
      const provider = createClaudeSdkProvider({
        instance,
        lookupSession: () => undefined,
        now,
      });
      const identity = await provider.synthesizeSessionIdentity({
        prompt: "Fix session naming and keep worktree socket paths short",
        runtimeAdapter: "claude-code",
        context: input.context,
      });
      expect(identity?.title.length).toBeGreaterThan(2);
      expect(identity?.worktreeSlug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
      expect(identity?.worktreeSlug.length).toBeLessThanOrEqual(13);
      console.info(`[claude-sdk live naming] ${JSON.stringify(identity)}`);
    },
    60_000,
  );

  runLive(
    "real SDK accepts the native auto permission mode",
    async () => {
      const { instance, input } = fixtures();
      input.session.launchOptions = { runtimeMode: "auto" };
      input.request.launchOptions = input.session.launchOptions;
      const events: RuntimeEvent[] = [];
      const provider = createClaudeSdkProvider({
        instance,
        lookupSession: () => input.session,

        updateAdapterSessionId: () => undefined,
        now,
      });
      provider.onEvent((event) => events.push(event));
      const binding = provider.startSession(input);
      try {
        expect(
          await waitFor(() => events.some((event) => event.type === "turn_finished"), 80_000),
        ).toBe(true);
        expect(events.some((event) => event.type === "error" && event.fatal)).toBe(false);
      } finally {
        await provider.stopSession(binding);
      }
    },
    90_000,
  );

  runLive(
    "real SDK query completes one turn and maps canonical events",
    async () => {
      const { instance, input } = fixtures();
      const events: RuntimeEvent[] = [];
      let nativeSessionId: string | undefined;
      const provider = createClaudeSdkProvider({
        instance,
        lookupSession: () => input.session,

        updateAdapterSessionId: (_sessionId, adapterSessionId) => {
          nativeSessionId = adapterSessionId;
        },
        now,
      });
      provider.onEvent((event) => events.push(event));

      const binding = provider.startSession(input);
      try {
        const finished = await waitFor(
          () => events.some((event) => event.type === "turn_finished"),
          80_000,
        );
        expect(finished).toBe(true);
        expect(nativeSessionId).toBeTruthy();
        expect(
          events.some((event) => event.type === "session_status" && event.status === "running"),
        ).toBe(true);
        expect(
          events.some(
            (event) =>
              event.type === "message_chunk" &&
              event.role === "assistant" &&
              event.text.trim().length > 0,
          ),
        ).toBe(true);
        expect(events.some((event) => event.type === "usage")).toBe(true);
        expect(events.some((event) => event.type === "error" && event.fatal)).toBe(false);
        console.log(
          `[claude-sdk live smoke] session=${nativeSessionId} events=${events
            .map((event) => event.type)
            .join(",")}`,
        );
      } finally {
        await provider.stopSession(binding);
      }
    },
    90_000,
  );

  runLive(
    "real TaskCreate lifecycle preserves Claude native task semantics",
    async () => {
      const { instance, input } = fixtures();
      input.session.prompt =
        "Use your native task tracking tools to create exactly two tasks with these exact subjects: 'Inspect Claude harness semantics' and 'Report Claude harness semantics'. Then reply with exactly: planned";
      input.request.prompt = input.session.prompt;
      const events: RuntimeEvent[] = [];
      const db = liveCanvas(input.session.id);
      const provider = createClaudeSdkProvider({
        instance,
        lookupSession: () => input.session,

        updateAdapterSessionId: () => undefined,
        now,
      });
      provider.onEvent((event) => {
        events.push(event);
        upsertHarnessOutputFromRuntimeEvent(db, event);
      });

      const binding = provider.startSession(input);
      try {
        const finished = await waitFor(
          () => events.some((event) => event.type === "turn_finished"),
          80_000,
        );
        expect(finished).toBe(true);
        const taskEvents = events.filter(
          (event): event is Extract<RuntimeEvent, { type: "claude_task" }> =>
            event.type === "claude_task" && event.operation === "create",
        );
        expect(taskEvents.map((event) => event.task.subject)).toEqual([
          "Inspect Claude harness semantics",
          "Report Claude harness semantics",
        ]);
        const nativeCreates = events.filter(
          (event): event is Extract<RuntimeEvent, { type: "tool_call" }> =>
            event.type === "tool_call" &&
            event.name === "TaskCreate" &&
            event.status === "completed",
        );
        expect(nativeCreates).toHaveLength(2);
        for (const event of taskEvents) {
          const call = nativeCreates.find((call) => call.toolCallId === event.toolUseId);
          expect(call?.output).toMatchObject({
            task: { id: event.task.taskId, subject: event.task.subject },
          });
        }
        const taskObjects = createGraphManager(db)
          .listObjects()
          .filter((object) => object.referencedRecordKind === "claude.task@1");
        expect(taskObjects).toHaveLength(2);
        expect(taskObjects.map((object) => object.referencedRecordId).sort()).toEqual(
          taskEvents.map((event) => event.task.taskId).sort(),
        );
        expect(
          createGraphManager(db)
            .listRelations()
            .filter(
              (relation) =>
                relation.sourceObjectId === "live-session-object" && relation.kind === "produced",
            ),
        ).toHaveLength(2);
        console.log(
          `[claude-sdk live tasks] count=${taskEvents.length} ids=${taskEvents.map((event) => event.task.taskId).join(",")}`,
        );
      } finally {
        await provider.stopSession(binding);
        db.close();
      }
    },
    90_000,
  );

  runLive(
    "real SDK reports subagent lifecycle around parent completion",
    async () => {
      const { instance, input } = fixtures();
      input.session.prompt =
        "Use the Agent tool exactly once to ask a general-purpose subagent to reply with exactly CHILD_OK. Wait for it to finish, then reply with exactly PARENT_OK.";
      input.request.prompt = input.session.prompt;
      input.session.launchOptions = { runtimeMode: "full-access" };
      input.request.launchOptions = input.session.launchOptions;
      const events: RuntimeEvent[] = [];
      const nativeStarts: Array<{ id: string; toolUseId?: string; sessionId: string }> = [];
      const nativeTerminals: string[] = [];
      const provider = createClaudeSdkProvider({
        instance,
        lookupSession: () => input.session,

        updateAdapterSessionId: () => undefined,
        now,
        runQuery: observeNativeQuery((message) => {
          if (message.type !== "system") return;
          if (message.subtype === "task_started" && message.task_type === "local_agent")
            nativeStarts.push({
              id: message.task_id,
              toolUseId: message.tool_use_id,
              sessionId: message.session_id,
            });
          if (
            (message.subtype === "task_updated" && message.patch.status === "completed") ||
            (message.subtype === "task_notification" && message.status === "completed")
          )
            nativeTerminals.push(message.task_id);
        }),
      });
      provider.onEvent((event) => events.push(event));

      const binding = provider.startSession(input);
      try {
        expect(
          await waitFor(
            () =>
              events.some(
                (event) => event.type === "child_work_status" && event.status === "completed",
              ) && events.some((event) => event.type === "turn_finished"),
            80_000,
          ),
        ).toBe(true);
        const childEvents = events.filter(
          (event): event is Extract<RuntimeEvent, { type: "child_work_status" }> =>
            event.type === "child_work_status",
        );
        expect(childEvents.map((event) => event.status)).toEqual(["in_progress", "completed"]);
        expect(nativeStarts).toHaveLength(1);
        const native = nativeStarts[0]!;
        const rootTurn = events.find((event) => event.type === "turn_started")!.turnId;
        for (const event of childEvents)
          expect(event).toMatchObject({
            workId: native.id,
            threadId: `${native.sessionId}:task:${native.id}`,
            parentThreadId: native.sessionId,
            turnId: rootTurn,
            parentTurnId: rootTurn,
          });
        expect(
          events.some(
            (event) => event.type === "tool_call" && event.toolCallId === native.toolUseId,
          ),
        ).toBe(true);
        expect(nativeTerminals).toContain(native.id);
        console.info(
          `[claude-sdk live child] id=${native.id} kind=${childEvents[0]?.workKind} nativeTerminals=${nativeTerminals.filter((id) => id === native.id).length} statuses=${childEvents.map((event) => event.status).join(",")} parentTurn=${rootTurn}`,
        );
      } finally {
        await provider.stopSession(binding);
      }
    },
    90_000,
  );
});

runLive(
  "real Claude SDK catalogs and structured native turn preserve stream identity",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-canvas-claude-rich-"));
    const { instance, input } = fixtures();
    input.context.path = cwd;
    input.request.prompt = "";
    const file = join(cwd, "input.txt");
    await writeFile(file, "claude-native-ok");
    // An explicit diagnostic can test a proposed settings patch in isolation,
    // without changing the user's global hooks or production defaults.
    const diagnosticSettingsPath = process.env.AGENT_CANVAS_CLAUDE_DIAG_SETTINGS;
    const diagnosticSettings = diagnosticSettingsPath
      ? JSON.parse(await readFile(diagnosticSettingsPath, "utf8"))
      : undefined;
    const provider = createClaudeSdkProvider({
      instance,
      lookupSession: () => input.session,
      runQuery: ({ prompt, options }) => {
        const query = nativeClaudeQuery({
          prompt,
          options: {
            ...options,
            ...(diagnosticSettings ? { settingSources: [], settings: diagnosticSettings } : {}),
            ...(process.env.AGENT_CANVAS_CLAUDE_DIAG_NO_HOOKS === "1"
              ? { settings: { disableAllHooks: true } }
              : {}),
            stderr: (line) => {
              const safe = line
                .replace(/https?:\/\/[^\s]+/g, "[URL]")
                .replace(/(?:sk-|sk_)[A-Za-z0-9_-]+/g, "[redacted]");
              console.info("[Claude native diagnostic]", safe.slice(-1500));
            },
          },
        });
        return new Proxy(query, {
          get(target, key) {
            if (key === Symbol.asyncIterator)
              return async function* () {
                for await (const message of target) {
                  console.info(
                    "[Claude native frame]",
                    message.type,
                    "subtype" in message ? message.subtype : "",
                  );
                  yield message;
                }
              };
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    });
    const events: RuntimeEvent[] = [];
    provider.onEvent((event) => events.push(event));
    const binding = provider.startSession(input);
    try {
      const catalog = await provider.discoverCatalog(binding);
      expect(catalog.models.length).toBeGreaterThan(0);
      const model = catalog.models.find((model) => model.id === "sonnet") ?? catalog.models[0]!;
      await provider.sendStructuredTurn(binding, {
        text: "Reply with exactly the text of the attached file. Do not use tools.",
        model: model.id,
        ...(model.reasoningEfforts?.includes("low") ? { reasoningEffort: "low" } : {}),
        attachments: [{ type: "resource", path: file, name: "input.txt", mimeType: "text/plain" }],
      });
      const completed = await waitFor(
        () => events.some((event) => event.type === "turn_finished"),
        50_000,
      );
      if (!completed)
        console.info(
          "[Claude native event diagnostic]",
          events.map((event) =>
            event.type === "message_chunk"
              ? `${event.type}:${event.role}:${event.text.slice(0, 120)}`
              : event.type === "notice"
                ? `notice:${event.text.slice(0, 300)}`
                : event.type,
          ),
        );
      expect(completed).toBe(true);
      if (process.env.AGENT_CANVAS_CLAUDE_DIAG_EXPECT_HOOKS === "1") {
        const stopStarted = events.findIndex(
          (event) =>
            event.type === "hook_activity" &&
            event.eventName === "Stop" &&
            event.status === "running",
        );
        const stopFinished = events.findIndex(
          (event) =>
            event.type === "hook_activity" &&
            event.eventName === "Stop" &&
            event.status !== "running",
        );
        const turnFinished = events.findIndex((event) => event.type === "turn_finished");
        expect(stopStarted).toBeGreaterThanOrEqual(0);
        expect(stopFinished).toBeGreaterThan(stopStarted);
        expect(turnFinished).toBeGreaterThan(stopFinished);
        const hooks = events.filter((event) => event.type === "hook_activity");
        for (const hook of hooks.filter((event) => event.status === "running")) {
          expect(
            hooks.some(
              (event) =>
                event.hookId === hook.hookId &&
                event.threadId === hook.threadId &&
                event.status !== "running",
            ),
          ).toBe(true);
        }
        expect(events.slice(0, stopStarted).some((event) => event.type === "turn_finished")).toBe(
          false,
        );
        console.info(
          "[Claude native hook lifecycle]",
          events
            .filter((event) => event.type === "hook_activity")
            .map((event) =>
              event.type === "hook_activity"
                ? {
                    hookId: event.hookId,
                    eventName: event.eventName,
                    status: event.status,
                    exitCode: event.exitCode,
                  }
                : null,
            ),
        );
      }
      expect(events.filter((event) => event.type === "error")).toEqual([]);
      const snapshots = events.filter(
        (event) =>
          event.type === "message_chunk" &&
          event.role === "assistant" &&
          event.contentMode === "snapshot",
      );
      expect(
        snapshots.some(
          (event) => event.type === "message_chunk" && event.text.includes("claude-native-ok"),
        ),
      ).toBe(true);
      expect(
        snapshots.every(
          (event) => !!event.threadId && !!event.turnId && !!event.itemId && !!event.streamId,
        ),
      ).toBe(true);
      console.log(
        `[native provider acceptance] Claude Agent SDK; model=${model.id}; models=${catalog.models.length}; commands=${catalog.commands.length}; structured file context and native model/effort completed`,
      );
    } finally {
      await provider.stopSession(binding);
      await rm(cwd, { recursive: true, force: true });
    }
  },
  85_000,
);

runLive(
  "real Claude selected native skill and awaited compaction",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "canvas-claude-skill-"));
    const { instance, input } = fixtures();
    input.context.path = cwd;
    input.request.prompt = "";
    instance.config = { settings: { disableAllHooks: true } };
    const path = join(cwd, ".claude/skills/canvas-native-probe/SKILL.md");
    await mkdir(join(cwd, ".claude/skills/canvas-native-probe"), { recursive: true });
    await writeFile(
      path,
      "---\ndescription: Native skill verification\ndisable-model-invocation: true\n---\nReply with exactly canvas-native-skill-ok. Do not use tools.",
    );
    const events: RuntimeEvent[] = [];
    const provider = createClaudeSdkProvider({ instance, lookupSession: () => input.session });
    provider.onEvent((e) => events.push(e));
    const binding = provider.startSession(input);
    try {
      const catalog = await provider.discoverCatalog(binding);
      const skill = catalog.skills.find((skill) => skill.path === path);
      expect(skill?.enabled).toBe(true);
      await provider.sendStructuredTurn(binding, {
        text: "Use the selected skill.",
        skills: [skill!],
      });
      expect(await waitFor(() => events.some((e) => e.type === "turn_finished"), 60_000)).toBe(
        true,
      );
      expect(
        events.some(
          (e) =>
            e.type === "message_chunk" &&
            e.role === "assistant" &&
            e.text.includes("canvas-native-skill-ok"),
        ),
      ).toBe(true);
      await provider.compact(binding);
      expect(events.filter((e) => e.type === "error")).toEqual([]);
      console.info(
        "[native provider acceptance] ClaudeSDK0.3.276 selected project skill invoked natively and compact awaited terminal; inherited hooks disabled only for this disposable diagnostic.",
      );
    } finally {
      await provider.stopSession(binding);
      await rm(cwd, { recursive: true, force: true });
    }
  },
  240_000,
);

runLive(
  "real Claude native history fork rewind persists canonical turn aliases",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "canvas-claude-rewind-"));
    const { instance, input } = fixtures();
    input.context.path = cwd;
    input.request.prompt = "";
    instance.config = { settings: { disableAllHooks: true } };
    const events: RuntimeEvent[] = [];
    let persisted: import("@agent-canvas/shared").ProviderSessionBinding | undefined;
    const provider = createClaudeSdkProvider({
      instance,
      lookupSession: () => input.session,
      updateAdapterSessionId: (_, id) => {
        input.session.adapterSessionId = id;
      },
      persistBinding: (binding) => {
        persisted = structuredClone(binding);
      },
    });
    provider.onEvent((e) => events.push(e));
    const binding = provider.startSession(input);
    try {
      await provider.discoverCatalog(binding);
      await provider.sendStructuredTurn(binding, { text: "Reply exactly first-history-ok" });
      expect(
        await waitFor(() => events.filter((e) => e.type === "turn_finished").length === 1, 60_000),
      ).toBe(true);
      await provider.sendStructuredTurn(binding, { text: "Reply exactly second-history-ok" });
      expect(
        await waitFor(() => events.filter((e) => e.type === "turn_finished").length === 2, 60_000),
      ).toBe(true);
      const ids = await provider.readNativeTurnIds(binding);
      expect(ids).toHaveLength(2);
      expect(ids).toEqual(events.filter((e) => e.type === "turn_started").map((e) => e.turnId));
      if (process.env.AGENT_CANVAS_CLAUDE_COMPILED_BINARY) {
        const result = await promisify(execFile)(
          process.env.AGENT_CANVAS_CLAUDE_COMPILED_BINARY,
          [
            "__claude-history",
            "getSessionMessages",
            input.session.adapterSessionId!,
            Buffer.from(JSON.stringify({ dir: cwd, includeSystemMessages: true })).toString(
              "base64",
            ),
          ],
          { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 },
        );
        expect(
          JSON.parse(result.stdout).filter(
            (message: { type: string }) => message.type === "assistant",
          ).length,
        ).toBeGreaterThan(0);
        console.info(
          "[native provider acceptance] Compiled daemon __claude-history reads actual Claude native transcript without starting a server.",
        );
      }
      const before = input.session.adapterSessionId;
      expect(await provider.rewind(binding, 1)).toEqual({ retainedTurnIds: [ids[0]!] });
      expect(persisted?.adapterSessionId).not.toBe(before);
      expect(await provider.readNativeTurnIds(binding)).toEqual([ids[0]!]);
      const history = await provider.fetchThreadHistory(binding);
      expect(
        history.some(
          (e) =>
            e.type === "message_chunk" &&
            e.role === "assistant" &&
            e.text.includes("first-history-ok"),
        ),
      ).toBe(true);
      expect(
        history.some((e) => e.type === "message_chunk" && e.text.includes("second-history-ok")),
      ).toBe(false);
      await provider.stopSession(binding);
      expect(await provider.readNativeTurnIds(persisted!)).toEqual([ids[0]!]);
      expect(await provider.rewind(binding, 1)).toEqual({ retainedTurnIds: [] });
      expect(await provider.readNativeTurnIds(binding)).toEqual([]);
      await provider.sendStructuredTurn(binding, { text: "Reply exactly fresh-after-rewind-ok" });
      expect(
        await waitFor(() => events.filter((e) => e.type === "turn_finished").length === 3, 60_000),
      ).toBe(true);
      await provider.stopSession(binding);
      expect((await provider.readNativeTurnIds(persisted!)).length).toBe(1);
      console.info(
        "[native provider acceptance] ClaudeSDK0.3.276 two native turns, nativehistoryfork, durable canonicalaliases, exactretainedturn and lazyresume verified; diagnostic inheritedhooksdisabled.",
      );
    } finally {
      await provider.stopSession(binding);
      await rm(cwd, { recursive: true, force: true });
    }
  },
  180_000,
);

runLive(
  "real Claude child messages carry proven parent turn identity",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "canvas-claude-child-"));
    const { instance, input } = fixtures();
    input.context.path = cwd;
    input.request.prompt = "";
    input.session.launchOptions = { runtimeMode: "full-access" };
    input.request.launchOptions = input.session.launchOptions;
    instance.config = { settings: { disableAllHooks: true } };
    const events: RuntimeEvent[] = [];
    const provider = createClaudeSdkProvider({ instance, lookupSession: () => input.session });
    provider.onEvent((event) => events.push(event));
    const binding = provider.startSession(input);
    try {
      await provider.discoverCatalog(binding);
      await provider.sendStructuredTurn(binding, {
        text: "Use the Agent tool exactly once with a general-purpose subagent. Ask it to reply exactly CHILD_NATIVE_ID_OK. No tools, files, or network are needed by the subagent. Wait for it, then reply exactly PARENT_NATIVE_ID_OK.",
      });
      expect(
        await waitFor(
          () => events.some((event) => event.type === "turn_finished" && !event.parentThreadId),
          60_000,
        ),
      ).toBe(true);
      const root = events.find(
        (event) => event.type === "turn_started" && !event.parentThreadId,
      )!.turnId;
      const children = events.filter(
        (event) => event.type === "message_chunk" && event.parentThreadId,
      );
      expect(children.length).toBeGreaterThan(0);
      expect(children.every((event) => event.parentTurnId === root)).toBe(true);
      console.info(
        `[native provider acceptance] ClaudeSDK0.3.276 actual Agent subtask emitted ${children.length} child message events tied to exact root turn; diagnostic inherited hooks disabled.`,
      );
    } finally {
      await provider.stopSession(binding);
      await rm(cwd, { recursive: true, force: true });
    }
  },
  75_000,
);

runLive(
  "real Claude custom SessionStore history and fork preserve native turns",
  async () => {
    const { PortableClaudeSessionStore } = await import("../../claude-relocation-session-store");
    const cwd = await mkdtemp(join(tmpdir(), "canvas-claude-store-"));
    const store = new PortableClaudeSessionStore();
    const { instance, input } = fixtures();
    input.context.path = cwd;
    input.request.prompt = "";
    instance.config = { settings: { disableAllHooks: true } };
    const events: RuntimeEvent[] = [];
    const provider = createClaudeSdkProvider({
      instance,
      lookupSession: () => input.session,
      sessionStoreFor: () => store,
      persistBinding: () => undefined,
      updateAdapterSessionId: (_, id) => {
        input.session.adapterSessionId = id;
      },
    });
    provider.onEvent((event) => events.push(event));
    const binding = provider.startSession(input);
    try {
      await provider.discoverCatalog(binding);
      for (const text of ["Reply exactly store-first", "Reply exactly store-second"]) {
        const count = events.filter((event) => event.type === "turn_finished").length;
        await provider.sendStructuredTurn(binding, { text });
        expect(
          await waitFor(
            () => events.filter((event) => event.type === "turn_finished").length > count,
            45_000,
          ),
        ).toBe(true);
      }
      expect(store.snapshot().records.length).toBeGreaterThan(0);
      const ids = await provider.readNativeTurnIds(binding);
      expect(ids).toHaveLength(2);
      expect(await provider.rewind(binding, 1)).toEqual({ retainedTurnIds: [ids[0]!] });
      expect(await provider.readNativeTurnIds(binding)).toEqual([ids[0]!]);
      console.info(
        "[native provider acceptance] ClaudeSDK0.3.276 actual two-turn custom SessionStore persistence, native SDK history and native fork retain exact canonical first turn; diagnostic inherited hooks disabled.",
      );
    } finally {
      await provider.stopSession(binding);
      await rm(cwd, { recursive: true, force: true });
    }
  },
  120_000,
);
