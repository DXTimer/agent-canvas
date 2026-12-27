import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeEvent, StartSessionInput } from "@agent-canvas/shared";
import { commandPath } from "../../../system/commands";
import { createCodexAppServerProvider } from "./codex-app-server-provider";

// Explicit opt-in: these checks require account access and make real model requests.
const live = process.env.AGENT_CANVAS_LIVE_CODEX_MODELS === "1" ? test : test.skip;

live(
  "real Codex discovers GPT-6 Sol and Luna and switches models between turns",
  async () => {
    const binary = commandPath("codex");
    if (!binary) throw new Error("An authenticated Codex CLI is required.");
    const version = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
    const root = await mkdtemp(join(tmpdir(), "canvas-codex-models-"));
    const cwd = join(root, "workspace");
    const homePath = join(root, "codex");
    let provider: ReturnType<typeof createCodexAppServerProvider> | undefined;
    let binding: ReturnType<NonNullable<typeof provider>["startSession"]> | undefined;
    try {
      await mkdir(cwd);
      await mkdir(homePath, { mode: 0o700 });
      await copyFile(
        join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
        join(homePath, "auth.json"),
      );
      await chmod(join(homePath, "auth.json"), 0o600);
      const timestamp = new Date().toISOString();
      const input: StartSessionInput = {
        session: {
          id: crypto.randomUUID(),
          hostId: "local",
          contextId: "models-proof",
          runtimeAdapter: "codex-cli",
          status: "created",
          title: "Codex model compatibility",
          prompt: "",
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        context: {
          id: "models-proof",
          hostId: "local",
          path: cwd,
          type: "repo_worktree",
          label: "Disposable model workspace",
          createdAt: timestamp,
          lastUsedAt: timestamp,
        },
        request: { runtimeAdapter: "codex-cli", prompt: "" },
      };
      const events: RuntimeEvent[] = [];
      provider = createCodexAppServerProvider({
        instance: {
          id: "codex-models-proof",
          kind: "codex-cli",
          hostId: "local",
          label: "Codex model acceptance",
          transport: "codex-app-server",
          enabled: true,
          config: { homePath, approvalPolicy: "never", sandbox: "read-only" },
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        codexBinaryPath: binary,
        lookupSession: () => input.session,
      });
      provider.onEvent((event) => events.push(event));
      const workspaceCatalog = await provider.discoverWorkspaceCatalog(input.context);
      binding = provider.startSession(input);
      const catalog = await provider.discoverCatalog(binding);
      for (const modelId of ["gpt-6-sol", "gpt-6-luna"]) {
        expect(workspaceCatalog.models.some((model) => model.id === modelId)).toBe(true);
        const model = catalog.models.find((entry) => entry.id === modelId);
        expect(model).toBeDefined();
        expect(model!.reasoningEfforts).toContain("low");
        const offset = events.length;
        await provider.sendStructuredTurn(binding, {
          text: "Reply exactly MODEL OK. Do not use tools.",
          model: modelId,
          reasoningEffort: "low",
        });
        const deadline = Date.now() + 60_000;
        while (
          !events.slice(offset).some((event) => event.type === "turn_finished") &&
          !events.slice(offset).some((event) => event.type === "error" && event.fatal) &&
          Date.now() < deadline
        )
          await Bun.sleep(50);
        const turnEvents = events.slice(offset);
        expect(turnEvents.filter((event) => event.type === "error")).toEqual([]);
        const finished = turnEvents.find((event) => event.type === "turn_finished");
        expect(finished?.stopReason).toBe("completed");
        const replies = turnEvents.flatMap((event) =>
          event.type === "message_chunk" &&
          event.role === "assistant" &&
          event.contentMode === "snapshot"
            ? [event.text.trim()]
            : [],
        );
        expect(replies.join("\n")).toMatch(/^MODEL OK\.?$/);
        expect(
          turnEvents.flatMap((event) => (event.type === "usage" ? [event.usage.model] : [])),
        ).toContain(modelId);
        expect((await provider.discoverCatalog(binding)).currentModel).toBe(modelId);
        console.info(
          JSON.stringify({
            acceptance: "Codex model selection",
            harness: version,
            model: modelId,
            reasoningEffort: "low",
            threadId: finished?.threadId,
            turnId: finished?.turnId,
          }),
        );
      }
    } finally {
      if (provider && binding) await provider.stopSession(binding);
      await rm(root, { recursive: true, force: true });
    }
  },
  160_000,
);
