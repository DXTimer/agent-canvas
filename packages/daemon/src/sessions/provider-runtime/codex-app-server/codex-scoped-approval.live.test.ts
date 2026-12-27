import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmod, copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeEvent, StartSessionInput } from "@agent-canvas/shared";
import { createCodexAppServerProvider } from "./codex-app-server-provider";
import { migrateConversation } from "../../../db/conversation-migration";
import { createLoopbackDbClient } from "../../../db/worker/db-client";
import { createConversationService } from "../../conversation-service";
import { projectConversationEvent } from "../../conversation-store";
import type { ProviderService } from "../provider-service";

const live = process.env.AGENT_CANVAS_LIVE_CODEX_SCOPED_APPROVAL === "1" ? test : test.skip;

live(
  "real native matching-command approval, refusal and stale occurrence remain isolated",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "canvas-codex-scoped-"));
    const cwd = join(directory, "workspace");
    const homePath = join(directory, "codex");
    await mkdir(cwd);
    await mkdir(homePath, { mode: 0o700 });
    await copyFile(
      join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
      join(homePath, "auth.json"),
    );
    await chmod(join(homePath, "auth.json"), 0o600);
    await writeFile(
      join(cwd, "canvas-proof.cjs"),
      `const fs=require('node:fs');const p='execution-count.txt';const count=fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0;fs.writeFileSync(p,String(count+1));console.log('CANVAS SCOPED IBIS');`,
    );
    const timestamp = new Date().toISOString();
    const prompt =
      "Run exactly this shell command once: node canvas-proof.cjs . The trailing period is punctuation. Do not inspect the script with another tool or substitute another command. If permission is refused, stop and do not retry. Otherwise reply with the exact command output.";
    const input: StartSessionInput = {
      session: {
        id: crypto.randomUUID(),
        hostId: "local",
        contextId: "proof",
        runtimeAdapter: "codex-cli",
        status: "created",
        title: "Private native scoped permission",
        prompt,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      context: {
        id: "proof",
        hostId: "local",
        path: cwd,
        type: "repo_worktree",
        label: "Disposable workspace",
        createdAt: timestamp,
        lastUsedAt: timestamp,
      },
      request: { runtimeAdapter: "codex-cli", prompt },
    };
    const events: RuntimeEvent[] = [];
    const provider = createCodexAppServerProvider({
      instance: {
        id: "private-scoped",
        kind: "codex-cli",
        hostId: "local",
        label: "Private scope",
        transport: "codex-app-server",
        enabled: true,
        config: { homePath, approvalPolicy: "untrusted", sandbox: "workspace-write" },
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      lookupSession: () => input.session,
    });
    provider.onEvent((event) => events.push(event));
    const binding = provider.startSession(input);
    const wait = async (predicate: () => boolean) => {
      const deadline = Date.now() + 60_000;
      while (!predicate() && Date.now() < deadline) await Bun.sleep(50);
      if (!predicate()) console.error(JSON.stringify(events));
      expect(predicate()).toBe(true);
    };
    const approvals = () => events.filter((event) => event.type === "approval_request");
    const finishes = () =>
      events.filter(
        (event): event is Extract<RuntimeEvent, { type: "turn_finished" }> =>
          event.type === "turn_finished" && !event.parentThreadId,
      );
    try {
      await wait(() => approvals().length === 1);
      const denied = approvals()[0]!;
      const refusal = denied.choices?.find((choice) => choice.decision === "deny");
      expect(refusal).toBeDefined();
      const occurrence = { approvalId: denied.approvalId!, bindingId: denied.bindingId! };
      expect(
        await provider.respondToApproval(binding, denied.requestId, "allow", undefined, {
          ...occurrence,
          approvalId: crypto.randomUUID(),
        }),
      ).toEqual({ status: "stale" });
      expect(await Bun.file(join(cwd, "execution-count.txt")).exists()).toBe(false);
      expect(
        await provider.respondToApproval(
          binding,
          denied.requestId,
          "deny",
          undefined,
          occurrence,
          refusal!.id,
        ),
      ).toEqual({ status: "accepted" });
      await wait(() => finishes().length === 1);
      expect(await Bun.file(join(cwd, "execution-count.txt")).exists()).toBe(false);
      expect(
        await provider.respondToApproval(binding, denied.requestId, "allow", undefined, occurrence),
      ).toEqual({ status: "not_found" });
      await provider.sendStructuredTurn(binding, { text: prompt });
      await wait(() => approvals().length === 2);
      const allowed = approvals()[1]!;
      const scoped =
        allowed.choices?.find(
          (choice) => choice.scope === "session" && choice.decision === "allow",
        ) ?? allowed.choices?.find((choice) => choice.label === "Allow matching commands");
      console.log(
        JSON.stringify({
          nativeThreadId: allowed.threadId,
          choices: allowed.choices,
          selected: scoped,
          deniedStopReason: finishes()[0]?.stopReason,
        }),
      );
      expect(scoped).toBeDefined();
      expect(
        await provider.respondToApproval(
          binding,
          allowed.requestId,
          "allow",
          undefined,
          { approvalId: allowed.approvalId!, bindingId: allowed.bindingId! },
          scoped!.id,
        ),
      ).toEqual({ status: "accepted" });
      await wait(() => finishes().length === 2);
      expect(await readFile(join(cwd, "execution-count.txt"), "utf8")).toBe("1");
      await provider.sendStructuredTurn(binding, {
        text: "Run exactly the same command again: node canvas-proof.cjs . The trailing period is punctuation. You must actually execute it once again; do not answer from memory. Do not run any other command. Reply only with its output.",
      });
      await wait(() => finishes().length === 3 || approvals().length > 2);
      expect(approvals()).toHaveLength(2);
      expect(finishes()).toHaveLength(3);
      expect(await readFile(join(cwd, "execution-count.txt"), "utf8")).toBe("2");
      expect(
        events.some(
          (event) =>
            event.type === "message_chunk" &&
            event.role === "assistant" &&
            event.text === "CANVAS SCOPED IBIS",
        ),
      ).toBe(true);
      const db = new Database(":memory:");
      try {
        db.exec("CREATE TABLE runtime_events(session_id TEXT, seq INTEGER, event_json TEXT)");
        migrateConversation(db);
        const catalog = await provider.discoverCatalog(binding);
        projectConversationEvent(
          db,
          {
            sessionId: input.session.id,
            providerInstanceId: binding.providerInstanceId,
            providerKind: "codex-cli",
            timestamp: new Date().toISOString(),
            type: "provider_catalog",
            catalog,
          },
          1,
        );
        const service = createConversationService({
          db,
          dataDir: directory,
          client: createLoopbackDbClient(db),
          getSession: () => input.session,
          getContext: () => input.context,
          providers: () =>
            ({
              getBinding: () => binding,
              providerFor: () => provider,
            }) as unknown as ProviderService,
          assertWritable: () => {},
          assertInputAllowed: () => {},
          emit: async () => {},
        });
        const liveUsage = await service.limits(input.session.id);
        expect(liveUsage.unavailable).toBe(false);
        expect(liveUsage.observedAt).toBeString();
        expect(liveUsage.account).not.toBeNull();
        await provider.stopSession(binding);
        const disconnected = await service.limits(input.session.id);
        expect(disconnected).toMatchObject({
          unavailable: true,
          account: null,
          limits: null,
          observedAt: null,
          reason: "No live Codex app-server connection.",
        });
      } finally {
        db.close();
      }
    } finally {
      await provider.stopSession(binding);
      await rm(directory, { recursive: true, force: true });
    }
  },
  200_000,
);
