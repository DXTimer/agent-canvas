import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ProviderInstanceRecord,
  ProviderSessionBinding,
  RuntimeEvent,
  SessionRecord,
  FilesystemContextRecord,
} from "@agent-canvas/shared";
import { createClaudeSdkProvider } from "../claude-sdk/claude-sdk-provider";
import { createClaudePtySessionRunner } from "../../claude-pty-session-runner";
import { terminalBackendKind, type LiveTerminalBackend } from "../../../terminal/backends";
import { commandPath } from "../../../system/commands";
import { findClaudeNativeTranscript } from "../../discovery/claude-native-transcript";

const live = process.env.AGENT_CANVAS_LIVE_PROVIDER_ACCEPTANCE === "1" ? test : test.skip;
async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 80_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Real Claude did not produce the expected native response before the deadline.");
}
function fixture(cwd: string, transport: "claude-sdk" | "claude-pty") {
  const at = new Date().toISOString();
  const session: SessionRecord = {
    id: crypto.randomUUID(),
    hostId: "local",
    contextId: "live-context",
    runtimeAdapter: "claude-code",
    status: "created",
    title: "Claude configuration live proof",
    prompt: "",
    launchOptions: { runtimeMode: "full-access" },
    createdAt: at,
    updatedAt: at,
  };
  const context: FilesystemContextRecord = {
    id: "live-context",
    hostId: "local",
    path: cwd,
    type: "arbitrary_directory",
    label: "Isolated verification cwd",
    createdAt: at,
    lastUsedAt: at,
  };
  const instance: ProviderInstanceRecord = {
    id: `claude-config-${transport}`,
    hostId: "local",
    kind: "claude-code",
    transport,
    label: "Native subscription configuration proof",
    enabled: true,
    createdAt: at,
    updatedAt: at,
    config: {
      homePath: "",
      command: commandPath("claude"),
      authMode: "subscription",
      env: { NO_FERMAT: "1", NO_FILETOFISH: "1" },
      settings: { disableAllHooks: true },
    },
  };
  return { session, context, instance };
}

live(
  "real Claude SDK honors an explicit profile with blank home and native subscription authentication",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "canvas-claude-config-sdk-"));
    const { session, context, instance } = fixture(cwd, "claude-sdk");
    const events: RuntimeEvent[] = [];
    let binding: ProviderSessionBinding | undefined;
    const makeProvider = () => {
      const candidate = createClaudeSdkProvider({
        instance,
        localHostId: "local",
        lookupSession: () => session,
        lookupBinding: () => binding,
        updateAdapterSessionId: (_id, native) => {
          session.adapterSessionId = native;
        },
      });
      candidate.onEvent((event) => events.push(event));
      return candidate;
    };
    let provider = makeProvider();
    try {
      binding = provider.startSession({
        session,
        context,
        request: {
          runtimeAdapter: "claude-code",
          prompt: "Reply with exactly CONFIG_SDK_OK. Do not use tools.",
        },
      });
      await until(() => events.some((event) => event.type === "turn_finished"));
      expect(
        events.some(
          (event) =>
            event.type === "message_chunk" &&
            event.role === "assistant" &&
            event.text.includes("CONFIG_SDK_OK"),
        ),
      ).toBe(true);
      expect(session.adapterSessionId).toBeTruthy();
      expect(binding.runtimePayload?.claudeRuntime?.configDirectoryOverride).toBe(false);
      expect(binding.runtimePayload?.claudeRuntime?.authMode).toBe("subscription");
      const originalNativeId = session.adapterSessionId;
      await provider.stopSession(binding);
      events.length = 0;
      provider = makeProvider();
      binding = provider.resumeSession({ session, context });
      provider.sendTurn(binding, "Reply with exactly CONFIG_SDK_RESUMED_OK. Do not use tools.");
      await until(() => events.some((event) => event.type === "turn_finished"));
      expect(
        events.some(
          (event) =>
            event.type === "message_chunk" &&
            event.role === "assistant" &&
            event.text.includes("CONFIG_SDK_RESUMED_OK"),
        ),
      ).toBe(true);
      expect(session.adapterSessionId).toBe(originalNativeId);
      console.log(
        JSON.stringify({
          scenario: "explicit-blank-home-sdk-inference-and-resume",
          provider: "Claude Agent SDK",
          nativeSessionId: session.adapterSessionId,
          identity: binding.runtimePayload?.claudeRuntime,
        }),
      );
    } finally {
      if (binding) await provider.stopSession(binding);
      await rm(cwd, { recursive: true, force: true });
    }
  },
  90_000,
);

live(
  "real Claude PTY honors an explicit profile with blank home and resumes the same native conversation",
  async () => {
    const scratch = await mkdtemp(join(tmpdir(), "canvas-claude-config-pty-"));
    // Native interactive Claude requires an already trusted workspace. Keep
    // runtime files isolated without attempting to automate its trust dialog.
    const cwd = process.env.AGENT_CANVAS_CLAUDE_CONFIG_LIVE_CWD || process.cwd();
    const { session, context, instance } = fixture(cwd, "claude-pty");
    const settings = join(scratch, "canvas-settings.json");
    await writeFile(settings, JSON.stringify({ disableAllHooks: true }));
    let terminal: LiveTerminalBackend | undefined;
    let binding: ProviderSessionBinding | undefined;
    const failures: string[] = [];
    const runner = createClaudePtySessionRunner({
      profileFor: () => instance,
      bindingFor: () => binding,
      persistRuntimeIdentity: (_id, identity) => {
        binding = {
          sessionId: session.id,
          providerInstanceId: instance.id,
          status: "starting",
          runtimePayload: { claudeRuntime: identity },
        };
      },
      emitRuntimeEvent: async (_id, event) => {
        if (event.type === "error") failures.push(event.message);
      },
      updateSessionAdapterSessionId: (_id, native) => {
        session.adapterSessionId = native;
      },
      createClaudeRuntimeFiles: () => ({
        sessionRuntimeDir: scratch,
        settingsPath: settings,
        hookLog: join(scratch, "hooks"),
      }),
      registerClaudeTerminal: (_session, term) => {
        terminal = term;
        let output = "";
        term.onData((chunk) => {
          output = (output + chunk).slice(-64_000);
          const visible = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
          if (process.env.AGENT_CANVAS_CLAUDE_CONFIG_DEBUG === "1")
            void writeFile(
              join(tmpdir(), "agent-canvas-claude-config-pty-screen.txt"),
              visible,
            ).catch(() => {});
        });
      },
    });
    async function assistantSaid(marker: string) {
      if (failures.length) throw new Error(failures[0]);
      const identity = binding?.runtimePayload?.claudeRuntime;
      if (!identity || !session.adapterSessionId) return false;
      const transcript = await findClaudeNativeTranscript(
        identity.configDirectory,
        session.adapterSessionId,
      );
      if (!transcript) return false;
      const text = await readFile(transcript, "utf8");
      return text.split("\n").some((line) => {
        try {
          const entry = JSON.parse(line);
          return (
            entry.type === "assistant" && JSON.stringify(entry.message?.content).includes(marker)
          );
        } catch {
          return false;
        }
      });
    }
    try {
      await runner.startClaudePtySession(session, context, {
        prompt: "Reply with exactly CONFIG_PTY_FIRST_OK. Do not use tools.",
      });
      await until(() => assistantSaid("CONFIG_PTY_FIRST_OK"));
      expect(binding?.runtimePayload?.claudeRuntime?.configDirectoryOverride).toBe(false);
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("Native PTY did not exit before resume.")),
          10_000,
        );
        terminal!.onExit(() => {
          clearTimeout(timeout);
          resolve();
        });
        terminal!.kill();
      });
      await runner.startClaudePtySession(session, context, { resumeId: session.adapterSessionId });
      // Submit only after the resumed native conversation has rendered its previous reply.
      let submitted = false,
        resumedOutput = "";
      terminal!.onData((chunk) => {
        resumedOutput = (resumedOutput + chunk).slice(-64_000);
        if (!submitted && resumedOutput.includes("CONFIG_PTY_FIRST_OK")) {
          submitted = true;
          const prompt = "Reply with exactly CONFIG_PTY_RESUMED_OK. Do not use tools.";
          if (terminal!.writeLine) terminal!.writeLine(prompt);
          else terminal!.write(`${prompt}\r`);
        }
      });
      await until(() => assistantSaid("CONFIG_PTY_RESUMED_OK"));
      expect(failures).toEqual([]);
      console.log(
        JSON.stringify({
          scenario: "explicit-blank-home-pty-inference-and-resume",
          provider: "Claude Code",
          terminal: terminalBackendKind,
          nativeSessionId: session.adapterSessionId,
          identity: binding?.runtimePayload?.claudeRuntime,
        }),
      );
    } finally {
      terminal?.kill();
      await rm(scratch, { recursive: true, force: true });
    }
  },
  180_000,
);
