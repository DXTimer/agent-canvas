import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { StartSessionInput } from "@agent-canvas/shared";
import { createCodexAppServerProvider } from "./codex-app-server-provider";

// Adapter contract coverage. This is not acceptance of OpenAI or the native harness.
test("plan auth keeps native storage private and renews at idle without replaying the initial turn", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "canvas-plan-auth-")));
  const privateHome = join(home, "private"),
    overlayHome = join(home, "overlay");
  mkdirSync(privateHome);
  mkdirSync(overlayHome);
  writeFileSync(join(overlayHome, "config.toml"), `sqlite_home = "${home}/shared"\n`);
  const input: StartSessionInput = {
    session: {
      id: "plan-session",
      hostId: "local",
      contextId: "context",
      runtimeAdapter: "codex-cli",
      title: "Plan",
      prompt: "",
      status: "created",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    context: {
      id: "context",
      hostId: "local",
      type: "repo_worktree",
      label: "Test",
      path: home,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    },
    request: { runtimeAdapter: "codex-cli", prompt: "", initialInput: undefined },
  };
  let token = "first-lease";
  const spawns: {
    env: NodeJS.ProcessEnv;
    args: string[];
    requests: { method: string; params: Record<string, unknown> }[];
    stdout: PassThrough;
    stopped: boolean;
  }[] = [];
  const provider = createCodexAppServerProvider({
    instance: {
      id: "plan",
      kind: "codex-cli",
      hostId: "local",
      label: "Plan",
      transport: "codex-app-server",
      config: { modelProvider: "ignored-provider" },
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    lookupSession: () => input.session,
    updateAdapterSessionId: (_id, threadId) => {
      input.session.adapterSessionId = threadId;
    },
    sessionAuthentication: async () => ({
      homePath: privateHome,
      accessToken: token,
      expiresAt: Date.now() + 3600000,
      connectionId: "account",
    }),
    sessionModels: async () => [{ id: "entitled-model", name: "Entitled" }],
    libraryOverlayFor: () =>
      ({
        harness: "codex",
        processEnv: {
          CODEX_HOME: overlayHome,
          CODEX_SQLITE_HOME: join(home, "shared"),
          ACCESS_TOKEN: "overlay-token",
        },
      }) as never,
    spawnAppServer: (_cwd, env, args) => {
      const state = {
        env: env ?? {},
        args: args ?? [],
        requests: [] as { method: string; params: Record<string, unknown> }[],
        stdout: new PassThrough(),
        stopped: false,
      };
      spawns.push(state);
      const child = Object.assign(new EventEmitter(), {
        stdout: state.stdout,
        stderr: new PassThrough(),
        stdin: {
          write(chunk: string) {
            const message = JSON.parse(chunk);
            if (message.id === undefined) return true;
            state.requests.push(message);
            let result: unknown = {};
            if (["thread/start", "thread/resume", "thread/read"].includes(message.method))
              result = { thread: { id: "retained-thread", status: { type: "idle" }, turns: [] } };
            if (message.method === "thread/backgroundTerminals/list")
              result = { data: [], nextCursor: null };
            if (message.method === "turn/start") result = { turn: { id: "explicit-turn" } };
            if (message.method === "model/list")
              result = { data: [{ id: "bundled-only" }], nextCursor: null };
            queueMicrotask(() =>
              state.stdout.write(JSON.stringify({ id: message.id, result }) + "\n"),
            );
            return true;
          },
        },
        kill() {
          state.stopped = true;
          queueMicrotask(() => child.emit("exit", null));
          return true;
        },
      });
      return child;
    },
  });
  const binding = provider.startSession(input);
  try {
    const catalog = await provider.discoverCatalog!(binding);
    expect(catalog.models.map((model) => model.id)).toEqual(["entitled-model"]);
    expect(spawns[0]!.env.CODEX_HOME).toBe(privateHome);
    expect(spawns[0]!.env.CODEX_SQLITE_HOME).toBe(privateHome);
    expect(spawns[0]!.env.ACCESS_TOKEN).toBe("first-lease");
    expect(spawns[0]!.args.join(" ")).toContain('shell_environment_policy.exclude=["ACCESS_TOKEN"');
    expect(
      spawns[0]!.requests.find((request) => request.method === "thread/start")!.params
        .modelProvider,
    ).toBe("openai_chatgpt_plan");
    token = "replacement-lease";
    await provider.sendStructuredTurn!(binding, { text: "Only this new turn" });
    expect(spawns).toHaveLength(2);
    expect(spawns[0]!.stopped).toBe(true);
    expect(spawns[1]!.env.ACCESS_TOKEN).toBe("replacement-lease");
    expect(
      spawns[1]!.requests.find((request) => request.method === "thread/resume")!.params.threadId,
    ).toBe("retained-thread");
    expect(spawns[1]!.requests.filter((request) => request.method === "thread/start")).toHaveLength(
      0,
    );
    expect(spawns[1]!.requests.filter((request) => request.method === "turn/start")).toHaveLength(
      1,
    );
    const submitted = JSON.stringify(
      spawns[1]!.requests.find((request) => request.method === "turn/start")!.params,
    );
    expect(submitted).toContain("Only this new turn");
    token = "third-lease";
    await expect(
      provider.sendStructuredTurn!(binding, { text: "Do not replay or restart a busy turn" }),
    ).rejects.toThrow("active or unresolved");
    expect(spawns).toHaveLength(2);
    expect(spawns[1]!.stopped).toBe(false);
  } finally {
    await provider.stopSession(binding);
    rmSync(home, { recursive: true, force: true });
  }
});
