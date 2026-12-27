import { expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeEvent, StartSessionInput } from "@agent-canvas/shared";
import { commandPath } from "../../../system/commands";
import { createCodexAppServerProvider } from "./codex-app-server-provider";

// Real native lifecycle acceptance. Empty threads require no inference or account tokens.
const live = process.env.AGENT_CANVAS_LIVE_CODEX_CLEANUP === "1" ? test : test.skip;
live(
  "real Codex releases retained session state on stop, process loss, and failed startup",
  async () => {
    const binary = commandPath("codex");
    expect(binary).toBeTruthy();
    for (const scenario of ["stop", "process-loss", "startup-failure"] as const) {
      const homePath = await mkdtemp(join(tmpdir(), "canvas-codex-cleanup-live-"));
      const timestamp = new Date().toISOString();
      const input: StartSessionInput = {
        session: {
          id: crypto.randomUUID(),
          hostId: "local",
          contextId: "cleanup-live",
          runtimeAdapter: "codex-cli",
          title: "Native cleanup acceptance",
          prompt: "",
          status: "created",
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        context: {
          id: "cleanup-live",
          hostId: "local",
          path: homePath,
          type: "arbitrary_directory",
          label: "Native cleanup acceptance",
          createdAt: timestamp,
          lastUsedAt: timestamp,
        },
        request: { runtimeAdapter: "codex-cli", prompt: "" },
      };
      let child: ChildProcessWithoutNullStreams | undefined;
      let nativeThreadId: string | undefined;
      const provider = createCodexAppServerProvider({
        instance: {
          id: "cleanup-native",
          kind: "codex-cli",
          hostId: "local",
          label: "Cleanup native",
          transport: "codex-app-server",
          enabled: true,
          createdAt: timestamp,
          updatedAt: timestamp,
          config: { homePath },
        },
        lookupSession: () => input.session,
        updateAdapterSessionId: (_id, threadId) => {
          nativeThreadId = threadId;
        },
        spawnAppServer: (cwd, env, args) => {
          child = spawn(
            binary!,
            scenario === "startup-failure"
              ? ["app-server", "--invalid-canvas-cleanup-option"]
              : args!,
            {
              cwd,
              env,
              stdio: ["pipe", "pipe", "pipe"],
            },
          );
          return child;
        },
      });
      const retained = provider as unknown as {
        connections: Map<string, unknown>;
        startInputs: Map<string, unknown>;
        authorizations: Map<string, unknown>;
      };
      let resolveTerminal!: () => void;
      const terminal = new Promise<void>((resolve) => {
        resolveTerminal = resolve;
      });
      const events: RuntimeEvent[] = [];
      provider.onEvent((event) => {
        events.push(event);
        if (event.type === "session_status" && ["finished", "failed"].includes(event.status))
          resolveTerminal();
      });
      const binding = provider.startSession(input);
      try {
        if (scenario === "startup-failure") {
          await terminal;
          expect(
            events.some((event) => event.type === "session_status" && event.status === "failed"),
          ).toBe(true);
        } else {
          await provider.discoverCatalog(binding);
          expect(nativeThreadId).toBeTruthy();
          expect(retained.startInputs.has(input.session.id)).toBe(true);
          if (scenario === "stop") await provider.stopSession(binding);
          else {
            child!.kill("SIGKILL");
            await terminal;
          }
        }
        expect(retained.connections.size).toBe(0);
        expect(retained.startInputs.size).toBe(0);
        expect(retained.authorizations.size).toBe(0);
      } finally {
        await provider.stopSession(binding);
        if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await rm(homePath, { recursive: true, force: true });
      }
    }
  },
  30000,
);
