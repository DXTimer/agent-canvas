import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { PassThrough, Writable } from "node:stream";
import { chmod, copyFile, mkdtemp, mkdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  RuntimeEvent,
  SessionRecord,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../../../db/schema";
import { createLoopbackDbClient } from "../../../db/worker/db-client";
import { commandPath } from "../../../system/commands";
import { createSerialQueue } from "../../../system/serial-queue";
import { createAwaitedRuntimeEventIngress } from "../../../system/runtime-event-ingress";
import { createConversationService, type ConversationService } from "../../conversation-service";
import { conversationActiveTurn, projectConversationEvent } from "../../conversation-store";
import { createProviderService, type ProviderService } from "../provider-service";
import {
  createCodexAppServerProvider,
  type CodexAppServerProvider,
} from "./codex-app-server-provider";
import { persistContext } from "../../../contexts/store";
import {
  insertSession,
  getSession,
  listProviderSessionBindings,
  upsertProviderSessionBinding,
  updateProviderSessionBindingStatus,
  deleteProviderSessionBinding,
  updateSessionAdapterSessionId,
} from "../../store";

const live = process.env.AGENT_CANVAS_LIVE_CODEX_DELIVERY_UNCERTAINTY === "1" ? test : test.skip;

/** This forwards real native frames; it never creates provider replies or turn IDs. */
class NativeAdmissionFault {
  child?: ChildProcessWithoutNullStreams;
  readonly output = new PassThrough();
  private holding = false;
  private arm = true;
  private admissionId?: number;
  private acknowledgement?: string;
  private notifications: string[] = [];
  nativeTurnId?: string;
  completed = false;
  turnStarts = 0;
  spawn(cwd: string, env?: NodeJS.ProcessEnv, args?: string[]) {
    const binary = commandPath("codex");
    if (!binary) throw new Error("Installed Codex is required.");
    const child = (this.child = spawn(binary, args ?? ["app-server"], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    }));
    let outgoing = "",
      incoming = "";
    const stdin = new Writable({
      write: (chunk, _encoding, done) => {
        outgoing += String(chunk);
        let end: number;
        while ((end = outgoing.indexOf("\n")) >= 0) {
          const line = outgoing.slice(0, end);
          outgoing = outgoing.slice(end + 1);
          const value = JSON.parse(line);
          if (value.method === "turn/start") {
            this.turnStarts++;
            if (this.arm) {
              this.arm = false;
              this.holding = true;
              this.admissionId = value.id;
            }
          }
        }
        child.stdin.write(chunk, done);
      },
    });
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (chunk) => {
      incoming += String(chunk);
      let end: number;
      while ((end = incoming.indexOf("\n")) >= 0) {
        const line = incoming.slice(0, end);
        incoming = incoming.slice(end + 1);
        const value = JSON.parse(line);
        if (value.id === this.admissionId && "result" in value) {
          this.nativeTurnId = value.result?.turn?.id;
          this.acknowledgement = line + "\n";
        } else if (this.holding && value.method) {
          if (value.method === "turn/completed") this.completed = true;
          this.notifications.push(line + "\n");
        } else this.output.write(line + "\n");
      }
    });
    return {
      stdin,
      stdout: this.output,
      stderr: child.stderr,
      on: child.on.bind(child),
      kill: child.kill.bind(child),
      pid: child.pid,
    };
  }
  releaseNotifications() {
    this.holding = false;
    for (const line of this.notifications.splice(0)) this.output.write(line);
  }
  releaseAcknowledgement() {
    if (!this.acknowledgement) throw new Error("Native acknowledgement was not observed.");
    this.output.write(this.acknowledgement);
    // Duplicate native delivery must not create another admission or resend.
    this.output.write(this.acknowledgement);
  }
}

for (const recoverable of [true, false])
  live(
    recoverable
      ? "real Codex late admission reconciles delivery_unknown exactly once and drains only after proof"
      : "real Codex permanently lost admission stays fenced across runtime and SQLite restart",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "canvas-native-delivery-"));
      const cwd = join(directory, "workspace"),
        homePath = join(directory, "codex");
      await mkdir(cwd);
      await mkdir(homePath, { mode: 0o700 });
      await copyFile(
        join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
        join(homePath, "auth.json"),
      );
      await chmod(join(homePath, "auth.json"), 0o600);
      const dbPath = join(directory, "acceptance.sqlite");
      let db = new Database(dbPath);
      initializeDaemonDatabase(db);
      const timestamp = new Date().toISOString();
      const session: SessionRecord = {
        id: crypto.randomUUID(),
        hostId: "local",
        contextId: "proof",
        runtimeAdapter: "codex-cli",
        status: "created",
        title: "Disposable delivery uncertainty",
        prompt: "",
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      const context: FilesystemContextRecord = {
        id: "proof",
        hostId: "local",
        path: cwd,
        type: "repo_main",
        label: "Disposable",
        createdAt: timestamp,
        lastUsedAt: timestamp,
      };
      persistContext(db, context);
      insertSession(db, session);
      const instance: ProviderInstanceRecord = {
        id: "native-delivery",
        kind: "codex-cli",
        hostId: "local",
        label: "Native delivery",
        transport: "codex-app-server",
        enabled: true,
        config: {
          homePath,
          approvalPolicy: "never",
          sandbox: "read-only",
          model: process.env.AGENT_CANVAS_CODEX_LIVE_MODEL ?? "gpt-6-astra",
        },
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      const fault = new NativeAdmissionFault();
      const failures: unknown[] = [];
      const events: RuntimeEvent[] = [];
      let sequence = 0;
      let provider!: CodexAppServerProvider,
        providers!: ProviderService,
        service!: ConversationService;
      let queue = createSerialQueue({ onError: (error) => failures.push(error) });
      let unsubscribe: (() => void) | undefined;
      const lookup = () => getSession(db, session.id)!;
      const setup = (intercept: boolean) => {
        provider = createCodexAppServerProvider({
          instance,
          lookupSession: lookup,
          turnStartTimeoutMs: 2_000,
          ...(intercept ? { spawnAppServer: fault.spawn.bind(fault) } : {}),

          updateAdapterSessionId: (id, threadId) => {
            updateSessionAdapterSessionId(db, id, threadId, new Date().toISOString());
            const binding = providers.getBinding(id);
            if (binding)
              providers.persistRuntimeBinding({ ...binding, adapterSessionId: threadId });
          },
        });
        providers = createProviderService({
          defaultProvider: provider,
          providersByInstanceId: new Map([[instance.id, provider]]),
          bindingStore: {
            load: () => listProviderSessionBindings(db),
            save: (binding) => upsertProviderSessionBinding(db, binding),
            updateStatus: (id, status) => updateProviderSessionBindingStatus(db, id, status),
            remove: (id) => deleteProviderSessionBinding(db, id),
          },
        });
        queue = createSerialQueue({ onError: (error) => failures.push(error) });
        const emit = createAwaitedRuntimeEventIngress({
          queue,
          activeTurn: (id) => conversationActiveTurn(db, id),
          ingest: async (event) => {
            events.push(event);
            projectConversationEvent(db, event, ++sequence);
            await service.observe(event);
          },
        });
        service = createConversationService({
          db,
          client: createLoopbackDbClient(db),
          dataDir: directory,
          getSession: lookup,
          getContext: () => context,
          providers: () => providers,
          assertWritable: () => {},
          assertInputAllowed: () => {},
          emit,
        });
        unsubscribe = providers.onEvent((event) => {
          void emit(event).catch((error) => failures.push(error));
        });
      };
      const wait = async (predicate: () => boolean | Promise<boolean>, label: string) => {
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await Bun.sleep(50);
        }
        throw new Error(`Native delivery acceptance timed out: ${label}`);
      };
      const firstId = crypto.randomUUID(),
        queuedId = crypto.randomUUID();
      const firstInput = { text: "Reply exactly CANVAS DELIVERY PROOF. Do not use tools." };
      try {
        setup(true);
        providers.start(lookup(), context, {
          runtimeAdapter: "codex-cli",
          providerInstanceId: instance.id,
          prompt: "",
          mode: "real",
        });
        await provider.discoverCatalog(providers.getBinding(session.id)!);
        await service.submit(session.id, firstId, firstInput);
        await wait(() => Boolean(fault.nativeTurnId), "actual native admission");
        await wait(
          () => service.submission(session.id, firstId).submission.state === "delivery_unknown",
          "durable uncertain delivery",
        );
        expect(service.submission(session.id, firstId).submission.providerTurnId).toBeUndefined();
        await service.submit(session.id, queuedId, {
          text: "Reply exactly CANVAS QUEUED PROOF. Do not use tools.",
        });
        await service.submit(session.id, firstId, firstInput); // Idempotent retry never resends.
        await expect(service.send(session.id, firstId)).rejects.toThrow("Uncertain deliveries");
        await service.send(session.id, queuedId);
        expect(fault.turnStarts).toBe(1);
        expect(service.submission(session.id, queuedId).submission.state).toBe("queued");
        await wait(() => fault.completed, "real first native completion behind fault");
        if (recoverable) {
          fault.releaseNotifications();
          await queue.drain();
          expect(service.submission(session.id, firstId).submission.state).toBe("delivery_unknown");
          expect(service.submission(session.id, queuedId).submission.state).toBe("queued");
          expect(fault.turnStarts).toBe(1);
          fault.releaseAcknowledgement();
          await wait(
            () =>
              events.some(
                (event) =>
                  event.type === "turn_finished" &&
                  event.turnId !== fault.nativeTurnId &&
                  !event.parentThreadId,
              ),
            "queued native completion after proof",
          );
          await queue.drain();
          expect(service.submission(session.id, firstId).submission).toMatchObject({
            state: "sent",
            providerTurnId: fault.nativeTurnId,
          });
          expect(service.submission(session.id, queuedId).submission.state).toBe("sent");
          expect(fault.turnStarts).toBe(2);
          expect(
            events.filter(
              (event) =>
                event.type === "message_chunk" &&
                event.role === "user" &&
                event.submissionId === firstId,
            ),
          ).toHaveLength(1);
        }
        const nativeThreadId = lookup().adapterSessionId;
        expect(nativeThreadId).toBeTruthy();
        unsubscribe?.();
        await providers.stop(lookup());
        await queue.drain();
        if (fault.child && fault.child.exitCode === null)
          await new Promise<void>((resolve) => fault.child!.once("exit", () => resolve()));
        db.close();
        db = new Database(dbPath);
        setup(false);
        await service.recover();
        await providers.resume(lookup(), context, instance.id);
        await provider.discoverCatalog(providers.getBinding(session.id)!);
        await queue.drain();
        const history = await provider.fetchThreadHistory(providers.getBinding(session.id)!);
        const userTurns = new Set(
          history
            .filter((event) => event.type === "message_chunk" && event.role === "user")
            .map((event) => event.turnId),
        );
        expect(userTurns.size).toBe(recoverable ? 2 : 1);
        expect(userTurns.has(fault.nativeTurnId)).toBe(true);
        expect(lookup().adapterSessionId).toBe(nativeThreadId);
        if (recoverable) {
          expect(service.submission(session.id, firstId).submission).toMatchObject({
            state: "sent",
            providerTurnId: fault.nativeTurnId,
          });
          expect((await service.state(session.id)).activeTurnId).toBeUndefined();
        } else {
          expect(service.submission(session.id, firstId).submission.state).toBe("delivery_unknown");
          await service.send(session.id, queuedId);
          await Bun.sleep(200);
          await queue.drain();
          expect(service.submission(session.id, queuedId).submission.state).toBe("queued");
          expect((await provider.readNativeTurnIds(providers.getBinding(session.id)!)).length).toBe(
            1,
          );
        }
        expect(failures).toEqual([]);
        console.info(
          JSON.stringify({
            acceptance: "actual Codex delivery uncertainty",
            recoverable,
            nativeThreadId,
            nativeTurnId: fault.nativeTurnId,
            nativeTurnCount: userTurns.size,
          }),
        );
      } finally {
        unsubscribe?.();
        if (providers) await providers.stop(lookup());
        await queue.drain();
        db.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
    140_000,
  );
