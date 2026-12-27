import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeEvent, StartSessionInput } from "@agent-canvas/shared";
import { createOpenCodeProvider } from "./opencode-provider";

const live = process.env.AGENT_CANVAS_LIVE_OPENCODE === "1" ? test : test.skip;

live(
  "real OpenCode SDK discovers models and completes a native structured turn",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-canvas-opencode-"));
    const timestamp = new Date().toISOString();
    const input: StartSessionInput = {
      context: {
        id: "context",
        hostId: "local",
        path: cwd,
        label: "Acceptance",
        type: "repo_worktree",
        createdAt: timestamp,
        lastUsedAt: timestamp,
      },
      session: {
        id: `opencode-${Date.now()}`,
        contextId: "context",
        hostId: "local",
        runtimeAdapter: "opencode",
        title: "Native SDK acceptance",
        prompt: "",
        status: "created",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      request: { runtimeAdapter: "opencode", prompt: "" },
    };
    const provider = createOpenCodeProvider({
      instance: {
        id: "opencode-test",
        kind: "opencode",
        transport: "opencode-sdk",
        config: process.env.OPENCODE_LIVE_BINARY
          ? { binaryPath: process.env.OPENCODE_LIVE_BINARY }
          : {},
        label: "OpenCode",
        enabled: true,
        hostId: "local",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      lookupSession: () => input.session,
    });
    const events: RuntimeEvent[] = [];
    provider.onEvent((event) => events.push(event));
    const binding = provider.startSession(input);
    try {
      const catalog = await provider.discoverCatalog(binding);
      expect(catalog.models.length).toBeGreaterThan(0);
      console.log(
        "[OpenCode catalog]",
        JSON.stringify({
          providers: catalog.metadata?.connectedProviders,
          models: catalog.models.map((m) => m.id),
        }),
      );
      const model =
        process.env.OPENCODE_LIVE_MODEL ??
        catalog.models.find((model) => model.id.includes("gpt-5.4-mini"))?.id ??
        catalog.models[0]!.id;
      await provider.sendStructuredTurn(binding, {
        text: "Reply exactly: opencode-sdk-ok. Do not use tools.",
        model,
      });
      const deadline = Date.now() + 70_000;
      while (!events.some((event) => event.type === "turn_finished") && Date.now() < deadline) {
        if (events.some((event) => event.type === "error")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(events.filter((event) => event.type === "error")).toEqual([]);
      expect(events.some((event) => event.type === "turn_finished")).toBe(true);
      expect(
        events.some(
          (event) =>
            event.type === "message_chunk" &&
            event.role === "assistant" &&
            event.text.includes("opencode-sdk-ok"),
        ),
      ).toBe(true);
      expect(
        (await provider.fetchThreadHistory(binding)).some(
          (event) => event.type === "message_chunk" && event.role === "assistant",
        ),
      ).toBe(true);
      console.log(
        `[native provider acceptance] OpenCode SDK; model=${model}; models=${catalog.models.length}; native turn and thread history passed`,
      );
    } finally {
      await provider.stopSession(binding);
      await rm(cwd, { recursive: true, force: true });
    }
  },
  100_000,
);
