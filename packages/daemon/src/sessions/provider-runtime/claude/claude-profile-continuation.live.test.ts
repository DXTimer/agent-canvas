import { getSessionMessages, query as nativeQuery } from "@anthropic-ai/claude-agent-sdk";
import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  RuntimeEvent,
  SessionRecord,
} from "@agent-canvas/shared";
import { createClaudeSdkProvider, type SdkQueryFn } from "../claude-sdk/claude-sdk-provider";
import { createProviderService } from "../provider-service";
import { prepareClaudeRuntime } from "./claude-runtime-context";

test.skipIf(process.env.AGENT_CANVAS_LIVE_CLAUDE_CONTINUATION !== "1")(
  "real Claude SDK continues the same native conversation across compatible profiles",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "claude-profile-continuation-live-"));
    const at = new Date().toISOString();
    const nonce = `RECALL-${crypto.randomUUID()}`;
    const session: SessionRecord = {
      id: crypto.randomUUID(),
      hostId: "local",
      contextId: "live",
      runtimeAdapter: "claude-code",
      status: "created",
      title: "Claude profile continuation acceptance",
      prompt: `Remember this exact marker: ${nonce}. Reply only READY. Do not use tools.`,
      launchOptions: { runtimeMode: "approval-required", model: "haiku" },
      createdAt: at,
      updatedAt: at,
    };
    const context: FilesystemContextRecord = {
      id: "live",
      hostId: "local",
      path: cwd,
      type: "arbitrary_directory",
      label: "Disposable continuation acceptance",
      createdAt: at,
      lastUsedAt: at,
    };
    const profile = (id: string): ProviderInstanceRecord => ({
      id,
      hostId: "local",
      kind: "claude-code",
      transport: "claude-sdk",
      label: id,
      enabled: true,
      config: {
        authMode: id === "source" ? "subscription" : "configured",
        command: process.env.CLAUDE_CONTINUATION_EXECUTABLE ?? Bun.which("claude") ?? "claude",
      },
      createdAt: at,
      updatedAt: at,
    });
    const instances = [profile("source"), profile("target")];
    const events: RuntimeEvent[] = [];
    const nativeFrames: Array<{
      profile: string;
      nativeId: string;
      kind: string;
      zeroInference?: boolean;
      subtype?: string;
      isError?: boolean;
      usage?: unknown;
      modelUsageKeys?: string[];
    }> = [];
    const waiters = new Set<() => void>();
    const waitFor = (predicate: () => boolean) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(Error("Real Claude continuation observation timed out."));
        }, 80_000);
        const check = () => {
          const fatal = events.find((e) => e.type === "error" && e.fatal);
          if (fatal) {
            clearTimeout(timer);
            waiters.delete(check);
            reject(Error("Real Claude reported a fatal error."));
          } else if (predicate()) {
            clearTimeout(timer);
            waiters.delete(check);
            resolve();
          }
        };
        waiters.add(check);
        check();
      });
    const providers = instances.map((instance) => {
      const runQuery: SdkQueryFn = ({ prompt, options }) => {
        // Real SDK and native subprocess; disable unrelated project tools/hooks for
        // this disposable acceptance conversation, without replacing native frames.
        const q = nativeQuery({
          prompt,
          options: {
            ...options,
            settingSources: [],
            tools: [],
            strictMcpConfig: true,
            settings: { disableAllHooks: true },
          },
        });
        return new Proxy(q, {
          get(target, key) {
            if (key === Symbol.asyncIterator)
              return async function* () {
                for await (const m of target) {
                  if ((m.type === "system" && m.subtype === "init") || m.type === "result")
                    nativeFrames.push({
                      profile: instance.id,
                      nativeId: m.session_id,
                      kind: m.type === "result" ? "result" : "init",
                      ...(m.type === "result"
                        ? {
                            zeroInference:
                              m.usage.input_tokens === 0 &&
                              m.usage.output_tokens === 0 &&
                              m.usage.cache_creation_input_tokens === 0 &&
                              m.usage.cache_read_input_tokens === 0,
                            subtype: m.subtype,
                            isError: m.is_error,
                            usage: m.usage,
                            modelUsageKeys: Object.keys(m.modelUsage ?? {}),
                          }
                        : {}),
                    });
                  yield m;
                }
              };
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      };
      return createClaudeSdkProvider({
        instance,
        localHostId: "local",
        lookupSession: () => session,
        lookupBinding: (id) => service.getBinding(id),
        runQuery,
        updateAdapterSessionId: (_id, nativeId) => {
          session.adapterSessionId = nativeId;
          const binding = service.getBinding(session.id);
          if (binding)
            service.persistRuntimeBinding({
              ...binding,
              adapterSessionId: nativeId,
              resumeCursor: nativeId,
            });
        },
        persistBinding: (binding, expected) => service.persistRuntimeBinding(binding, expected),
      });
    });
    const service = createProviderService({
      defaultProvider: providers[0]!,
      providersByInstanceId: new Map(providers.map((p) => [p.instance.id, p])),
      lookupProviderInstance: (id) => instances.find((p) => p.id === id),
      getCurrentSession: () => session,
      resolveClaudeContinuationIdentity: (instance, _session, context) =>
        prepareClaudeRuntime({ instance, cwd: context.path, localHostId: "local" }).identity,
      withContinuationLock: async (_session, action) => action(),
    });
    service.onEvent((event) => {
      events.push(event);
      if (event.type === "session_status") session.status = event.status;
      for (const wake of waiters) wake();
    });
    try {
      service.start(session, context, {
        runtimeAdapter: "claude-code",
        providerInstanceId: "source",
        prompt: session.prompt,
      });
      await waitFor(() => events.filter((e) => e.type === "turn_finished").length === 1);
      expect(events.filter((e) => e.type === "error")).toEqual([]);
      const originalId = session.adapterSessionId!;
      expect(originalId).toBeTruthy();
      const historyBefore = (await getSessionMessages(originalId, { dir: cwd })).length;
      const before = events.length;
      const result = await service.continueProfile(session, context, {
        providerInstanceId: "target",
        expectedProviderInstanceId: "source",
        expectedAdapterSessionId: originalId,
      });
      expect(result.adapterSessionId).toBe(originalId);
      expect(result.providerInstanceId).toBe("target");
      expect(
        service.getBinding(session.id)?.runtimePayload?.claudeRuntime?.profile.instanceId,
      ).toBe("target");
      expect(
        events
          .slice(before)
          .some(
            (e) =>
              e.type === "turn_started" || e.type === "turn_finished" || e.type === "message_chunk",
          ),
      ).toBe(false);
      expect(
        nativeFrames.some(
          (f) =>
            f.profile === "target" &&
            f.kind === "result" &&
            f.zeroInference &&
            f.nativeId === originalId,
        ),
      ).toBe(true);
      const historyAfter = (await getSessionMessages(originalId, { dir: cwd })).length;
      expect(historyBefore).toBeGreaterThan(0);
      expect(historyAfter).toBe(historyBefore);
      const replyStart = events.length;
      await service.providerFor(session).sendStructuredTurn!(result, {
        text: "What exact marker did I ask you to remember? Reply with only that marker. Do not use tools.",
      });
      await waitFor(() => events.filter((e) => e.type === "turn_finished").length === 2);
      const answer = events
        .slice(replyStart)
        .filter((e) => e.type === "message_chunk" && e.role === "assistant")
        .map((e) => (e.type === "message_chunk" ? e.text : ""))
        .join("");
      expect(answer).toContain(nonce);
      expect(session.adapterSessionId).toBe(originalId);
      const evidence = {
        at: new Date().toISOString(),
        cwd,
        nativeSessionId: originalId,
        transports: ["claude-sdk", "claude-sdk"],
        nativeFrames,
        retainedIdentity: true,
        priorTurnRecall: true,
        historyMessages: { beforeReadiness: historyBefore, afterReadiness: historyAfter },
        profileBinding: service.getBinding(session.id),
        scope:
          "Actual production provider service and SDK adapters; fixture session and in-memory binding port. Idle-lock failure cases are contract-tested separately.",
      };
      await writeFile(
        process.env.CLAUDE_CONTINUATION_EVIDENCE ??
          "/tmp/agent-canvas-claude-continuation-live.json",
        JSON.stringify(evidence, null, 2),
      );
      console.info(
        `[actual Claude SDK continuation] nativeSession=${originalId} priorTurnRecall=true zeroInferenceReadiness=true`,
      );
    } catch (error) {
      await writeFile(
        "/tmp/agent-canvas-claude-continuation-live-failure.json",
        JSON.stringify(nativeFrames, null, 2),
      );
      throw error;
    } finally {
      await service.stop(session);
      for (const provider of providers)
        await provider.stopSession({
          sessionId: session.id,
          providerInstanceId: provider.instance.id,
          status: "stopped",
        });
    }
  },
  180_000,
);
