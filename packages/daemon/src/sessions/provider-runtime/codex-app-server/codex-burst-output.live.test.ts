import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmod, copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { spawn } from "node:child_process";
import type { RuntimeEvent, StartSessionInput } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../../../db/schema";
import { latestMigrationId } from "../../../db/migrations";
import { createWorkerDbClient } from "../../../db/worker/db-client";
import { createPersistentRuntimeEventBuffer } from "../../runtime-event-persistence";
import { insertSession } from "../../store";
import { conversationActiveTurn, conversationHistory } from "../../conversation-store";
import { conversationToolOutputPage } from "../../conversation-tool-output";
import { createBackupActions } from "../../../backup/actions";
import { readWorkReportPage } from "../../../work/evidence";
import { createCodexAppServerProvider } from "./codex-app-server-provider";

const live = process.env.AGENT_CANVAS_LIVE_CODEX_BURST === "1" ? test : test.skip;
type ToolEvent = Extract<RuntimeEvent, { type: "tool_call" }>;
const ownedDirectories = new Set<string>();
afterEach(async () => {
  for (const directory of ownedDirectories) await rm(directory, { recursive: true, force: true });
  ownedDirectories.clear();
});

live(
  "real Codex reported burst output survives mapping, completion and SQLite reopen",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "canvas-codex-burst-"));
    ownedDirectories.add(directory);
    const cwd = join(directory, "workspace");
    const homePath = join(directory, "codex");
    await mkdir(cwd);
    await mkdir(homePath, { mode: 0o700 });
    await copyFile(
      join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
      join(homePath, "auth.json"),
    );
    await chmod(join(homePath, "auth.json"), 0o600);
    const expected = "BURST-BEGIN\n" + "repeat-me\n".repeat(5_000) + "BURST-END\n";
    await writeFile(
      join(cwd, "burst.cjs"),
      [
        "const fs=require('node:fs');",
        "fs.appendFileSync('runs.txt','1\\n');",
        "(async()=>{process.stdout.write('BURST-BEGIN\\n');",
        "for(let i=0;i<100;i++){process.stdout.write('repeat-me\\n'.repeat(50));await new Promise(r=>setTimeout(r,10));}",
        "process.stdout.write('BURST-END\\n');})();",
      ].join("\n"),
    );
    const timestamp = new Date().toISOString();
    const prompt =
      "First send a commentary-channel message with exactly BURST-WORKING. Then run exactly this shell command once in the current directory: node burst.cjs . The trailing period is punctuation. Do not inspect or edit the script, do not rerun it, and wait for its completion. Then reply with exactly BURST-COMPLETE in the final channel.";
    const input: StartSessionInput = {
      session: {
        id: crypto.randomUUID(),
        hostId: "local",
        contextId: "burst",
        runtimeAdapter: "codex-cli",
        status: "created",
        title: "Native burst acceptance",
        prompt,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      context: {
        id: "burst",
        hostId: "local",
        path: cwd,
        type: "repo_worktree",
        label: "Disposable burst workspace",
        createdAt: timestamp,
        lastUsedAt: timestamp,
      },
      request: { runtimeAdapter: "codex-cli", prompt },
    };
    const databasePath = join(directory, "conversation.sqlite");
    let db = new Database(databasePath);
    initializeDaemonDatabase(db);
    insertSession(db, input.session);
    const writer = createWorkerDbClient({ databasePath, expectedMigrationId: latestMigrationId() });
    const reader = createWorkerDbClient({
      databasePath,
      expectedMigrationId: latestMigrationId(),
      readonly: true,
    });
    await Promise.all([writer.ready, reader.ready]);
    const buffer = createPersistentRuntimeEventBuffer(db, writer.client, undefined, reader.client);
    let admission = Promise.resolve();
    let admissionError: unknown;
    const rawTools = new Map<string, { delta: string; final?: string }>();
    const sourceMarkerFrames: { method: string; keys: string[] }[] = [];
    const diagnostics: string[] = [];
    const nativeMethods = new Map<string, number>();
    const nativeMessages: unknown[] = [];
    const eventTypes = new Map<string, number>();
    const provider = createCodexAppServerProvider({
      instance: {
        id: "private-burst",
        kind: "codex-cli",
        hostId: "local",
        label: "Native burst",
        transport: "codex-app-server",
        enabled: true,
        config: {
          homePath,
          model: "gpt-6-astra",
          approvalPolicy: "never",
          sandbox: "workspace-write",
        },
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      lookupSession: () => input.session,
      spawnAppServer: (path, env, args) => {
        const child = spawn("codex", args ?? ["app-server"], {
          cwd: path,
          env,
          stdio: ["pipe", "pipe", "pipe"],
        });
        let buffer = "";
        child.stdout.on("data", (chunk) => {
          buffer += chunk.toString();
          for (let end; (end = buffer.indexOf("\n")) >= 0; ) {
            const line = buffer.slice(0, end);
            buffer = buffer.slice(end + 1);
            try {
              const message = JSON.parse(line);
              const method = message.method ?? (message.error ? "error" : "response");
              nativeMethods.set(method, (nativeMethods.get(method) ?? 0) + 1);
              if (message.error) diagnostics.push(JSON.stringify(message.error).slice(0, 500));
              if (line.includes("BURST-BEGIN"))
                sourceMarkerFrames.push({
                  method: message.method ?? "response",
                  keys: Object.keys(message.params ?? message.result ?? {}),
                });
              const params = message.params;
              if (message.method === "item/completed" && params.item?.type === "agentMessage")
                nativeMessages.push(params.item);
              if (message.method === "turn/completed") nativeMessages.push({ turn: params.turn });
              if (message.method === "item/commandExecution/outputDelta") {
                const value = rawTools.get(params.itemId) ?? { delta: "" };
                value.delta += params.delta;
                rawTools.set(params.itemId, value);
              }
              if (message.method === "item/completed" && params.item?.type === "commandExecution") {
                const value = rawTools.get(params.item.id) ?? { delta: "" };
                value.final = params.item.aggregatedOutput;
                rawTools.set(params.item.id, value);
              }
            } catch {
              /* Diagnostics ignore other protocol lines. */
            }
          }
        });
        return child;
      },
    });
    const tools = new Map<string, { delta: string; deltas: number; final?: ToolEvent }>();
    let sequence = 0;
    let completions = 0;
    let fatal = false;
    let receivedBytes = 0;
    let lastTurnId: string | undefined;
    const latencies: number[] = [];
    const eventLoop = monitorEventLoopDelay({ resolution: 10 });
    eventLoop.enable();
    const unsubscribe = provider.onEvent((event) => {
      const started = performance.now();
      sequence++;
      eventTypes.set(event.type, (eventTypes.get(event.type) ?? 0) + 1);
      if (event.type === "error") diagnostics.push(event.message);
      if (event.type === "notice") diagnostics.push(event.text);
      admission = admission
        .then(async () => {
          await buffer.commit(event);
          latencies.push(performance.now() - started);
        })
        .catch((error) => {
          admissionError = error;
        });
      if (event.type === "turn_finished" && !event.parentThreadId) {
        completions++;
        lastTurnId = event.turnId;
      }
      if (event.type === "error" && event.fatal) fatal = true;
      if (event.type === "tool_call") {
        const tool = tools.get(event.toolCallId) ?? { delta: "", deltas: 0 };
        if (event.outputMode === "delta" && typeof event.output === "string") {
          tool.delta += event.output;
          tool.deltas++;
          receivedBytes += Buffer.byteLength(event.output);
        }
        if (event.status === "completed") tool.final = event;
        tools.set(event.toolCallId, tool);
      }
    });
    const binding = provider.startSession(input);
    try {
      const deadline = Date.now() + 120_000;
      while (!completions && !fatal && Date.now() < deadline) await Bun.sleep(20);
      await admission;
      if (!completions)
        console.info(
          "[native burst diagnostics]",
          JSON.stringify({
            events: sequence,
            fatal,
            diagnostics,
            nativeMethods: Object.fromEntries(nativeMethods),
            eventTypes: Object.fromEntries(eventTypes),
          }),
        );
      expect(admissionError).toBeUndefined();
      expect(fatal).toBe(false);
      expect(completions).toBe(1);
      expect(await readFile(join(cwd, "runs.txt"), "utf8")).toBe("1\n");
      const tool = [...tools.values()].find((value) => value.final?.name.includes("burst.cjs"));
      expect(tool).toBeDefined();
      const native = rawTools.get(tool!.final!.toolCallId)!;
      expect(native).toBeDefined();
      expect(native.delta.length).toBeGreaterThan(40_000);
      expect(tool!.deltas).toBeGreaterThan(1);
      expect(tool!.delta).toBe(native.delta);
      expect(tool!.final?.turnId).toBe(lastTurnId);
      expect(tool!.final?.output).toBe(native.final);
      expect(native.final?.endsWith("BURST-END\n")).toBe(true);
      // Native 0.153.4 sometimes omits early bytes before writing ANY app-server
      // frame. This test certifies Canvas preservation of received native output;
      // the stricter opt-in below reproduces the separately documented native gap.
      const completeNativeOutput = native.final === expected;
      if (process.env.AGENT_CANVAS_REQUIRE_COMPLETE_NATIVE_OUTPUT === "1")
        expect(native.final).toBe(expected);
      const readOutput = () => {
        const event = conversationHistory(db, input.session.id)
          .events.map(({ event }) => event)
          .filter((event): event is ToolEvent => event.type === "tool_call")
          .find((event) => event.toolCallId === tool!.final!.toolCallId)!;
        expect(Buffer.byteLength(String(event.output))).toBeLessThanOrEqual(16 * 1024);
        expect(event.outputRef).toBeDefined();
        let text = "",
          afterChunk: number | undefined;
        do {
          const page = conversationToolOutputPage(db, {
            sessionId: event.sessionId,
            outputId: event.outputRef!.id,
            version: event.outputRef!.version,
            afterChunk,
          })!;
          text += page.text;
          afterChunk = page.afterChunk;
        } while (afterChunk !== undefined);
        return text;
      };
      expect(readOutput()).toBe(native.final!);
      expect(conversationActiveTurn(db, input.session.id)).toBeUndefined();
      const snapshot = await buffer.replay(input.session.id);
      expect(snapshot.reset).toBe(true);
      expect(
        snapshot.events.find(({ event }) => event.type === "turn_finished")?.event,
      ).toMatchObject({ stopReason: "completed" });
      expect(
        snapshot.events
          .filter(({ event }) => event.type === "message_chunk" && event.role === "assistant")
          .at(-1)?.event,
      ).toMatchObject({ text: "BURST-COMPLETE" });
      console.info(
        "[native report facts]",
        JSON.stringify({
          nativeMessages,
          storedMessages: snapshot.events
            .filter(({ event }) => event.type === "message_chunk" && event.role === "assistant")
            .map(({ event }) => event),
        }),
      );
      expect(
        snapshot.events.some(
          ({ event }) =>
            event.type === "message_chunk" &&
            event.text === "BURST-WORKING" &&
            event.messagePhase === "commentary",
        ),
      ).toBe(true);
      const completion = snapshot.events.find(({ event }) => event.type === "turn_finished")!
        .event as Extract<RuntimeEvent, { type: "turn_finished" }>;
      const storedFinish = db
        .prepare(
          "SELECT event_json FROM conversation_items WHERE session_id = ? AND json_extract(event_json, '$.type') = 'turn_finished' ORDER BY last_sequence DESC LIMIT 1",
        )
        .get(input.session.id) as { event_json: string };
      expect(typeof JSON.parse(storedFinish.event_json).assistantTextItemKey).toBe("string");
      expect(
        readWorkReportPage(db, input.session.id, {
          reportId: completion.eventId ?? `turn:${completion.turnId}`,
        }).text,
      ).toBe("BURST-COMPLETE");
      const nativePath = await reader.client.call("find_codex_rollout_path", {
        nativeId: tool!.final!.threadId!,
        codexHome: homePath,
      });
      expect(nativePath).toBeTruthy();
      const nativePage = await reader.client.call("read_runtime_jsonl_page", {
        path: nativePath,
        cursor: 0,
        sessionId: input.session.id,
      });
      expect(nativePage?.records.some((record) => record.entry?.type === "session_meta")).toBe(
        true,
      );
      const nativeVersion = (
        nativePage?.records.find((record) => record.entry?.type === "session_meta")?.entry
          ?.payload as { cli_version?: string } | undefined
      )?.cli_version;
      const backup = createBackupActions({
        db,
        localHostId: "local",
        daemonVersion: "native-acceptance",
        now: () => timestamp,
        assertLocalWritable() {},
      }).exportBackup();
      const bulk = backup.tables.conversation_items.find((row) => {
        const event = JSON.parse(String(row.event_json));
        return event.type === "tool_call" && event.toolCallId === tool!.final!.toolCallId;
      })!;
      const legacy = JSON.parse(String(bulk.event_json)) as ToolEvent;
      const outputId = legacy.outputRef!.id;
      delete legacy.outputRef;
      legacy.output = native.final;
      bulk.event_json = JSON.stringify(legacy);
      backup.tables.conversation_tool_output_chunks =
        backup.tables.conversation_tool_output_chunks.filter((row) => row.item_key !== outputId);
      const imported = new Database(":memory:");
      try {
        initializeDaemonDatabase(imported);
        const restore = createBackupActions({
          db: imported,
          localHostId: "restored",
          daemonVersion: "native-acceptance",
          now: () => timestamp,
          assertLocalWritable() {},
        });
        restore.importBackup({ bundle: backup });
        restore.importBackup({ bundle: backup });
        const restored = conversationHistory(imported, input.session.id).events.find(
          ({ event }) => event.type === "tool_call" && event.toolCallId === legacy.toolCallId,
        )!.event as ToolEvent;
        let text = "",
          afterChunk: number | undefined;
        do {
          const page = conversationToolOutputPage(imported, {
            sessionId: input.session.id,
            outputId: restored.outputRef!.id,
            version: restored.outputRef!.version,
            afterChunk,
          })!;
          text += page.text;
          afterChunk = page.afterChunk;
        } while (afterChunk !== undefined);
        expect(text).toBe(native.final!);
      } finally {
        imported.close();
      }
      const lastSequence = snapshot.lastSequence;
      expect(db.prepare("SELECT COUNT(*) AS n FROM runtime_events").get()).toEqual({ n: 0 });
      await Promise.all([writer.client.close(), reader.client.close()]);
      db.close();
      db = new Database(databasePath);
      expect(readOutput()).toBe(native.final!);
      expect(conversationActiveTurn(db, input.session.id)).toBeUndefined();
      const restarted = createWorkerDbClient({
        databasePath,
        expectedMigrationId: latestMigrationId(),
        readonly: true,
      });
      try {
        await restarted.ready;
        const recovered = createPersistentRuntimeEventBuffer(db, restarted.client);
        const reset = await recovered.replay(input.session.id, lastSequence - 1);
        expect(reset.reset).toBe(true);
        expect(reset.lastSequence).toBe(lastSequence);
        const recoveredTool = reset.events.find(
          ({ event }) => event.type === "tool_call" && event.toolCallId === tool!.final!.toolCallId,
        )?.event as ToolEvent;
        expect(recoveredTool.outputRef?.byteLength).toBe(Buffer.byteLength(native.final!));
        let fullOutput = "",
          afterChunk: number | undefined;
        do {
          const page = await restarted.client.call("read_tool_output", {
            sessionId: recoveredTool.sessionId,
            outputId: recoveredTool.outputRef!.id,
            version: recoveredTool.outputRef!.version,
            afterChunk,
          });
          expect(page).toBeDefined();
          fullOutput += page!.text;
          afterChunk = page!.afterChunk;
        } while (afterChunk !== undefined);
        expect(fullOutput).toBe(native.final!);
      } finally {
        await restarted.client.close();
      }
      const ordered = [...latencies].sort((a, b) => a - b);
      console.info(
        "[native burst acceptance]",
        JSON.stringify({
          provider: "Codex app-server",
          nativeVersion,
          legacyBackupReimport: true,
          referencedFinalReport: true,
          model: "gpt-6-astra",
          threadId: tool!.final!.threadId,
          turnId: lastTurnId,
          expectedBytes: Buffer.byteLength(expected),
          receivedBytes,
          nativeReportedBytes: native.final?.length,
          completeNativeOutput,
          sourceMarkerFrames,
          deltas: tool!.deltas,
          runtimeEvents: sequence,
          admissionP95Ms: ordered[Math.floor(ordered.length * 0.95)],
          eventLoopP95Ms: eventLoop.percentile(95) / 1e6,
          scope:
            "actual adapter, canonical writer/read workers and restart replay; not whole-daemon/browser latency",
        }),
      );
    } finally {
      unsubscribe();
      eventLoop.disable();
      await provider.stopSession(binding);
      await Promise.all([writer.client.close(), reader.client.close()]);
      db.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  150_000,
);
