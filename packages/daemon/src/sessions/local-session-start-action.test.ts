import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { FilesystemContextRecord, StartSessionRequest } from "@agent-canvas/shared";
import { listCanvasNodes } from "../canvas/store";
import { initializeDaemonDatabase } from "../db/schema";
import {
  createLocalSessionStartAction,
  normalizeLaunchOptions,
  resolveSessionContextMode,
} from "./local-session-start-action";
import { sessionFromRow } from "./records";

const base: StartSessionRequest = { runtimeAdapter: "codex-cli", prompt: "Work" };

test("a per-session model survives normalization and database hydration", () => {
  const options = normalizeLaunchOptions({ model: " haiku " });
  expect(options).toEqual({ model: "haiku" });
  expect(
    sessionFromRow({ launch_options_json: JSON.stringify(options) }).launchOptions?.model,
  ).toBe("haiku");
  expect(normalizeLaunchOptions({ model: " " })).toBeUndefined();
  expect(() => normalizeLaunchOptions({ model: 123 } as never)).toThrow(
    "Session model must be a string",
  );
});

test("session context mode is explicit and rejects incoherent pinned/live combinations", () => {
  expect(resolveSessionContextMode(base)).toBe("pinned");
  expect(
    resolveSessionContextMode({
      ...base,
      liveCapabilities: [
        { integrationInstanceId: "postgresql-live", capabilityProfileIds: ["read-query"] },
      ],
    }),
  ).toBe("live");
  expect(
    resolveSessionContextMode({
      ...base,
      contextPackageId: "package-1",
      liveCapabilities: [
        { integrationInstanceId: "postgresql-live", capabilityProfileIds: ["read-query"] },
      ],
    }),
  ).toBe("hybrid");
  expect(() =>
    resolveSessionContextMode({
      ...base,
      contextMode: "pinned",
      liveCapabilities: [
        { integrationInstanceId: "postgresql-live", capabilityProfileIds: ["read-query"] },
      ],
    }),
  ).toThrow("Pinned context");
  expect(() =>
    resolveSessionContextMode({ ...base, contextMode: "hybrid", contextPackageId: "package-1" }),
  ).toThrow("Hybrid context");
});

test("starting a local session initializes its internal default canvas without a canvas API visit", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare("INSERT INTO provider_instances VALUES (?,?,?,?,?,?,?,?,?)").run(
    "codex-app-server",
    "codex-cli",
    "host-1",
    "Codex",
    "codex-app-server",
    "{}",
    1,
    "now",
    "now",
  );
  const context = {
    id: "context-1",
    hostId: "host-1",
    path: "/tmp/context-1",
  } as FilesystemContextRecord;
  const start = createLocalSessionStartAction({
    db: db as never,
    localHostId: "host-1",
    defaultCanvasId: "local-phase-1",
    now: () => "2026-09-09T00:00:00.000Z",
    runtimeAdapters: () => ({ implemented: () => true }) as never,
    providerService: () => ({ start: () => undefined }) as never,
    assertLocalWritable: () => undefined,
    assertRuntimeAllowed: () => undefined,
    upsertHost: () => ({ id: "host-1" }) as never,
    insertSession: () => undefined,
    listCanvasNodes: () => listCanvasNodes(db),
    emitCanvasDelta: () => undefined,
    createWorktreeContext: async () => context,
    resolveLocalSessionContext: async () => context,
  });

  const result = await start({
    runtimeAdapter: "codex-cli",
    contextId: context.id,
    title: "Standalone workflow executor",
    prompt: "Return a structured workflow result.",
  });

  expect(db.prepare("SELECT id FROM canvases WHERE id = 'local-phase-1'").get()).toEqual({
    id: "local-phase-1",
  });
  expect(result.node.canvasId).toBe("local-phase-1");
  db.close();
});

test("binds prepared session authority before the provider can snapshot its tools", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare("INSERT INTO provider_instances VALUES (?,?,?,?,?,?,?,?,?)").run(
    "codex-app-server",
    "codex-cli",
    "host-1",
    "Codex",
    "codex-app-server",
    "{}",
    1,
    "now",
    "now",
  );
  const context = {
    id: "context-1",
    hostId: "host-1",
    path: "/tmp/context-1",
  } as FilesystemContextRecord;
  const order: string[] = [];
  const start = createLocalSessionStartAction({
    db: db as never,
    localHostId: "host-1",
    defaultCanvasId: "local-phase-1",
    now: () => "2026-09-09T00:00:00.000Z",
    runtimeAdapters: () => ({ implemented: () => true }) as never,
    providerService: () =>
      ({
        start: () => {
          order.push("provider");
          expect(order).toEqual(["overlay", "insert", "bind", "provider"]);
        },
      }) as never,
    assertLocalWritable: () => undefined,
    assertRuntimeAllowed: () => undefined,
    upsertHost: () => ({ id: "host-1" }) as never,
    insertSession: () => order.push("insert"),
    listCanvasNodes: () => listCanvasNodes(db),
    emitCanvasDelta: () => undefined,
    createWorktreeContext: async () => context,
    resolveLocalSessionContext: async () => context,
    prepareLibraryOverlay: () => {
      order.push("overlay");
      return {
        orchestrationCapabilityId: "capability-1",
        rollback: () => order.push("rollback"),
      };
    },
    beforeProviderStart: ({ orchestrationCapabilityId }) => {
      expect(orchestrationCapabilityId).toBe("capability-1");
      order.push("bind");
    },
  });

  await start({
    runtimeAdapter: "codex-cli",
    contextId: context.id,
    title: "Extraction author",
    prompt: "Extract one workflow.",
  });

  expect(order).toEqual(["overlay", "insert", "bind", "provider"]);
  db.close();
});

test("never starts a provider when pre-start authority binding fails", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare("INSERT INTO provider_instances VALUES (?,?,?,?,?,?,?,?,?)").run(
    "codex-app-server",
    "codex-cli",
    "host-1",
    "Codex",
    "codex-app-server",
    "{}",
    1,
    "now",
    "now",
  );
  const context = {
    id: "context-1",
    hostId: "host-1",
    path: "/tmp/context-1",
  } as FilesystemContextRecord;
  let providerStarts = 0;
  let rollbacks = 0;
  const start = createLocalSessionStartAction({
    db: db as never,
    localHostId: "host-1",
    defaultCanvasId: "local-phase-1",
    now: () => "2026-09-09T00:00:00.000Z",
    runtimeAdapters: () => ({ implemented: () => true }) as never,
    providerService: () =>
      ({
        start: () => {
          providerStarts += 1;
        },
      }) as never,
    assertLocalWritable: () => undefined,
    assertRuntimeAllowed: () => undefined,
    upsertHost: () => ({ id: "host-1" }) as never,
    insertSession: () => undefined,
    listCanvasNodes: () => listCanvasNodes(db),
    emitCanvasDelta: () => undefined,
    createWorktreeContext: async () => context,
    resolveLocalSessionContext: async () => context,
    prepareLibraryOverlay: () => ({
      orchestrationCapabilityId: "capability-1",
      rollback: () => {
        rollbacks += 1;
      },
    }),
    beforeProviderStart: () => {
      throw new Error("injected extraction bind failure");
    },
  });

  await expect(
    start({
      runtimeAdapter: "codex-cli",
      contextId: context.id,
      title: "Extraction author",
      prompt: "Extract one workflow.",
    }),
  ).rejects.toThrow("injected extraction bind failure");
  expect(providerStarts).toBe(0);
  expect(rollbacks).toBe(1);
  db.close();
});

test("retired and missing profiles fail before context creation or provider launch", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  for (const [id, kind, transport] of [
    ["old-codex", "codex-cli", "codex-json"],
    ["old-claude", "claude-code", "acp"],
  ])
    db.prepare("INSERT INTO provider_instances VALUES (?,?,?,?,?,?,?,?,?)").run(
      id,
      kind,
      "host-1",
      id,
      transport,
      "{}",
      1,
      "now",
      "now",
    );
  const effects: string[] = [];
  const start = createLocalSessionStartAction({
    db: db as never,
    localHostId: "host-1",
    defaultCanvasId: "canvas",
    now: () => "now",
    runtimeAdapters: () => ({ implemented: () => true }) as never,
    providerService: () => ({ start: () => effects.push("launch") }) as never,
    assertLocalWritable: () => {},
    assertRuntimeAllowed: () => {},
    upsertHost: () => ({ id: "host-1" }) as never,
    insertSession: () => effects.push("insert"),
    listCanvasNodes: () => [],
    emitCanvasDelta: () => {},
    resolveLocalSessionContext: async () => {
      effects.push("context");
      return {} as FilesystemContextRecord;
    },
    createWorktreeContext: async () => {
      effects.push("worktree");
      return {} as FilesystemContextRecord;
    },
  });
  try {
    for (const [runtimeAdapter, providerInstanceId] of [
      ["codex-cli", "old-codex"],
      ["claude-code", "old-claude"],
      ["codex-cli", "missing"],
    ] as const)
      await expect(
        start({ runtimeAdapter, providerInstanceId, prompt: "work", worktree: { create: true } }),
      ).rejects.toThrow("No enabled supported provider profile");
    expect(effects).toEqual([]);
    expect(db.prepare("SELECT count(*) n FROM sessions").get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
});
