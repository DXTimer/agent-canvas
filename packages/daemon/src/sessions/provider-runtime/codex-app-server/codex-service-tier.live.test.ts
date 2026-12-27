import { expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmod, copyFile, mkdtemp, mkdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { RuntimeEvent, StartSessionInput } from "@agent-canvas/shared";
import { commandPath } from "../../../system/commands";
import { createCodexAppServerProvider } from "./codex-app-server-provider";

const live = process.env.AGENT_CANVAS_LIVE_CODEX_SERVICE_TIER === "1" ? test : test.skip;

live(
  "real Codex catalog-advertised per-turn service tier reaches native admission",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "canvas-codex-tier-"));
    const cwd = join(directory, "workspace"),
      homePath = join(directory, "codex");
    let provider: ReturnType<typeof createCodexAppServerProvider> | undefined;
    let binding: ReturnType<NonNullable<typeof provider>["startSession"]> | undefined;
    let child: ChildProcessWithoutNullStreams | undefined;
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
          contextId: "tier-proof",
          runtimeAdapter: "codex-cli",
          status: "created",
          title: "Private service tier acceptance",
          prompt: "",
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        context: {
          id: "tier-proof",
          hostId: "local",
          path: cwd,
          type: "repo_worktree",
          label: "Disposable tier workspace",
          createdAt: timestamp,
          lastUsedAt: timestamp,
        },
        request: { runtimeAdapter: "codex-cli", prompt: "" },
      };
      const events: RuntimeEvent[] = [];
      const sent: Array<{ id: number; model?: string; serviceTier?: string }> = [];
      const admitted = new Map<number, string>();
      const returnedTiers: Array<{ source: string; value: string }> = [];
      const catalogTiers: Array<{ model: string; tiers: string[]; defaultTier?: string }> = [];
      const methods = new Map<number, string>();
      const scanTier = (value: unknown, source: string): void => {
        if (!value || typeof value !== "object") return;
        for (const [key, field] of Object.entries(value)) {
          if (["serviceTier", "service_tier"].includes(key) && typeof field === "string")
            returnedTiers.push({ source, value: field });
          else if (field && typeof field === "object") scanTier(field, source);
        }
      };
      provider = createCodexAppServerProvider({
        instance: {
          id: "private-tier",
          kind: "codex-cli",
          hostId: "local",
          label: "Private tier",
          transport: "codex-app-server",
          enabled: true,
          config: { homePath, approvalPolicy: "never", sandbox: "read-only" },
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        lookupSession: () => input.session,
        spawnAppServer: (workspace, env, args) => {
          const binary = commandPath("codex");
          if (!binary) throw new Error("Installed Codex is required.");
          const process = (child = spawn(binary, args ?? ["app-server"], {
            cwd: workspace,
            env,
            stdio: ["pipe", "pipe", "pipe"],
          }));
          let outbound = "",
            inbound = "";
          const stdin = new Writable({
            write: (chunk, _encoding, done) => {
              outbound += String(chunk);
              let end: number;
              while ((end = outbound.indexOf("\n")) >= 0) {
                const frame = JSON.parse(outbound.slice(0, end));
                outbound = outbound.slice(end + 1);
                if (frame.id !== undefined && frame.method) methods.set(frame.id, frame.method);
                if (frame.method === "turn/start")
                  sent.push({
                    id: frame.id,
                    model: frame.params.model,
                    serviceTier: frame.params.serviceTier,
                  });
              }
              process.stdin.write(chunk, done);
            },
          });
          process.stdin.on("error", () => undefined);
          process.stdout.on("data", (chunk) => {
            inbound += String(chunk);
            let end: number;
            while ((end = inbound.indexOf("\n")) >= 0) {
              const frame = JSON.parse(inbound.slice(0, end));
              inbound = inbound.slice(end + 1);
              const method = methods.get(frame.id);
              if (method === "model/list")
                for (const model of frame.result?.data ?? [])
                  catalogTiers.push({
                    model: model.model ?? model.id,
                    tiers: (model.serviceTiers ?? []).map((tier: { id: string }) => tier.id),
                    defaultTier: model.defaultServiceTier,
                  });
              if (method === "turn/start" && typeof frame.result?.turn?.id === "string")
                admitted.set(frame.id, frame.result.turn.id);
              if (method === "turn/start" || frame.method?.startsWith("turn/"))
                scanTier(frame.result ?? frame.params, method ?? frame.method);
            }
          });
          return {
            stdin,
            stdout: process.stdout,
            stderr: process.stderr,
            on: process.on.bind(process),
            kill: process.kill.bind(process),
            pid: process.pid,
          };
        },
      });
      provider.onEvent((event) => events.push(event));
      binding = provider.startSession(input);
      const catalog = await provider.discoverCatalog(binding);
      expect(catalog.models.length).toBeGreaterThan(0);
      const preferred = catalog.models.find(
        (model) =>
          model.id === (catalog.currentModel ?? "gpt-6-astra") && model.serviceTiers?.length,
      );
      const model = preferred ?? catalog.models.find((entry) => entry.serviceTiers?.length);
      if (!model) {
        console.info(
          JSON.stringify({
            acceptance: "Codex service-tier catalog only",
            available: false,
            modelCount: catalog.models.length,
            advertised: catalogTiers,
            reason: "Native model/list advertised no service tier options; no turn was sent.",
          }),
        );
        expect(sent).toHaveLength(0);
        return;
      }
      const raw = catalogTiers.find((entry) => entry.model === model.id)!;
      expect(model.serviceTiers).toEqual(raw.tiers);
      const tier =
        model.serviceTiers!.find((entry) => ["standard", "default"].includes(entry)) ??
        (raw.defaultTier && model.serviceTiers!.includes(raw.defaultTier)
          ? raw.defaultTier
          : model.serviceTiers![0]!);
      await provider.sendStructuredTurn(binding, {
        text: "Reply exactly TIER OK. Do not use tools.",
        model: model.id,
        serviceTier: tier,
      });
      const deadline = Date.now() + 60_000;
      while (
        !events.some((event) => event.type === "turn_finished" && !event.parentThreadId) &&
        Date.now() < deadline
      )
        await Bun.sleep(50);
      const finished = events.find(
        (event): event is Extract<RuntimeEvent, { type: "turn_finished" }> =>
          event.type === "turn_finished" && !event.parentThreadId,
      );
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ model: model.id, serviceTier: tier });
      expect(admitted.get(sent[0]!.id)).toBeTruthy();
      expect(finished?.turnId).toBe(admitted.get(sent[0]!.id));
      expect(finished?.stopReason).toBe("completed");
      expect(
        events.some(
          (event) =>
            event.type === "message_chunk" &&
            event.role === "assistant" &&
            event.text.includes("TIER OK"),
        ),
      ).toBe(true);
      console.info(
        JSON.stringify({
          acceptance: "Codex native per-turn service tier",
          model: model.id,
          advertisedTiers: model.serviceTiers,
          selectedTier: tier,
          nativeThreadId: finished?.threadId,
          nativeTurnId: finished?.turnId,
          returnedTiers,
          confirmation: returnedTiers.length
            ? "native reported tier field; inspect values"
            : "native accepted requested tier and completed; response did not expose effective tier",
        }),
      );
    } finally {
      if (provider && binding) await provider.stopSession(binding);
      if (child && child.exitCode === null)
        await new Promise<void>((resolve) => child!.once("exit", () => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  },
  100_000,
);
