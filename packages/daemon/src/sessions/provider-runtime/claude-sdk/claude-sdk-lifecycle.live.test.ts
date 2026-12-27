import { query as nativeQuery } from "@anthropic-ai/claude-agent-sdk";
import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  RuntimeEvent,
  SessionRecord,
} from "@agent-canvas/shared";
import { createClaudeSdkProvider } from "./claude-sdk-provider";

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 80_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Claude live lifecycle observation timed out.");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test.skipIf(process.env.AGENT_CANVAS_LIVE_PROVIDER_ACCEPTANCE !== "1")(
  "real Claude approval, native resume and interruption preserve the SDK session",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-canvas-claude-lifecycle-"));
    const timestamp = new Date().toISOString();
    const nonce = `SDK-${crypto.randomUUID()}`;
    const session: SessionRecord = {
      id: crypto.randomUUID(),
      contextId: "claude-lifecycle",
      hostId: "local",
      runtimeAdapter: "claude-code",
      title: "Claude lifecycle live",
      prompt: `Remember ${nonce}. Use Bash and printf to write exactly ${nonce}, without a trailing newline, into approval-proof.txt in the working directory. Then reply with exactly APPROVAL_OK.`,
      status: "created",
      launchOptions: { runtimeMode: "approval-required", model: "haiku" },
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const context: FilesystemContextRecord = {
      id: session.contextId,
      hostId: "local",
      path: cwd,
      type: "repo_worktree",
      label: "Disposable live acceptance",
      createdAt: timestamp,
      lastUsedAt: timestamp,
    };
    const instance: ProviderInstanceRecord = {
      id: "claude-lifecycle-sdk",
      kind: "claude-code",
      hostId: "local",
      transport: "claude-sdk",
      label: "Claude SDK live",
      config: {},
      enabled: true,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const events: RuntimeEvent[] = [];
    let nativeInterruptAcks = 0;
    let approveFurtherRequests = false;
    const approvalResults: string[] = [];
    const createProvider = () => {
      const provider = createClaudeSdkProvider({
        instance,
        lookupSession: () => session,
        updateAdapterSessionId: (_id, nativeId) => {
          session.adapterSessionId = nativeId;
        },

        // Observe the real SDK interrupt RPC completing; no result or event is synthesized.
        runQuery: (input) => {
          const query = nativeQuery({
            ...input,
            options: {
              ...input.options,
              settingSources: [],
              settings: { permissions: { ask: ["Bash"] } },
              tools: ["Bash"],
              strictMcpConfig: true,
            },
          });
          const interrupt = query.interrupt.bind(query);
          query.interrupt = async () => {
            await interrupt();
            nativeInterruptAcks++;
          };
          return query;
        },
      });
      provider.onEvent((event) => {
        events.push(event);
        if (event.type === "session_status") session.status = event.status;
        if (approveFurtherRequests && event.type === "approval_request") {
          // The disposable Bash-only fixture can request more than one approval.
          approvalResults.push(
            provider.respondToApproval(binding, event.requestId, "allow").status,
          );
        }
      });
      return provider;
    };
    let provider = createProvider();
    let binding = provider.startSession({
      session,
      context,
      request: {
        runtimeAdapter: "claude-code",
        prompt: session.prompt,
        launchOptions: session.launchOptions,
      },
    });
    try {
      await waitFor(() => events.some((event) => event.type === "approval_request"));
      const approval = events.find((event) => event.type === "approval_request");
      if (!approval || approval.type !== "approval_request")
        throw new Error("Missing native approval.");
      expect(approval.tool).toBe("Bash");
      approveFurtherRequests = true;
      expect(await provider.respondToApproval(binding, approval.requestId, "allow")).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => events.some((event) => event.type === "turn_finished"));
      expect(await readFile(join(cwd, "approval-proof.txt"), "utf8")).toBe(nonce);
      const nativeId = session.adapterSessionId;
      expect(nativeId).toBeTruthy();
      await provider.stopSession(binding);
      provider = createProvider();
      events.length = 0;
      binding = provider.resumeSession({ session, context });
      await provider.discoverCatalog(binding);
      expect(events.some((event) => event.type === "turn_started")).toBe(false);
      await provider.sendStructuredTurn(binding, {
        text: "Reply with only the SDK- nonce I asked you to remember.",
      });
      await waitFor(() => events.some((event) => event.type === "turn_finished"));
      expect(session.adapterSessionId).toBe(nativeId);
      expect(
        events.some(
          (event) =>
            event.type === "message_chunk" &&
            event.role === "assistant" &&
            event.text.includes(nonce),
        ),
      ).toBe(true);
      events.length = 0;
      await provider.sendStructuredTurn(binding, {
        text: "Use one Bash command to write STARTED into interruption-started.txt, then run sleep 30, then write INTERRUPT_FAILED into interruption-proof.txt. Wait for the command to complete.",
      });
      await waitFor(() => events.some((event) => event.type === "approval_request"));
      await waitFor(async () =>
        (await readFile(join(cwd, "interruption-started.txt"), "utf8").catch(() => "")).includes(
          "STARTED",
        ),
      );
      const turn = events.find((event) => event.type === "turn_started");
      provider.interruptTurn(binding, turn?.turnId);
      await waitFor(() => nativeInterruptAcks === 1, 10_000);
      await waitFor(() => events.some((event) => event.type === "turn_finished"), 20_000);
      expect(
        await readFile(join(cwd, "interruption-proof.txt"), "utf8").catch(() => undefined),
      ).toBeUndefined();
      expect(events.some((event) => event.type === "error" && event.fatal)).toBe(false);
      expect(approvalResults.length).toBeGreaterThan(0);
      expect(approvalResults.every((status) => status === "accepted")).toBe(true);
      console.info(
        `[claude lifecycle live] nativeSession=${nativeId}; approval accepted, promptless resume, prior-turn recall, real interrupt RPC acknowledged`,
      );
    } finally {
      await provider.stopSession(binding);
      await rm(cwd, { recursive: true, force: true });
    }
  },
  200_000,
);
