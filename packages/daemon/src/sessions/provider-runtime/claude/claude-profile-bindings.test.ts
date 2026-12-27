import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  ProviderSessionBinding,
  SessionRecord,
} from "@agent-canvas/shared";
import { createClaudePtyProfileBindings } from "./claude-profile-bindings";
import {
  claudeProfileConfigRevision,
  decodeClaudeProfileConfig,
  resolveClaudeRuntime,
} from "./claude-profile-config";
import { prepareClaudeRuntime } from "./claude-runtime-context";
import { createClaudePtySessionRunner } from "../../claude-pty-session-runner";
import { createCliRuntimeProvider } from "../cli-runtime-provider";
import { createProviderService } from "../provider-service";

test.each([false, true])(
  "PTY resume replaces its previous generation and ignores a superseded launch (concurrent=%s)",
  async (concurrent) => {
    const cwd = await mkdtemp(join(tmpdir(), "claude-pty-resume-"));
    try {
      const profile: ProviderInstanceRecord = {
        id: "claude-code",
        hostId: "host-a",
        kind: "claude-code",
        transport: "claude-pty",
        label: "Claude",
        config: { command: "/selected/claude", homePath: join(cwd, "profile") },
        enabled: true,
        createdAt: "",
        updatedAt: "",
      };
      const session: SessionRecord = {
        id: "session",
        hostId: profile.hostId,
        contextId: "context",
        runtimeAdapter: "claude-code",
        status: "failed",
        title: "Resume existing conversation",
        prompt: "original prompt",
        adapterSessionId: "native-thread",
        createdAt: "",
        updatedAt: "",
      };
      const context: FilesystemContextRecord = {
        id: "context",
        hostId: profile.hostId,
        path: cwd,
        type: "arbitrary_directory",
        label: "workspace",
        createdAt: "",
        lastUsedAt: "",
      };
      let saved: ProviderSessionBinding = {
        sessionId: session.id,
        providerInstanceId: profile.id,
        adapterSessionId: session.adapterSessionId,
        status: "failed",
        runtimePayload: {
          claudeRuntime: {
            ...prepareClaudeRuntime({ instance: profile, cwd }).identity,
            runtimeGenerationId: "previous-generation",
          },
        },
      };
      const launches: Promise<void>[] = [];
      const releases: (() => void)[] = [];
      const errors: string[] = [];
      const spawns: string[][] = [];
      let runner: ReturnType<typeof createClaudePtySessionRunner>;
      const provider = createCliRuntimeProvider({
        instance: profile,
        lookupSession: () => session,
        dispatch: {
          start() {},
          followUp() {},
          cleanup() {},
          fork() {},
          resume: (s, c) => {
            launches.push(runner.startClaudePtySession(s, c, { resumeId: s.adapterSessionId }));
          },
        },
      });
      const service = createProviderService({
        defaultProvider: provider,
        bindingStore: {
          load: () => [saved],
          save: (binding) => {
            saved = binding;
          },
          updateStatus: (_id, status) => {
            saved = { ...saved, status };
          },
          remove() {},
        },
      });
      runner = createClaudePtySessionRunner({
        ...createClaudePtyProfileBindings({
          hostId: profile.hostId,
          readProfile: () => profile,
          readBinding: () => saved,
          writeBinding: (binding, expected) => service.persistRuntimeBinding(binding, expected),
        }),
        runtimeGenerationId: (id) => provider.runtimeGenerationId(id),
        emitRuntimeEvent: (_id, event) => {
          if (event.type === "error") errors.push(event.message);
          if (event.type === "notice" && event.text.startsWith("Resuming Claude Code"))
            return new Promise<void>((resolve) => releases.push(resolve));
        },
        updateSessionAdapterSessionId() {},
        createClaudeRuntimeFiles: () => ({
          sessionRuntimeDir: cwd,
          hookLog: join(cwd, "hooks"),
          settingsPath: join(cwd, "settings.json"),
        }),
        createTerminal: (_id, _command, args) => {
          spawns.push(args);
          return {
            source: "contract-terminal",
            write() {},
            resize() {},
            kill() {},
            onData() {},
            onExit() {},
          };
        },
        registerClaudeTerminal() {},
      });
      await service.resume(session, context);
      if (concurrent) await service.resume(session, context);
      const admittedGeneration = provider.runtimeGenerationId(session.id);
      releases[concurrent ? 1 : 0]!();
      await launches[concurrent ? 1 : 0];
      if (concurrent) {
        releases[0]!();
        await launches[0];
      }
      expect(errors).toEqual([]);
      expect(spawns).toHaveLength(1);
      expect(spawns[0]).toContain("--resume");
      expect(spawns[0]).toContain("native-thread");
      expect(saved.runtimePayload?.claudeRuntime?.runtimeGenerationId).toBe(admittedGeneration);
      expect(admittedGeneration).not.toBe("previous-generation");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test("PTY binding admission rejects a foreign host, missing explicit profile, and catalog drift before persistence", async () => {
  const profile: ProviderInstanceRecord = {
    id: "personal",
    hostId: "host-a",
    kind: "claude-code",
    transport: "claude-pty",
    label: "Personal",
    config: { homePath: "~/personal" },
    enabled: true,
    createdAt: "",
    updatedAt: "",
  };
  let binding: ProviderSessionBinding = {
    sessionId: "session",
    providerInstanceId: profile.id,
    status: "starting",
  };
  let writes = 0;
  const ports = createClaudePtyProfileBindings({
    hostId: "host-a",
    readProfile: (id) => (id === profile.id ? profile : undefined),
    readBinding: () => binding,
    writeBinding: (next) => {
      writes++;
      binding = next;
    },
  });
  const session = { id: "session", runtimeAdapter: "claude-code" } as SessionRecord;
  expect(ports.profileFor(session)).toBe(profile);
  const config = decodeClaudeProfileConfig(profile.config);
  const identity = resolveClaudeRuntime(config, {
    profile: { hostId: profile.hostId, instanceId: profile.id },
    configRevision: claudeProfileConfigRevision(config),
    transport: "claude-pty",
    homeDirectory: "/home/user",
    configurationBaseDirectory: "/daemon",
    cwd: "/repo",
    environment: {},
    defaultExecutable: "/bin/claude",
  }).identity;
  await ports.persistRuntimeIdentity(session.id, identity);
  expect(writes).toBe(1);
  expect(binding.runtimePayload?.claudeRuntime).toEqual(identity);
  profile.config.homePath = "/different-account";
  expect(() => ports.persistRuntimeIdentity(session.id, identity)).toThrow(
    expect.objectContaining({ code: "identity_changed" }),
  );
  expect(writes).toBe(1);
  profile.hostId = "foreign";
  expect(() => ports.profileFor(session)).toThrow("unavailable");
  binding.providerInstanceId = "missing-explicit-profile";
  expect(() => ports.profileFor(session)).toThrow("unavailable");
});
