import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionRecord, SessionRelocationOperation } from "@agent-canvas/shared";
import { commandPath } from "../../../system/commands";
import {
  createCodexRelocationAppServer,
  createCodexSessionCheckpointRelocator,
  findCodexRolloutFileById,
  VERIFIED_CODEX_EXACT_CHECKPOINT_VERSIONS,
  type CodexRelocationHarness,
} from "./codex-session-checkpoint-relocator";

const codexBinary = commandPath("codex");
const runLive = codexBinary ? test : test.skip;

runLive(
  "real Codex app-server relocates one thread across isolated homes and recovers a lost activation acknowledgement",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-canvas-codex-relocation-live-"));
    const sourceHome = join(root, "source-home");
    const targetHome = join(root, "target-home");
    const artifactRoot = join(root, "artifacts");
    const sourceCwd = join(root, "source-workspace");
    const targetCwd = join(root, "target-workspace");
    await Promise.all(
      [sourceHome, targetHome, artifactRoot, sourceCwd, targetCwd].map((path) =>
        mkdir(path, { recursive: true }),
      ),
    );

    const appServer = createCodexRelocationAppServer();
    const sourceHarness: CodexRelocationHarness = {
      binaryPath: codexBinary!,
      codexHome: sourceHome,
      environment: { PATH: process.env.PATH, CODEX_SQLITE_HOME: sourceHome },
      cwd: sourceCwd,
    };
    const targetHarness: CodexRelocationHarness = {
      binaryPath: codexBinary!,
      codexHome: targetHome,
      environment: { PATH: process.env.PATH, CODEX_SQLITE_HOME: targetHome },
      cwd: targetCwd,
    };
    try {
      const version = await appServer.version(sourceHarness);
      const created = await appServer.createThreadWithItems(
        sourceHarness,
        [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "live relocation history" }],
          },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "history acknowledged" }],
          },
        ],
        "Live relocation source",
      );
      const threadId = created.threadId;
      expect(threadId).toBeTruthy();

      const session: SessionRecord = {
        id: "live-relocation-session",
        hostId: "source-host",
        placement: { ownerHostId: "source-host", epoch: 1 },
        contextId: "source-context",
        runtimeAdapter: "codex-cli",
        status: "running",
        title: "Live relocation source",
        prompt: "live relocation history",
        adapterSessionId: threadId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const operation: SessionRelocationOperation = {
        id: "live-relocation-operation",
        idempotencyKey: "live-relocation",
        sessionId: session.id,
        sourceHostId: "source-host",
        targetHostId: "target-host",
        basePlacementEpoch: 1,
        targetPlacementEpoch: 2,
        phase: "snapshotting",
        message: "live acceptance",
        attempt: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const context = {
        operation,
        session,
        signal: new AbortController().signal,
      };
      const activated: Record<string, unknown>[] = [];
      let loseAcknowledgement = true;
      const relocator = createCodexSessionCheckpointRelocator({
        artifactRoot,
        sourceHarness: () => sourceHarness,
        targetHarness: () => targetHarness,
        appServer,
        // Exercise a candidate CLI version before asserting production support.
        exactCheckpointVersions: [version],
        onTargetActivated: async (_adapterContext, metadata) => {
          if (loseAcknowledgement) {
            loseAcknowledgement = false;
            throw new Error("injected lost activation acknowledgement");
          }
          activated.push(metadata);
        },
      });

      await relocator.preflight(context);
      await relocator.quiesce(context);
      const checkpoint = await relocator.snapshot(context);
      expect(checkpoint.continuityMode).toBe("exact");
      operation.checkpointRef = checkpoint.checkpointRef;
      expect((await readdir(targetHome)).filter((name) => name !== "tmp")).toEqual([]);
      const imported = await relocator.importCheckpoint(context);
      expect(imported).toMatchObject({
        continuityMode: "exact",
        providerMetadata: { sourceThreadId: threadId, targetThreadId: threadId },
      });
      operation.importRef = imported.importRef;
      const validated = await relocator.validate(context);
      expect(validated?.validationRef).toContain("codex-validation-v1");
      // Explicit persistent SQLite storage must remain untouched before commit;
      // otherwise the native index points into the soon-to-be-deleted stage.
      // The CLI version probe may create its transient tmp directory.
      expect((await readdir(targetHome)).filter((name) => name !== "tmp")).toEqual([]);

      // Validation is pre-commit and must not consume or mutate the source copy.
      const sourceRead = (await appServer.request(sourceHarness, "thread/read", {
        threadId,
        includeTurns: true,
      })) as { thread?: { id?: string } };
      expect(sourceRead.thread?.id).toBe(threadId);

      await expect(relocator.activateTarget(context)).rejects.toThrow(
        "injected lost activation acknowledgement",
      );
      const installed = findCodexRolloutFileById(targetHome, threadId);
      const beforeRetry = await readFile(installed);
      await relocator.activateTarget(context);
      expect((await readFile(installed)).subarray(0, beforeRetry.length).equals(beforeRetry)).toBe(
        true,
      );
      const targetRead = (await appServer.request(targetHarness, "thread/read", {
        threadId,
        includeTurns: true,
      })) as { thread?: { id?: string; name?: string } };
      expect(targetRead.thread).toMatchObject({ id: threadId, name: "Live relocation source" });
      expect(findCodexRolloutFileById(targetHome, threadId!)).not.toBe("");
      expect(activated).toEqual([
        expect.objectContaining({ continuityMode: "exact", targetThreadId: threadId }),
      ]);
      expect(await fileExists(join(targetHome, "auth.json"))).toBe(false);
      expect(await fileExists(join(targetHome, "config.toml"))).toBe(false);
      expect(Array.from(VERIFIED_CODEX_EXACT_CHECKPOINT_VERSIONS, String)).toContain(version);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);

runLive(
  "real Codex app-server replay fallback creates a new native thread with injected handoff history",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-canvas-codex-replay-live-"));
    const sourceHome = join(root, "source-home");
    const targetHome = join(root, "target-home");
    const sourceCwd = join(root, "source-workspace");
    const targetCwd = join(root, "target-workspace");
    await Promise.all(
      [sourceHome, targetHome, sourceCwd, targetCwd].map((path) =>
        mkdir(path, { recursive: true }),
      ),
    );
    const appServer = createCodexRelocationAppServer();
    const sourceHarness = {
      binaryPath: codexBinary!,
      codexHome: sourceHome,
      environment: { PATH: process.env.PATH, CODEX_SQLITE_HOME: sourceHome },
      cwd: sourceCwd,
    };
    const targetHarness = {
      binaryPath: codexBinary!,
      codexHome: targetHome,
      environment: { PATH: process.env.PATH, CODEX_SQLITE_HOME: targetHome },
      cwd: targetCwd,
    };
    try {
      const source = await appServer.createThreadWithItems(
        sourceHarness,
        [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "live replay question" }],
          },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "live replay answer" }],
          },
        ],
        "Live replay source",
      );
      const session: SessionRecord = {
        id: "live-replay-session",
        hostId: "source-host",
        placement: { ownerHostId: "source-host", epoch: 3 },
        contextId: "source-context",
        runtimeAdapter: "codex-cli",
        status: "running",
        title: "Live replay source",
        prompt: "live replay question",
        adapterSessionId: source.threadId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const operation: SessionRelocationOperation = {
        id: "live-replay-operation",
        idempotencyKey: "live-replay",
        sessionId: session.id,
        sourceHostId: "source-host",
        targetHostId: "target-host",
        basePlacementEpoch: 3,
        targetPlacementEpoch: 4,
        phase: "snapshotting",
        message: "live replay acceptance",
        attempt: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const context = { operation, session, signal: new AbortController().signal };
      const relocator = createCodexSessionCheckpointRelocator({
        artifactRoot: join(root, "artifacts"),
        sourceHarness: () => sourceHarness,
        targetHarness: () => targetHarness,
        exactCheckpointVersions: [],
        appServer,
      });
      const checkpoint = await relocator.snapshot(context);
      expect(checkpoint).toMatchObject({
        continuityMode: "replay",
        providerMetadata: {
          exactUnsupportedReason: expect.stringContaining("not allow-listed"),
        },
      });
      operation.checkpointRef = checkpoint.checkpointRef;
      const imported = await relocator.importCheckpoint(context);
      const targetThreadId = String(imported.providerMetadata?.targetThreadId);
      expect(targetThreadId).not.toBe(source.threadId);
      operation.importRef = imported.importRef;
      expect((await relocator.validate(context))?.continuityMode).toBe("replay");
      await relocator.activateTarget(context);

      const targetRead = (await appServer.request(targetHarness, "thread/read", {
        threadId: targetThreadId,
        includeTurns: true,
      })) as { thread?: { id?: string; name?: string } };
      expect(targetRead.thread).toMatchObject({
        id: targetThreadId,
        name: "Live replay source",
      });
      const targetRollout = findCodexRolloutFileById(targetHome, targetThreadId);
      const persisted = await readFile(targetRollout, "utf8");
      expect(persisted).toContain("live replay question");
      expect(persisted).toContain("live replay answer");
      expect(persisted).toContain("Agent Canvas relocation handoff");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);

async function fileExists(path: string) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
