import { query } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderRuntime, RuntimeEvent, SessionRecord } from "@agent-canvas/shared";
import type { SessionLibraryOverlayRuntime } from "../../packages/daemon/src/sessions/session-library-overlay";
import { createClaudeSdkProvider } from "../../packages/daemon/src/sessions/provider-runtime/claude-sdk/claude-sdk-provider";
import { createCodexAppServerProvider } from "../../packages/daemon/src/sessions/provider-runtime/codex-app-server/codex-app-server-provider";

/** Acceptance scripts use the production adapter, environment, and overlay boundaries. */
export async function runStructuredHarness(input: {
  harness: "claude" | "codex";
  binary: string;
  session: SessionRecord;
  cwd: string;
  env: NodeJS.ProcessEnv;
  overlay: SessionLibraryOverlayRuntime;
  timeoutMs?: number;
}): Promise<string> {
  const transport = input.harness === "claude" ? "claude-sdk" : "codex-app-server";
  const instance = {
    id: transport,
    kind: input.session.runtimeAdapter,
    hostId: input.session.hostId,
    label: transport,
    transport,
    enabled: true,
    config: { env: input.env },
    createdAt: input.session.createdAt,
    updatedAt: input.session.updatedAt,
  } as const;
  const deps = {
    instance,
    lookupSession: () => input.session,
    libraryOverlayFor: () => input.overlay,
    updateAdapterSessionId: (_id: string, nativeId: string) => {
      input.session.adapterSessionId = nativeId;
    },
  };
  const provider: ProviderRuntime =
    input.harness === "claude"
      ? createClaudeSdkProvider({
          ...deps,
          ...(input.binary !== "claude"
            ? {
                runQuery: (request: Parameters<typeof query>[0]) =>
                  query({
                    ...request,
                    options: { ...request.options, pathToClaudeCodeExecutable: input.binary },
                  }),
              }
            : {}),
        })
      : createCodexAppServerProvider({ ...deps, codexBinaryPath: input.binary });
  const events: RuntimeEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let binding: ReturnType<ProviderRuntime["startSession"]> | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${transport} acceptance timed out.`)),
        input.timeoutMs ?? 180_000,
      );
      provider.onEvent((event) => {
        events.push(event);
        if (event.type === "error" && event.fatal) reject(new Error(event.message));
        if (event.type === "turn_finished") {
          if (event.stopReason && /failed|error|cancel|interrupt/.test(event.stopReason))
            reject(new Error(`${transport} turn failed: ${event.stopReason}`));
          else resolve(events.map((value) => JSON.stringify(value)).join("\n"));
        }
        if (event.type === "approval_request" && binding)
          Promise.resolve(provider.respondToApproval(binding, event.requestId, "allow")).catch(
            reject,
          );
      });
      binding = provider.startSession({
        session: input.session,
        context: {
          id: input.session.contextId,
          hostId: input.session.hostId,
          path: input.cwd,
          type: "repo_worktree",
          label: "Acceptance",
          createdAt: instance.createdAt,
          lastUsedAt: instance.createdAt,
        },
        request: {
          runtimeAdapter: instance.kind,
          providerInstanceId: instance.id,
          prompt: "",
          launchOptions: input.session.launchOptions,
        },
      });
      void (async () => {
        const catalog = await provider.discoverCatalog?.(binding!);
        const model =
          input.session.launchOptions?.model ??
          catalog?.models.find((entry) => entry.id === catalog.currentModel)?.id ??
          catalog?.models[0]?.id;
        if (provider.sendStructuredTurn)
          await provider.sendStructuredTurn(binding!, {
            text: input.session.prompt,
            ...(model ? { model } : {}),
          });
        else await provider.sendTurn(binding!, input.session.prompt);
      })().catch(reject);
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (binding) provider.stopSession(binding);
  }
}
