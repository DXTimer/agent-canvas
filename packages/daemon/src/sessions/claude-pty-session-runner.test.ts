import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ClaudeRuntimeIdentity,
  ProviderInstanceRecord,
  ProviderSessionBinding,
  SessionRecord,
  FilesystemContextRecord,
} from "@agent-canvas/shared";
import { createClaudePtySessionRunner } from "./claude-pty-session-runner";
import type { createTerminalBackend, LiveTerminalBackend } from "../terminal/backends";

function sessionRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "session",
    hostId: "local",
    contextId: "context",
    runtimeAdapter: "claude-code",
    status: "created",
    title: "Profile test",
    prompt: "prompt",
    createdAt: "",
    updatedAt: "",
    ...overrides,
  };
}
function contextRecord(): FilesystemContextRecord {
  return {
    id: "context",
    hostId: "local",
    path: "/tmp",
    type: "arbitrary_directory",
    label: "test",
    createdAt: "",
    lastUsedAt: "",
  };
}

const terminal: LiveTerminalBackend = {
  source: "contract-terminal",
  write() {},
  resize() {},
  kill() {},
  onData() {},
  onExit() {},
};

test.each(["start", "resume", "fork"])(
  "Claude PTY %s uses selected profile, persists only identity, and retains native resume arguments",
  async (operation) => {
    const cwd = await mkdtemp(join(tmpdir(), "claude-profile-pty-"));
    const session = sessionRecord({ id: "session", runtimeAdapter: "claude-code" });
    const profile: ProviderInstanceRecord = {
      id: "personal",
      hostId: session.hostId,
      kind: "claude-code",
      transport: "claude-pty",
      label: "Personal",
      enabled: true,
      createdAt: "",
      updatedAt: "",
      config: {
        homePath: join(cwd, "personal"),
        command: "/selected/native-claude",
        env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: "0", EXPLICIT_TOKEN: "agent-credential" },
      },
    };
    const spawns: Parameters<typeof createTerminalBackend>[] = [];
    const identities: ClaudeRuntimeIdentity[] = [];
    const failures: unknown[] = [];
    let binding: ProviderSessionBinding | undefined;
    const runner = createClaudePtySessionRunner({
      profileFor: () => profile,
      emitRuntimeEvent: async (_id, event) => {
        failures.push(event);
      },
      updateSessionAdapterSessionId: () => {},
      bindingFor: () => binding,
      createClaudeRuntimeFiles: () => ({
        sessionRuntimeDir: cwd,
        hookLog: join(cwd, "hooks"),
        settingsPath: join(cwd, "settings.json"),
      }),
      libraryOverlayFor: () => ({
        root: cwd,
        harness: "claude",
        processEnv: { AGENT_CANVAS_SESSION_CAPABILITY: "capability" },
      }),
      persistRuntimeIdentity: (_id, identity) => {
        identities.push(identity);
        binding = {
          sessionId: session.id,
          providerInstanceId: profile.id,
          status: "starting",
          runtimePayload: { claudeRuntime: identity },
        };
      },
      createTerminal: (...args) => {
        expect(identities).toHaveLength(1);
        spawns.push(args);
        return terminal;
      },
      registerClaudeTerminal: () => {},
    });
    try {
      await runner.startClaudePtySession(
        session,
        { ...contextRecord(), path: cwd },
        operation === "start"
          ? { prompt: "first prompt" }
          : { resumeId: "native-thread", fork: operation === "fork" },
      );
      expect(spawns).toHaveLength(1);
      const [, command, args, options] = spawns[0]!;
      expect(command).toBe("/selected/native-claude");
      expect(options.env.CLAUDE_CONFIG_DIR).toBe(join(cwd, "personal"));
      expect(options.env.EXPLICIT_TOKEN).toBe("agent-credential");
      expect(options.env.AGENT_CANVAS_SESSION_CAPABILITY).toBe("capability");
      expect(options.env.FORCE_COLOR).toBe("3");
      expect(JSON.stringify(identities)).not.toContain("agent-credential");
      if (operation !== "start") expect(args).toContain("--resume");
      if (operation === "fork") expect(args).toContain("--fork-session");
      profile.config.homePath = join(cwd, "different-account");
      await runner.startClaudePtySession(
        session,
        { ...contextRecord(), path: cwd },
        { resumeId: "native-thread" },
      );
      expect(spawns).toHaveLength(1);
      expect(JSON.stringify(failures)).toContain("identity_changed");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test("an invalid Claude PTY profile fails before terminal or runtime files are created", async () => {
  const failures: unknown[] = [];
  const runner = createClaudePtySessionRunner({
    profileFor: () => ({
      id: "invalid",
      hostId: "local",
      kind: "claude-code",
      transport: "claude-pty",
      label: "Invalid",
      enabled: true,
      createdAt: "",
      updatedAt: "",
      config: { homePath: 42 },
    }),
    emitRuntimeEvent: async (_id, event) => {
      failures.push(event);
    },
    updateSessionAdapterSessionId: () => {},
    createClaudeRuntimeFiles: () => {
      throw new Error("must not create files");
    },
    createTerminal: () => {
      throw new Error("must not spawn");
    },
    registerClaudeTerminal: () => {},
  });
  await runner.startClaudePtySession(sessionRecord(), contextRecord());
  expect(JSON.stringify(failures)).toContain("invalid_configuration");
});
