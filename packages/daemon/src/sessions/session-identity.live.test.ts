import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  deriveSessionTitle,
  type FilesystemContextRecord,
  type SessionRecord,
} from "@agent-canvas/shared";
import { listCanvasNodes } from "../canvas/store";
import { initializeDaemonDatabase } from "../db/schema";
import { createLocalSessionStartAction } from "./local-session-start-action";
import { CliRuntimeProvider } from "./provider-runtime/cli-runtime-provider";
import { createProviderService } from "./provider-runtime/provider-service";
import { getSession, insertSession } from "./store";
import { codexSessionNamingModel, synthesizeSessionIdentityWithHarness } from "./session-identity";

const live = process.env.AGENT_CANVAS_LIVE_SESSION_NAMING === "1";

test.skipIf(!live)(
  "real Claude SDK naming is applied to the saved session and launch response",
  async () => {
    const timestamp = new Date().toISOString();
    const prompt = "Keep supervisor model selection consistent after daemon restarts";
    const context: FilesystemContextRecord = {
      id: "claude-naming-live",
      hostId: "local",
      path: process.cwd(),
      type: "repo_main",
      label: "naming",
      createdAt: timestamp,
      lastUsedAt: timestamp,
    };
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    let dispatched: SessionRecord | undefined;
    let branch: string | undefined;
    let worktreeTitle: string | undefined;
    const progress: string[] = [];
    const provider = new CliRuntimeProvider({
      instance: {
        id: "claude-code",
        kind: "claude-code",
        hostId: "local",
        label: "Live Claude naming",
        transport: "claude-pty",
        config: { model: "opus", namingModel: "haiku" },
        enabled: true,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      lookupSession: (id) => getSession(db, id),
      // Naming uses the real Claude SDK. Only the subsequent work runtime
      // is stubbed: this acceptance check covers naming and its application.
      dispatch: {
        start: (session) => {
          dispatched = session;
        },
        resume: () => {},
        followUp: () => {},
        cleanup: () => {},
        fork: () => {},
      },
    });
    db.prepare("INSERT INTO provider_instances VALUES (?,?,?,?,?,?,?,?,?)").run(
      "claude-code",
      "claude-code",
      "local",
      "Claude terminal",
      "claude-pty",
      "{}",
      1,
      timestamp,
      timestamp,
    );
    const service = createProviderService({
      defaultProvider: provider,
      providersByInstanceId: new Map([["claude-code", provider]]),
    });
    const start = createLocalSessionStartAction({
      db: db as never,
      localHostId: "local",
      defaultCanvasId: "naming-live",
      now: () => timestamp,
      runtimeAdapters: () => ({ implemented: () => true }) as never,
      providerService: () => service,
      assertLocalWritable: () => {},
      assertRuntimeAllowed: () => {},
      upsertHost: () => ({ id: "local" }) as never,
      insertSession: (session) => insertSession(db, session),
      listCanvasNodes: () => listCanvasNodes(db),
      emitCanvasDelta: () => {},
      resolveLocalSessionContext: async () => context,
      createWorktreeContext: async (_base, request, _sessionId, title) => {
        branch = request.worktree?.branch;
        worktreeTitle = title;
        return context;
      },
    });
    try {
      const { session } = await start(
        {
          prompt,
          runtimeAdapter: "claude-code",
          providerInstanceId: "claude-code",
          worktree: { create: true },
        },
        { onProgress: (event) => progress.push(event.message) },
      );
      expect(session.title.length).toBeGreaterThan(2);
      expect(session.title).not.toBe(deriveSessionTitle(prompt));
      expect(getSession(db, session.id)?.title).toBe(session.title);
      expect(dispatched?.title).toBe(session.title);
      expect(worktreeTitle).toBe(session.title);
      expect(branch).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
      expect(branch!.length).toBeLessThanOrEqual(13);
      expect(progress.some((message) => message.includes("fallback"))).toBe(false);
      console.info(
        `[claude-sdk naming live] requestedModel=haiku persistedTitle=${session.title} branch=${branch}`,
      );
    } finally {
      db.close();
    }
  },
  60_000,
);

test.skipIf(!live)(
  "real Codex programmatic mode synthesizes a bounded session identity",
  async () => {
    const now = new Date().toISOString();
    const context: FilesystemContextRecord = {
      id: "live-session-naming",
      hostId: "local",
      path: process.cwd(),
      type: "repo_main",
      label: "agent-canvas",
      createdAt: now,
      lastUsedAt: now,
    };
    const identity = await synthesizeSessionIdentityWithHarness({
      prompt: "Fix session naming and keep worktree socket paths comfortably below the macOS limit",
      runtimeAdapter: "codex-cli",
      context,
    });

    expect(identity?.title.length).toBeGreaterThan(2);
    expect(identity?.title).not.toBe(
      deriveSessionTitle(
        "Fix session naming and keep worktree socket paths comfortably below the macOS limit",
      ),
    );
    expect(identity?.worktreeSlug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
    expect(identity?.worktreeSlug.length).toBeLessThanOrEqual(13);
    console.info(
      `[session naming live] model=${codexSessionNamingModel()} ${JSON.stringify(identity)}`,
    );
  },
  60_000,
);
