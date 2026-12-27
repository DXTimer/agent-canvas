import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  RuntimeEvent,
  SessionRecord,
  StartSessionInput,
} from "@agent-canvas/shared";
import { ProviderTurnNotSentError } from "@agent-canvas/shared";
import { createGraphManager } from "../../../canvas/graph-manager";
import { upsertHarnessOutputFromRuntimeEvent } from "../../../canvas/harness-outputs";
import { initializeDaemonDatabase } from "../../../db/schema";
import { commandPath } from "../../../system/commands";
import { createCodexAppServerProvider } from "./codex-app-server-provider";

/**
 * LIVE SMOKE TEST — spawns the real `codex app-server`, runs a full
 * initialize -> thread/start -> turn/start handshake with a trivial prompt, and
 * asserts the notification stream maps into canonical `RuntimeEvent`s.
 *
 * It is skip-with-clear-log when the `codex` binary is unavailable so CI without
 * codex stays green; where codex IS installed (as here) it runs for real.
 */

const codexBinary = process.env.CODEX_APP_SERVER_LIVE_BINARY ?? commandPath("codex");
const runLive = codexBinary ? test : test.skip;
if (!codexBinary) {
  console.warn("[codex-app-server live smoke] SKIPPED: `codex` not found on PATH.");
}

const now = () => new Date().toISOString();

function fixtures(): { input: StartSessionInput; instance: ProviderInstanceRecord } {
  const instance: ProviderInstanceRecord = {
    id: "codex-app-server",
    kind: "codex-cli",
    hostId: "local",
    label: "Codex (app-server)",
    transport: "codex-app-server",
    config: {
      ...(process.env.CODEX_APP_SERVER_LIVE_MODEL
        ? { model: process.env.CODEX_APP_SERVER_LIVE_MODEL }
        : {}),
    },
    enabled: true,
    createdAt: now(),
    updatedAt: now(),
  };
  const session: SessionRecord = {
    id: `live-${Date.now()}`,
    hostId: "local",
    contextId: "ctx-live",
    runtimeAdapter: "codex-cli",
    status: "created",
    title: "codex app-server live smoke",
    prompt: "Reply with exactly one word: pong",
    createdAt: now(),
    updatedAt: now(),
  };
  const context: FilesystemContextRecord = {
    id: "ctx-live",
    hostId: "local",
    path: process.cwd(),
    type: "repo_worktree",
    label: "worktree",
    createdAt: now(),
    lastUsedAt: now(),
  };
  return {
    instance,
    input: { session, context, request: { runtimeAdapter: "codex-cli", prompt: session.prompt } },
  };
}

function liveCanvas(sessionId: string) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const timestamp = now();
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "live-canvas",
    "Live provider acceptance",
    timestamp,
    timestamp,
  );
  const graph = createGraphManager(db);
  graph.createObject({
    id: "live-session-object",
    kind: "session",
    referencedRecordKind: "session",
    referencedRecordId: sessionId,
    createdBy: "live-acceptance",
    timestamp,
  });
  graph.createPresentation({
    id: "live-session-presentation",
    canvasId: "live-canvas",
    objectId: "live-session-object",
    kind: "card",
    x: 100,
    y: 100,
    width: 260,
    height: 132,
    createdBy: "live-acceptance",
    timestamp,
  });
  return db;
}

async function waitFor(
  events: RuntimeEvent[],
  predicate: (events: RuntimeEvent[]) => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate(events)) return true;
    if (events.some((event) => event.type === "error" && event.fatal)) {
      console.error(`[codex-app-server live] ${JSON.stringify(events, null, 2)}`);
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  console.error(`[codex-app-server live timeout] ${JSON.stringify(events, null, 2)}`);
  return predicate(events);
}

describe("CodexAppServerProvider (live)", () => {
  runLive(
    "real command approval resumes execution and writes the requested scratch file",
    async () => {
      const cwd = await mkdtemp(join(tmpdir(), "agent-canvas-codex-approval-"));
      const { instance, input } = fixtures();
      instance.config = {
        ...instance.config,
        approvalPolicy: "untrusted",
        sandbox: "read-only",
        // Personal AGENTS.md and developer instructions can request unrelated
        // commands before the write whose approval this fixture verifies.
        launchArgs: `-c project_doc_max_bytes=0 -c 'developer_instructions=""'`,
      };
      input.context.path = cwd;
      input.request.prompt = input.session.prompt =
        "Use your shell command tool to run exactly: printf codex-approval-ok > acceptance.txt . " +
        "The trailing period is punctuation, not part of the command. Request command approval " +
        "if needed; the client will approve it. Do not use any other tool to write the file. " +
        "Then reply with exactly: approval-complete";
      const events: RuntimeEvent[] = [];
      const provider = createCodexAppServerProvider({
        instance,
        lookupSession: () => input.session,
        now,
      });
      provider.onEvent((event) => {
        events.push(event);
        if (event.type !== "approval_request") return;
        const detail = event.detail as
          | {
              kind?: string;
              commandActions?: { type: string; path?: string }[];
            }
          | undefined;
        // Skill discovery can precede the requested write even when project
        // documents are disabled. Permit only those preliminary skill reads.
        if (
          detail?.kind === "command" &&
          detail.commandActions?.length &&
          detail.commandActions.every(
            (action) => action.type === "read" && action.path?.endsWith("/SKILL.md"),
          )
        )
          void provider.respondToApproval(binding, event.requestId, "allow").catch((error) => {
            events.push({ ...event, type: "error", fatal: true, message: String(error) });
          });
      });
      const binding = provider.startSession(input);
      try {
        expect(
          await waitFor(
            events,
            (all) =>
              all.some(
                (event) =>
                  event.type === "approval_request" && event.tool.includes("acceptance.txt"),
              ),
            80_000,
          ),
        ).toBe(true);
        const approval = events.find(
          (event): event is Extract<RuntimeEvent, { type: "approval_request" }> =>
            event.type === "approval_request" && event.tool.includes("acceptance.txt"),
        )!;
        expect(JSON.stringify(approval)).toContain("acceptance.txt");
        expect(await provider.respondToApproval(binding, approval.requestId, "allow")).toEqual({
          status: "accepted",
        });
        expect(
          await waitFor(
            events,
            (all) => all.some((event) => event.type === "turn_finished"),
            80_000,
          ),
        ).toBe(true);
        expect(await readFile(join(cwd, "acceptance.txt"), "utf8")).toBe("codex-approval-ok");
        expect(events.filter((event) => event.type === "error")).toEqual([]);
      } finally {
        await provider.stopSession(binding);
        await rm(cwd, { recursive: true, force: true });
      }
    },
    170_000,
  );

  runLive(
    "real app-server accepts validated launch args and the auto-review runtime policy",
    async () => {
      const { instance, input } = fixtures();
      instance.config = { ...instance.config, launchArgs: "--strict-config" };
      input.session.launchOptions = { runtimeMode: "auto" };
      input.request.launchOptions = input.session.launchOptions;
      const events: RuntimeEvent[] = [];
      const provider = createCodexAppServerProvider({
        instance,
        lookupSession: () => input.session,

        updateAdapterSessionId: () => undefined,
        now,
      });
      provider.onEvent((event) => events.push(event));
      const binding = provider.startSession(input);
      try {
        expect(
          await waitFor(
            events,
            (all) => all.some((event) => event.type === "turn_finished"),
            80_000,
          ),
        ).toBe(true);
        expect(events.some((event) => event.type === "error" && event.fatal)).toBe(false);
      } finally {
        await provider.stopSession(binding);
      }
    },
    90_000,
  );

  runLive(
    "real thread naming accepts Agent Canvas renames",
    async () => {
      const { instance, input } = fixtures();
      input.session.prompt = "";
      input.request.prompt = "";
      const events: RuntimeEvent[] = [];
      const provider = createCodexAppServerProvider({
        instance,
        lookupSession: () => input.session,

        updateAdapterSessionId: () => undefined,
        now,
      });
      provider.onEvent((event) => events.push(event));
      const binding = provider.startSession(input);
      try {
        await provider.renameSession(binding, `Agent Canvas rename acceptance ${Date.now()}`);
        expect(events.filter((event) => event.type === "error")).toEqual([]);
        expect(
          events.some((event) => event.type === "session_status" && event.status === "running"),
        ).toBe(true);
      } finally {
        await provider.stopSession(binding);
      }
    },
    30_000,
  );

  runLive(
    "promptless resume uses thread/resume without starting a turn",
    async () => {
      const { instance, input } = fixtures();
      input.session.prompt = "Reply with exactly: resume-seed";
      input.request.prompt = input.session.prompt;
      let threadId = "";
      const firstProvider = createCodexAppServerProvider({
        instance,
        lookupSession: () => input.session,

        updateAdapterSessionId: (_sessionId, nativeId) => {
          threadId = nativeId;
        },
        now,
      });
      const firstEvents: RuntimeEvent[] = [];
      firstProvider.onEvent((event) => firstEvents.push(event));
      const firstBinding = firstProvider.startSession(input);
      try {
        expect(
          await waitFor(
            firstEvents,
            (events) => Boolean(threadId) && events.some((event) => event.type === "turn_finished"),
            80_000,
          ),
        ).toBe(true);
      } finally {
        await firstProvider.stopSession(firstBinding);
      }

      const resumedSession = { ...input.session, adapterSessionId: threadId };
      const resumedEvents: RuntimeEvent[] = [];
      const resumedProvider = createCodexAppServerProvider({
        instance,
        lookupSession: () => resumedSession,

        updateAdapterSessionId: () => undefined,
        now,
      });
      resumedProvider.onEvent((event) => resumedEvents.push(event));
      const resumedBinding = resumedProvider.resumeSession({
        session: resumedSession,
        context: input.context,
      });
      try {
        const resumed = await waitFor(
          resumedEvents,
          (events) =>
            events.some((event) => event.type === "session_status" && event.status === "running"),
          10_000,
        );
        if (!resumed) {
          console.log(
            `[codex-app-server promptless resume] ${JSON.stringify(resumedEvents, null, 2)}`,
          );
        }
        expect(resumed).toBe(true);
        expect(resumedEvents.some((event) => event.type === "turn_started")).toBe(false);
      } finally {
        await resumedProvider.stopSession(resumedBinding);
      }
    },
    95_000,
  );

  runLive(
    "real turns support continuation, history, rollback, and interruption",
    async () => {
      const { instance, input } = fixtures();
      const events: RuntimeEvent[] = [];
      let capturedThreadId: string | undefined;
      let reportedModel: string | undefined;
      let modelProvider: string | undefined;

      const provider = createCodexAppServerProvider({
        instance,
        lookupSession: () => input.session,

        updateAdapterSessionId: (_sessionId, threadId) => {
          capturedThreadId = threadId;
        },
        updateRuntimeMetadata: (_sessionId, metadata) => {
          reportedModel = metadata.reportedModel;
          modelProvider = metadata.modelProvider;
        },
        now,
      });
      provider.onEvent((event) => events.push(event));

      const binding = provider.startSession(input);
      expect(binding.providerInstanceId).toBe("codex-app-server");

      try {
        const finished = await waitFor(
          events,
          (all) => all.some((e) => e.type === "turn_finished"),
          80_000,
        );
        expect(finished).toBe(true);

        const types = events.map((e) => e.type);
        // The native thread id was learned and persisted as the resume identity.
        expect(capturedThreadId).toBeTruthy();
        // Turn lifecycle mapped through.
        expect(types).toContain("turn_started");
        expect(types).toContain("turn_finished");
        // Every event is stamped with the codex kind + app-server instance.
        expect(events.every((e) => e.providerKind === "codex-cli")).toBe(true);
        expect(events.every((e) => e.providerInstanceId === "codex-app-server")).toBe(true);

        // The model's reply mapped to an assistant message_chunk.
        const assistant = events.filter(
          (e): e is Extract<RuntimeEvent, { type: "message_chunk" }> =>
            e.type === "message_chunk" && e.role === "assistant",
        );
        expect(assistant.length).toBeGreaterThan(0);
        expect(assistant.some((e) => e.text.trim().length > 0)).toBe(true);

        // Token usage is attributed to the model/provider reported by the real
        // app-server thread handshake.
        const usage = events.filter(
          (event): event is Extract<RuntimeEvent, { type: "usage" }> => event.type === "usage",
        );
        expect(usage.length).toBeGreaterThan(0);
        expect(reportedModel).toBeTruthy();
        expect(modelProvider).toBeTruthy();
        expect(usage.every((event) => event.usage.model === reportedModel)).toBe(true);
        expect(usage.every((event) => event.usage.metadata?.modelProvider === modelProvider)).toBe(
          true,
        );

        // Exercise the real adapter naming boundary. The await only resolves
        // after the actual Codex app-server accepts thread/name/set.
        await provider.renameSession(binding, `Agent Canvas live rename ${Date.now()}`);

        // Continue the same native thread, then verify persisted history and
        // rollback through actual RPCs rather than the local observed-event log.
        provider.sendTurn(binding, "Reply with exactly: continuation-pong");
        expect(
          await waitFor(
            events,
            (all) => all.filter((event) => event.type === "turn_finished").length === 2,
            80_000,
          ),
        ).toBe(true);
        const hasContinuation = (history: RuntimeEvent[]) =>
          history.some(
            (event) =>
              event.type === "message_chunk" &&
              event.role === "assistant" &&
              event.text.includes("continuation-pong"),
          );
        expect(hasContinuation(await provider.fetchThreadHistory(binding))).toBe(true);
        provider.rollbackThread(binding, "1");
        expect(
          await waitFor(
            events,
            (all) =>
              all.some(
                (event) => event.type === "notice" && event.text === "Rolled back 1 turn(s).",
              ),
            10_000,
          ),
        ).toBe(true);
        expect(hasContinuation(await provider.fetchThreadHistory(binding))).toBe(false);

        provider.sendTurn(binding, "Explain how a compiler works in detail.");
        expect(
          await waitFor(
            events,
            (all) => all.filter((event) => event.type === "turn_started").length === 3,
            10_000,
          ),
        ).toBe(true);
        provider.interruptTurn(binding);
        expect(
          await waitFor(
            events,
            (all) =>
              all.some(
                (event) => event.type === "turn_finished" && event.stopReason === "interrupted",
              ),
            10_000,
          ),
        ).toBe(true);
        expect(events.filter((event) => event.type === "error")).toEqual([]);

        console.log(
          `[codex-app-server live smoke] thread=${capturedThreadId} events=${types.join(",")}`,
        );
      } finally {
        await provider.stopSession(binding);
      }
    },
    190_000,
  );

  runLive(
    "real update_plan lifecycle preserves a Codex turn plan",
    async () => {
      const { instance, input } = fixtures();
      input.session.prompt =
        "Before answering, use your update_plan tool to create a two-step plan. The exact step texts must be 'Inspect harness plan semantics' and 'Report harness plan semantics'. Then reply with exactly: planned";
      input.request.prompt = input.session.prompt;
      const events: RuntimeEvent[] = [];
      const db = liveCanvas(input.session.id);
      const provider = createCodexAppServerProvider({
        instance,
        lookupSession: () => input.session,

        updateAdapterSessionId: () => undefined,
        now,
      });
      provider.onEvent((event) => {
        events.push(event);
        upsertHarnessOutputFromRuntimeEvent(db, event);
      });

      const binding = provider.startSession(input);
      try {
        const finished = await waitFor(
          events,
          (all) => all.some((event) => event.type === "turn_finished"),
          80_000,
        );
        expect(finished).toBe(true);
        const planEvents = events.filter(
          (event): event is Extract<RuntimeEvent, { type: "codex_turn_plan" }> =>
            event.type === "codex_turn_plan",
        );
        if (planEvents.length === 0) {
          console.error(`[codex-app-server live plan] ${JSON.stringify(events, null, 2)}`);
        }
        expect(planEvents.length).toBeGreaterThan(0);
        const latest = planEvents.at(-1)!;
        expect(latest.threadId).toBeTruthy();
        expect(latest.turnId).toBeTruthy();
        expect(latest.plan.map((step) => step.step)).toEqual([
          "Inspect harness plan semantics",
          "Report harness plan semantics",
        ]);
        expect(
          createGraphManager(db)
            .listObjects()
            .find((object) => object.referencedRecordKind === "codex.turn-plan@1"),
        ).toMatchObject({
          kind: "harness_output",
          referencedRecordId: latest.turnId,
          content: {
            harnessOutput: {
              schema: "codex.turn-plan@1",
              payload: {
                threadId: latest.threadId,
                turnId: latest.turnId,
                plan: latest.plan,
              },
            },
          },
        });
        console.log(
          `[codex-app-server live plan] turn=${latest.turnId} revisions=${planEvents.length} statuses=${latest.plan.map((step) => step.status).join(",")}`,
        );
      } finally {
        await provider.stopSession(binding);
        db.close();
      }
    },
    90_000,
  );
});

runLive(
  "real provider catalogs, structured turns, streamed identity, and compaction",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-canvas-native-protocol-"));
    const { instance, input } = fixtures();
    input.context.path = cwd;
    input.request.prompt = "";
    instance.config = { ...instance.config, sandbox: "read-only", approvalPolicy: "never" };
    const events: RuntimeEvent[] = [];
    const provider = createCodexAppServerProvider({ instance, lookupSession: () => input.session });
    provider.onEvent((event) => events.push(event));
    const workspaceCatalog = await provider.discoverWorkspaceCatalog(input.context);
    expect(workspaceCatalog.models.length).toBeGreaterThan(0);
    const binding = provider.startSession(input);
    try {
      const catalog = await provider.discoverCatalog(binding);
      expect(catalog.models.length).toBeGreaterThan(0);
      const model =
        process.env.CODEX_APP_SERVER_LIVE_MODEL ??
        catalog.models.find((entry) => entry.id === catalog.currentModel)?.id ??
        catalog.models[0]!.id;
      await provider.sendStructuredTurn(binding, {
        text: "Reply exactly: native-stream-ok",
        model,
      });
      expect(
        await waitFor(events, (all) => all.some((e) => e.type === "turn_finished"), 90_000),
      ).toBe(true);
      const deltas = events.filter(
        (e) => e.type === "message_chunk" && e.role === "assistant" && e.contentMode === "delta",
      );
      const snapshots = events.filter(
        (e) => e.type === "message_chunk" && e.role === "assistant" && e.contentMode === "snapshot",
      );
      expect(deltas.length).toBeGreaterThan(0);
      expect(
        snapshots.some((snapshot) =>
          deltas.some(
            (delta) => delta.itemId === snapshot.itemId && delta.streamId === snapshot.streamId,
          ),
        ),
      ).toBe(true);
      expect(events.every((event) => !!event.eventId)).toBe(true);
      await provider.sendStructuredTurn(binding, {
        text: "Reply exactly: second-native-turn-ok",
        model,
      });
      expect(
        await waitFor(
          events,
          (all) => all.filter((e) => e.type === "turn_finished").length >= 2,
          90_000,
        ),
      ).toBe(true);
      expect(
        new Set(
          events
            .filter((event) => event.type === "message_chunk" && event.role === "user")
            .map((event) => `${event.turnId}:${event.itemId}:${event.streamId}`),
        ).size,
      ).toBe(2);
      const retained = await provider.rewind(binding, 1);
      const started = events.filter((event) => event.type === "turn_started");
      expect(retained.retainedTurnIds).toContain(started[0]!.turnId!);
      expect(retained.retainedTurnIds).not.toContain(started.at(-1)!.turnId!);
      expect(catalog.metadata?.account).toBeDefined();
      expect(catalog.metadata?.rateLimits).toBeDefined();
      await provider.compact(binding);
      expect(events.filter((e) => e.type === "error")).toEqual([]);
      console.log(
        `[native provider acceptance] codex app-server; models=${catalog.models.length}; skills=${catalog.skills.length}; deltas=${deltas.length}; snapshots=${snapshots.length}; two native turns, native rewind retaining first turn, account/limits and native compaction completed`,
      );
    } finally {
      await provider.stopSession(binding);
      await rm(cwd, { recursive: true, force: true });
    }
  },
  210_000,
);

runLive(
  "real Codex reads a host-local generic attachment",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "canvas-codex-attachment-"));
    const { instance, input } = fixtures();
    input.context.path = cwd;
    input.request.prompt = "";
    instance.config = { ...instance.config, sandbox: "read-only", approvalPolicy: "never" };
    const file = join(cwd, "attachment.txt");
    await writeFile(file, "canvas-native-attachment-verified-7a21");
    const events: RuntimeEvent[] = [];
    const provider = createCodexAppServerProvider({ instance, lookupSession: () => input.session });
    provider.onEvent((e) => events.push(e));
    const binding = provider.startSession(input);
    try {
      await provider.sendStructuredTurn(binding, {
        text: "Read the attached file and reply only with its verification phrase. Do not modify files.",
        attachments: [
          { type: "resource", path: file, name: "attachment.txt", mimeType: "text/plain" },
        ],
      });
      expect(
        await waitFor(events, (all) => all.some((e) => e.type === "turn_finished"), 90_000),
      ).toBe(true);
      expect(
        events.some(
          (e) =>
            e.type === "message_chunk" &&
            e.role === "assistant" &&
            e.text.includes("canvas-native-attachment-verified-7a21"),
        ),
      ).toBe(true);
      expect(events.filter((e) => e.type === "error")).toEqual([]);
      console.info(
        "[native provider acceptance] Codex generic local attachment read from disk and verification phrase returned.",
      );
    } finally {
      await provider.stopSession(binding);
      await rm(cwd, { recursive: true, force: true });
    }
  },
  120_000,
);

(process.env.AGENT_CANVAS_LIVE_CODEX_RECOVERY === "1" ? runLive : test.skip)(
  "real Codex abrupt native-process loss reconciles the exact prior turn",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "canvas-codex-recovery-"));
    const { input, instance } = fixtures();
    input.context.path = cwd;
    input.request.prompt = "";
    input.session.prompt = "";
    instance.config = { ...instance.config, sandbox: "read-only", approvalPolicy: "never" };
    let child: ChildProcessWithoutNullStreams | undefined;
    const events: RuntimeEvent[] = [];
    const first = createCodexAppServerProvider({
      instance,
      lookupSession: () => input.session,
      updateAdapterSessionId: (_id, nativeId) => {
        input.session.adapterSessionId = nativeId;
      },
      spawnAppServer: (path, env, args) => {
        child = spawn(codexBinary!, args ?? ["app-server"], {
          cwd: path,
          env,
          stdio: ["pipe", "pipe", "pipe"],
        });
        return child;
      },
    });
    first.onEvent((event) => events.push(event));
    const binding = first.startSession(input);
    let resumed: ReturnType<typeof createCodexAppServerProvider> | undefined;
    let resumedBinding: typeof binding | undefined;
    try {
      await first.sendStructuredTurn(binding, {
        text: "Run the terminal command sleep 20, then reply only recovery-finished. Do not edit any files.",
      });
      expect(
        await waitFor(
          events,
          (all) =>
            all.some((event) => event.type === "tool_call" && event.status === "in_progress"),
          45_000,
        ),
      ).toBe(true);
      const started = events.find(
        (event) => event.type === "turn_started" && !event.parentThreadId,
      );
      if (!started?.turnId) throw new Error("Missing actual native turn");
      expect(events.some((event) => event.type === "turn_finished")).toBe(false);
      child!.kill("SIGKILL");
      await new Promise<void>((resolve) => child!.once("exit", () => resolve()));
      resumed = createCodexAppServerProvider({ instance, lookupSession: () => input.session });
      resumedBinding = resumed.resumeSession({ session: input.session, context: input.context });
      let result = await resumed.reconcileNativeTurn(resumedBinding, started.turnId);
      console.info(
        `[native provider acceptance] Codex abrupt-loss exact turn state=${result.state}`,
      );
      if (result.state === "active") {
        await resumed.interruptTurn(resumedBinding, started.turnId);
        for (let attempt = 0; attempt < 20 && result.state === "active"; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          result = await resumed.reconcileNativeTurn(resumedBinding, started.turnId);
        }
      }
      expect(["interrupted", "failed", "completed"]).toContain(result.state);
      if (!("turnId" in result))
        throw new Error(`Native turn not reconciled: ${JSON.stringify(result)}`);
      expect(result.turnId).toBe(started.turnId);
      expect(result.threadId).toBe(input.session.adapterSessionId!);
      expect(typeof result.assistantTextSnapshot).toBe("string");
      const followup: RuntimeEvent[] = [];
      resumed.onEvent((event) => followup.push(event));
      await resumed.sendStructuredTurn(resumedBinding, {
        text: "Reply exactly recovery-resumed-ok. Do not use tools.",
      });
      expect(
        await waitFor(
          followup,
          (all) => all.some((event) => event.type === "turn_finished"),
          45_000,
        ),
      ).toBe(true);
      expect(
        followup.some(
          (event) =>
            event.type === "message_chunk" &&
            event.role === "assistant" &&
            event.text.includes("recovery-resumed-ok"),
        ),
      ).toBe(true);
    } finally {
      await first.stopSession(binding);
      if (resumed && resumedBinding) await resumed.stopSession(resumedBinding);
      await rm(cwd, { recursive: true, force: true });
    }
  },
  100_000,
);

runLive(
  "real Codex handshake failure is definitely unsent and preserves the saved native identity",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "canvas-codex-handshake-fault-"));
    const { input, instance } = fixtures();
    input.context.path = process.cwd();
    instance.config = {
      ...instance.config,
      homePath: join(cwd, "codex-home"),
      launchArgs: "--maestro-acceptance-invalid-option",
    };
    input.session.adapterSessionId = "00000000-0000-7000-8000-000000000001";
    input.request.prompt = "";
    input.session.prompt = "";
    let rebound = false;
    const events: RuntimeEvent[] = [];
    const provider = createCodexAppServerProvider({
      instance,
      clientVersion: "1.0.0",
      codexBinaryPath: codexBinary,
      lookupSession: () => input.session,
      updateAdapterSessionId: () => {
        rebound = true;
      },
    });
    provider.onEvent((event) => events.push(event));
    const binding = provider.startSession(input);
    try {
      let failure: unknown;
      try {
        await provider.sendStructuredTurn(binding, {
          text: "Do not deliver this initialization-fault probe",
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(ProviderTurnNotSentError);
      expect((failure as Error).message).toContain("initialize");
      expect(events.some((event) => event.type === "turn_started")).toBe(false);
      expect(rebound).toBe(false);
      expect(input.session.adapterSessionId).toBe("00000000-0000-7000-8000-000000000001");
      console.info(
        `[handshake-failure acceptance] real binary=${codexBinary}; savedNativeId=${input.session.adapterSessionId}; definitelyUnsent=true; replacementCreated=false; error=${(failure as Error).message}`,
      );
    } finally {
      await provider.stopSession(binding);
      await rm(cwd, { recursive: true, force: true });
    }
  },
  30_000,
);
