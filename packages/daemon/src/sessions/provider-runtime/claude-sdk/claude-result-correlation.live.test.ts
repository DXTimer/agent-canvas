import { expect, test } from "bun:test";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderInstanceRecord, RuntimeEvent, SessionRecord } from "@agent-canvas/shared";
import { PortableClaudeSessionStore } from "../../claude-relocation-session-store";
import { createClaudeSdkProvider } from "./claude-sdk-provider";
import type { ClaudeResultCorrelation } from "./claude-result-correlation";

const live = process.env.AGENT_CANVAS_LIVE_CLAUDE_CORRELATION === "1" ? test : test.skip;
live(
  "actual streaming SDK result reports native input UUID correlation",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "canvas-claude-correlation-"));
    const timestamp = new Date().toISOString();
    const session: SessionRecord = {
      id: crypto.randomUUID(),
      hostId: "local",
      contextId: "correlation-proof",
      runtimeAdapter: "claude-code",
      status: "created",
      title: "Disposable correlation",
      prompt: "",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const instance: ProviderInstanceRecord = {
      id: "claude-correlation-proof",
      kind: "claude-code",
      hostId: "local",
      label: "Disposable Claude",
      transport: "claude-sdk",
      enabled: true,
      config: { settings: { disableAllHooks: true } },
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const events: RuntimeEvent[] = [];
    const store = new PortableClaudeSessionStore();
    let nativeVersion: string | undefined;
    const provider = createClaudeSdkProvider({
      instance,
      lookupSession: () => session,
      sessionStoreFor: () => store,
      updateAdapterSessionId: (_id, nativeId) => {
        session.adapterSessionId = nativeId;
      },

      runQuery: ({ prompt, options }) => {
        const native = query({
          prompt,
          options: { ...options, settingSources: [], settings: { disableAllHooks: true } },
        });
        const next = native.next.bind(native);
        native.next = async (...args) => {
          const result = await next(...args);
          if (!result.done && result.value.type === "system" && result.value.subtype === "init")
            nativeVersion = result.value.claude_code_version;
          return result;
        };
        return native;
      },
    });
    provider.onEvent((event) => events.push(event));
    const binding = provider.startSession({
      session,
      context: {
        id: session.contextId,
        hostId: "local",
        path: cwd,
        type: "arbitrary_directory",
        label: "Disposable",
        createdAt: timestamp,
        lastUsedAt: timestamp,
      },
      request: { runtimeAdapter: "claude-code", prompt: "" },
    });
    try {
      await provider.sendStructuredTurn(binding, {
        text: "Reply exactly NATIVE-CORRELATION-READY. Do not use tools.",
      });
      const started = events.find((event) => event.type === "turn_started");
      expect(started?.turnId).toBeTruthy();
      if (!started?.turnId) throw new Error("Native input did not establish a local turn UUID.");
      const deadline = Date.now() + 75_000;
      while (!events.some((event) => event.type === "turn_finished") && Date.now() < deadline) {
        const error = events.find((event) => event.type === "error");
        if (error?.type === "error") throw new Error(error.message.slice(0, 500));
        await Bun.sleep(50);
      }
      const completed = events.find((event) => event.type === "turn_finished");
      expect(completed?.turnId).toBe(started?.turnId);
      expect(
        events.some(
          (event) =>
            event.type === "message_chunk" && event.text.includes("NATIVE-CORRELATION-READY"),
        ),
      ).toBe(true);
      const catalog = await provider.discoverCatalog(binding);
      const diagnostics = catalog.metadata?.protocolDiagnostics as {
        lastResultCorrelation?: ClaudeResultCorrelation & {
          nativeResultId?: string;
          observedAt: string;
        };
      };
      const observed = diagnostics.lastResultCorrelation;
      expect(observed).toBeDefined();
      if (!observed) throw new Error("Native result correlation diagnostics are unavailable.");
      expect(["matched", "absent"]).toContain(observed?.status);
      if (observed?.status === "matched")
        expect(observed.userMessageUuids ?? [observed.userMessageUuid]).toContain(started.turnId);
      const evidence = {
        observedAt: new Date().toISOString(),
        sdkVersion: "0.3.276",
        nativeVersion,
        boundary:
          "actual SDK streaming query through production Claude adapter; private in-memory native session store and per-query disabled hooks",
        sessionId: session.id,
        nativeSessionId: session.adapterSessionId,
        turnId: started?.turnId,
        correlation: observed,
        limitation:
          observed?.status === "absent"
            ? "Native correlation fields absent; explicit matching remains contract-tested only."
            : "One native matching result observed; stale/malformed native results covered by contract tests, not induced in this query.",
      };
      await writeFile(
        "/tmp/agent-canvas-claude-result-correlation-evidence.json",
        JSON.stringify(evidence, null, 2),
      );
      console.log(JSON.stringify(evidence));
    } finally {
      await provider.stopSession(binding);
      await Bun.sleep(200);
      await rm(cwd, { recursive: true, force: true });
    }
  },
  90_000,
);
