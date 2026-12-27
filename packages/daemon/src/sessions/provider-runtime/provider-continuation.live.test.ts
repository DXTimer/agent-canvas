import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, copyFileSync, chmodSync, rmSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  ProviderSessionBinding,
  RuntimeEvent,
  SessionRecord,
} from "@agent-canvas/shared";
import { commandPath } from "../../system/commands";
import { createCodexAppServerProvider } from "./codex-app-server/codex-app-server-provider";
import { createProviderService } from "./provider-service";
const live = process.env.AGENT_CANVAS_LIVE_CODEX_CONTINUATION === "1" ? test : test.skip;
live(
  "actual Codex continues one native thread across compatible private profile homes",
  async () => {
    const binary = commandPath("codex");
    if (!binary) throw new Error("Actual Codex executable required.");
    const authPath = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
    if (!existsSync(authPath)) throw new Error("Actual signed-in Codex auth.json required.");
    const root = mkdtempSync(join(tmpdir(), "canvas-native-continuation-"));
    const shared = join(root, "shared");
    mkdirSync(shared, { mode: 0o700 });
    const timestamp = new Date().toISOString();
    const events: RuntimeEvent[] = [];
    const record: SessionRecord = {
      id: "native-continuation-test",
      hostId: "local",
      contextId: "context",
      runtimeAdapter: "codex-cli",
      status: "created",
      title: "Controlled continuation",
      prompt: "",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const context: FilesystemContextRecord = {
      id: "context",
      hostId: "local",
      path: root,
      type: "arbitrary_directory",
      label: "Controlled temp",
      createdAt: timestamp,
      lastUsedAt: timestamp,
    };
    const instances = ["source", "target"].map((id): ProviderInstanceRecord => {
      const shadow = join(root, id);
      mkdirSync(shadow, { mode: 0o700 });
      copyFileSync(authPath, join(shadow, "auth.json"));
      chmodSync(join(shadow, "auth.json"), 0o600);
      return {
        id,
        hostId: "local",
        kind: "codex-cli",
        transport: "codex-app-server",
        enabled: true,
        label: id,
        config: {
          binaryPath: binary,
          homePath: shared,
          shadowHomePath: shadow,
          sandbox: "read-only",
          approvalPolicy: "never",
        },
        createdAt: timestamp,
        updatedAt: timestamp,
      };
    });
    let binding: ProviderSessionBinding | undefined;
    const providers = instances.map((instance) =>
      createCodexAppServerProvider({
        instance,
        lookupSession: () => record,
        updateAdapterSessionId: (_id, native) => {
          record.adapterSessionId = native;
        },
      }),
    );
    const service = createProviderService({
      defaultProvider: providers[0]!,
      providersByInstanceId: new Map(providers.map((provider) => [provider.instance.id, provider])),
      lookupProviderInstance: (id) => instances.find((instance) => instance.id === id),
      bindingStore: {
        load: () => [],
        save: (value) => {
          binding = value;
        },
        updateStatus: () => {},
        remove: () => {},
      },
      withContinuationLock: async (_session, action) => action(),
    });
    service.onEvent((event) => events.push(event));
    const waitTurn = async (count: number) => {
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        if (events.some((event) => event.type === "error" && event.fatal))
          throw new Error(
            "Actual Codex reported: " +
              events
                .filter((event) => event.type === "error")
                .map((event) => event.message)
                .join("; "),
          );
        if (
          events.filter(
            (event) => event.type === "turn_finished" && event.stopReason === "completed",
          ).length >= count
        )
          return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("Actual Codex turn timed out.");
    };
    try {
      const initial = service.start(record, context, {
        runtimeAdapter: "codex-cli",
        providerInstanceId: "source",
        prompt: "",
      });
      const catalog = await providers[0]!.discoverCatalog(initial);
      const model =
        process.env.CODEX_CONTINUATION_MODEL ?? catalog.currentModel ?? catalog.models[0]?.id;
      if (!model) throw new Error("Native Codex did not advertise a model.");
      await providers[0]!.sendStructuredTurn(initial, {
        model,
        text: "Remember the word POMELO for this conversation. Reply only: remembered. Do not use tools.",
      });
      await waitTurn(1);
      const nativeId = record.adapterSessionId;
      expect(nativeId).toBeTruthy();
      const continued = await service.resume(record, context, "target");
      expect(continued.providerInstanceId).toBe("target");
      expect(continued.adapterSessionId).toBe(nativeId);
      expect(binding?.providerInstanceId).toBe("target");
      const start = events.length;
      await service.providerFor(record).sendStructuredTurn!(continued, {
        model,
        text: "What word did I ask you to remember? Reply only that word. Do not use tools.",
      });
      await waitTurn(2);
      expect(
        events
          .slice(start)
          .some(
            (event) =>
              event.type === "message_chunk" &&
              event.role === "assistant" &&
              event.text.includes("POMELO"),
          ),
      ).toBe(true);
      console.log(
        `[actual harness acceptance] ${execFileSync(binary, ["--version"], { encoding: "utf8" }).trim()}; model=${model}; two private profiles/shared temporary history; original native thread retained and prior-turn recall passed`,
      );
    } finally {
      await service.stop(record);
      for (const provider of providers)
        await provider.stopSession({
          sessionId: record.id,
          providerInstanceId: provider.instance.id,
          status: "stopped",
        });
      await new Promise((resolve) => setTimeout(resolve, 250));
      rmSync(root, { recursive: true, force: true });
    }
  },
  150000,
);
