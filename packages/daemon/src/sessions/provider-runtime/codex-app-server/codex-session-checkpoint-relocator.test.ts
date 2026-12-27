import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { SessionRecord, SessionRelocationOperation } from "@agent-canvas/shared";
import type { SessionRelocationAdapterContext } from "../../relocation-adapters";
import {
  createCodexSessionCheckpointRelocator,
  createCodexRelocationAppServer,
  findCodexRolloutFileById,
  type CodexNormalizedHistoryItem,
  type CodexRelocationAppServer,
  type CodexRelocationHarness,
} from "./codex-session-checkpoint-relocator";

test("Codex 0.154.0 uses exact checkpoint mode by default", async () => {
  const setup = await fixture({ sourceVersion: "0.154.0", targetVersion: "0.154.0" });
  try {
    const snapshot = await setup.relocator().snapshot(setup.context);
    expect(snapshot.continuityMode).toBe("exact");
  } finally {
    await setup.cleanup();
  }
});

test("exact checkpoint preserves Codex identity without copying credentials or global config", async () => {
  const setup = await fixture();
  try {
    await writeFile(join(setup.sourceHome, "auth.json"), "source-secret", { mode: 0o600 });
    await writeFile(join(setup.sourceHome, "config.toml"), "model = 'host-global'", {
      mode: 0o600,
    });
    const activated: Record<string, unknown>[] = [];
    const relocator = setup.relocator({
      onTargetActivated: async (_context, metadata) => void activated.push(metadata),
    });

    await relocator.preflight(setup.context);
    await relocator.quiesce(setup.context);
    const snapshot = await relocator.snapshot(setup.context);
    expect(snapshot.continuityMode).toBe("exact");
    setup.context.operation.checkpointRef = snapshot.checkpointRef;
    const imported = await relocator.importCheckpoint(setup.context);
    expect(imported).toMatchObject({
      continuityMode: "exact",
      providerMetadata: { sourceThreadId: "source-thread", targetThreadId: "source-thread" },
    });
    setup.context.operation.importRef = imported.importRef;
    const validated = await relocator.validate(setup.context);
    expect(validated).toMatchObject({
      continuityMode: "exact",
      providerMetadata: { validationNonceSha256: expect.any(String) },
    });
    expect(findCodexRolloutFileById(setup.targetHome, "source-thread")).toBe("");
    expect(findCodexRolloutFileById(setup.sourceHome, "source-thread")).not.toBe("");
    setup.context.operation.targetPlacementEpoch += 1;
    await expect(relocator.activateTarget(setup.context)).rejects.toThrow("placement epoch");
    setup.context.operation.targetPlacementEpoch -= 1;
    await relocator.activateTarget(setup.context);
    await relocator.activateTarget(setup.context);

    expect(findCodexRolloutFileById(setup.targetHome, "source-thread")).not.toBe("");
    expect(await fileExists(join(setup.targetHome, "auth.json"))).toBe(false);
    expect(await fileExists(join(setup.targetHome, "config.toml"))).toBe(false);
    expect(activated).toHaveLength(2);
    expect(activated[0]).toMatchObject({
      continuityMode: "exact",
      targetThreadId: "source-thread",
    });
  } finally {
    await setup.cleanup();
  }
});

test("activation retries preserve native-appended rollout after an uncertain final acknowledgement", async () => {
  const setup = await fixture();
  let attempts = 0;
  try {
    const relocator = setup.relocator({
      onTargetActivated: async () => {
        if (++attempts === 1) throw new Error("lost acknowledgement");
      },
    });
    const snapshot = await relocator.snapshot(setup.context);
    setup.context.operation.checkpointRef = snapshot.checkpointRef;
    await relocator.importCheckpoint(setup.context);
    await relocator.validate(setup.context);
    await expect(relocator.activateTarget(setup.context)).rejects.toThrow("lost acknowledgement");
    const path = findCodexRolloutFileById(setup.targetHome, "source-thread");
    const before = await readFile(path);
    const receipt = JSON.parse(
      await readFile(
        join(setup.artifactRoot, setup.context.operation.id, "import-receipt.json"),
        "utf8",
      ),
    );
    expect(receipt.state).toBe("activating");
    await expect(relocator.rollbackTarget(setup.context)).rejects.toThrow("uncertain");
    const restarted = setup.relocator();
    expect(await restarted.activateTarget(setup.context)).toEqual({
      adapterSessionId: "source-thread",
    });
    expect((await readFile(path)).subarray(0, before.length).equals(before)).toBe(true);
    expect(
      JSON.parse(
        await readFile(
          join(setup.artifactRoot, setup.context.operation.id, "import-receipt.json"),
          "utf8",
        ),
      ).state,
    ).toBe("activated");
  } finally {
    await setup.cleanup();
  }
});

test("uncertain activation refuses changed target home and rewritten transcript without overwriting", async () => {
  const setup = await fixture();
  try {
    const relocator = setup.relocator({
      onTargetActivated: async () => {
        throw new Error("lost acknowledgement");
      },
    });
    const snapshot = await relocator.snapshot(setup.context);
    setup.context.operation.checkpointRef = snapshot.checkpointRef;
    await relocator.importCheckpoint(setup.context);
    await relocator.validate(setup.context);
    await expect(relocator.activateTarget(setup.context)).rejects.toThrow("lost acknowledgement");
    const previousHome = setup.targetHarness.codexHome;
    setup.targetHarness.codexHome = setup.sourceHome;
    await expect(relocator.activateTarget(setup.context)).rejects.toThrow("target home changed");
    setup.targetHarness.codexHome = previousHome;
    const path = findCodexRolloutFileById(previousHome, "source-thread");
    const changed = (await readFile(path, "utf8")).replace(
      "native question",
      "externally rewritten question",
    );
    await writeFile(path, changed);
    await expect(relocator.activateTarget(setup.context)).rejects.toThrow(
      "reconciliation is required",
    );
    expect(await readFile(path, "utf8")).toBe(changed);
  } finally {
    await setup.cleanup();
  }
});

test("native subprocess failure never publishes stderr from relocation RPC or version checks", async () => {
  const setup = await fixture();
  const appServer = createCodexRelocationAppServer();
  try {
    const harness = {
      ...setup.targetHarness,
      binaryPath: process.execPath,
      appServerArgs: [
        "-e",
        'process.stderr.write("private-prompt-phrase authorization=secret-value\\n"); setTimeout(() => process.exit(17), 20)',
      ],
    };
    let failure: unknown;
    try {
      await appServer.request(harness, "thread/read", {});
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).not.toContain("private-prompt-phrase");
    expect(String(failure)).not.toContain("secret-value");
    const executable = join(setup.root, "failing-codex");
    await writeFile(
      executable,
      '#!/bin/sh\nprintf "private-config-phrase password=secret-value" >&2\nexit 18\n',
      { mode: 0o700 },
    );
    try {
      await appServer.version({ ...harness, binaryPath: executable });
    } catch (error) {
      failure = error;
    }
    expect(String(failure)).toContain("exited with code 18");
    expect(String(failure)).not.toContain("private-config-phrase");
    expect(String(failure)).not.toContain("secret-value");
  } finally {
    await setup.cleanup();
  }
});

test("target-side incompatible Codex versions replay checkpoint history with a handoff", async () => {
  const setup = await fixture({ targetVersion: "0.145.0", sourceState: "valid" });
  try {
    const history: CodexNormalizedHistoryItem[] = [
      { role: "user", text: "normalized question" },
      { role: "assistant", text: "normalized answer" },
    ];
    const relocator = setup.relocator({ normalizedHistory: async () => history });
    const snapshot = await relocator.snapshot(setup.context);
    expect(snapshot).toMatchObject({
      continuityMode: "exact",
      providerMetadata: { sourceCliVersion: "0.144.1", targetCliVersion: "0.144.1" },
    });
    setup.context.operation.checkpointRef = snapshot.checkpointRef;
    const imported = await relocator.importCheckpoint(setup.context);
    expect(imported).toMatchObject({
      continuityMode: "replay",
      providerMetadata: {
        targetCliVersion: "0.145.0",
        exactUnsupportedReason: expect.stringContaining("fell back to replay"),
      },
    });
    expect(imported.providerMetadata?.targetThreadId).not.toBe("source-thread");

    const injection = setup.appServer.calls.find((call) => call.method === "thread/inject_items");
    expect(JSON.stringify(injection?.params)).toContain("native question");
    expect(JSON.stringify(injection?.params)).toContain("relocation handoff");
  } finally {
    await setup.cleanup();
  }
});

test("missing and corrupt source rollouts fall back to provider-native replay", async () => {
  for (const sourceState of ["missing", "corrupt"] as const) {
    const setup = await fixture({ sourceState });
    try {
      const relocator = setup.relocator({
        normalizedHistory: async () => [{ role: "user", text: `${sourceState} fallback` }],
      });
      const snapshot = await relocator.snapshot(setup.context);
      expect(snapshot).toMatchObject({
        continuityMode: "replay",
        providerMetadata: { exactUnsupportedReason: expect.stringContaining("rollout") },
      });
      setup.context.operation.checkpointRef = snapshot.checkpointRef;
      const imported = await relocator.importCheckpoint(setup.context);
      expect(imported.continuityMode).toBe("replay");
    } finally {
      await setup.cleanup();
    }
  }
});

test("a corrupt exact checkpoint payload falls back to replay at import", async () => {
  const setup = await fixture();
  try {
    const relocator = setup.relocator();
    const snapshot = await relocator.snapshot(setup.context);
    expect(snapshot.continuityMode).toBe("exact");
    setup.context.operation.checkpointRef = snapshot.checkpointRef;
    await writeFile(
      join(setup.artifactRoot, setup.context.operation.id, "checkpoint-rollout.jsonl"),
      "corrupt-after-snapshot",
    );

    const imported = await relocator.importCheckpoint(setup.context);
    expect(imported).toMatchObject({
      continuityMode: "replay",
      providerMetadata: { exactUnsupportedReason: expect.stringContaining("fell back to replay") },
    });
  } finally {
    await setup.cleanup();
  }
});

test("missing checkpoints fail closed and a tampered validation nonce is rejected", async () => {
  const setup = await fixture();
  try {
    const relocator = setup.relocator();
    setup.context.operation.checkpointRef = "codex-checkpoint-v1:relocation-1:missing";
    await expect(relocator.importCheckpoint(setup.context)).rejects.toThrow();

    const snapshot = await relocator.snapshot(setup.context);
    setup.context.operation.checkpointRef = snapshot.checkpointRef;
    await relocator.importCheckpoint(setup.context);
    const receiptPath = join(setup.artifactRoot, setup.context.operation.id, "import-receipt.json");
    const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as Record<string, unknown>;
    receipt.validationNonce = "tampered-nonce";
    await writeFile(receiptPath, JSON.stringify(receipt));
    await expect(relocator.validate(setup.context)).rejects.toThrow("validation nonce");
  } finally {
    await setup.cleanup();
  }
});

test("validation rejects a staged rollout changed after import", async () => {
  const setup = await fixture();
  try {
    const relocator = setup.relocator();
    const snapshot = await relocator.snapshot(setup.context);
    setup.context.operation.checkpointRef = snapshot.checkpointRef;
    const imported = await relocator.importCheckpoint(setup.context);
    const targetThreadId = String(imported.providerMetadata?.targetThreadId);
    const stagedHome = join(
      setup.artifactRoot,
      setup.context.operation.id,
      "target-stage",
      "codex-home",
    );
    const rolloutPath = findCodexRolloutFileById(stagedHome, targetThreadId);
    await appendLines(rolloutPath, [{ type: "tampered-after-import" }]);
    await expect(relocator.validate(setup.context)).rejects.toThrow("changed after import");
  } finally {
    await setup.cleanup();
  }
});

test("rollback cleanup and source resume are idempotent and allow a clean import retry", async () => {
  const setup = await fixture();
  let resumes = 0;
  try {
    const relocator = setup.relocator({
      resumeSource: async () => void (resumes += 1),
    });
    const snapshot = await relocator.snapshot(setup.context);
    setup.context.operation.checkpointRef = snapshot.checkpointRef;
    await relocator.importCheckpoint(setup.context);
    await relocator.rollbackTarget(setup.context);
    await relocator.rollbackTarget(setup.context);
    await relocator.resumeSource(setup.context);
    await relocator.resumeSource(setup.context);
    expect(resumes).toBe(2);
    expect(
      await fileExists(
        join(setup.artifactRoot, setup.context.operation.id, "target-stage", "codex-home"),
      ),
    ).toBe(false);

    const retried = await relocator.importCheckpoint(setup.context);
    expect(retried.continuityMode).toBe("exact");
  } finally {
    await setup.cleanup();
  }
});

async function fixture(
  options: {
    sourceVersion?: string;
    targetVersion?: string;
    sourceState?: "valid" | "missing" | "corrupt";
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-codex-relocation-"));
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
  const sourceVersion = options.sourceVersion ?? "0.144.1";
  const targetVersion = options.targetVersion ?? "0.144.1";
  if (options.sourceState !== "missing") {
    await seedRollout(
      sourceHome,
      "source-thread",
      sourceCwd,
      sourceVersion,
      options.sourceState === "corrupt",
    );
  }
  const sourceHarness: CodexRelocationHarness = {
    binaryPath: "/fake/codex-source",
    codexHome: sourceHome,
    cwd: sourceCwd,
  };
  const targetHarness: CodexRelocationHarness = {
    binaryPath: "/fake/codex-target",
    codexHome: targetHome,
    cwd: targetCwd,
  };
  const appServer = new FakeCodexAppServer(
    new Map([
      [resolve(sourceHome), sourceVersion],
      [resolve(targetHome), targetVersion],
    ]),
  );
  const session: SessionRecord = {
    id: "session-1",
    hostId: "source-host",
    placement: { ownerHostId: "source-host", epoch: 2 },
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "running",
    title: "Relocate Codex",
    prompt: "original prompt",
    adapterSessionId: "source-thread",
    createdAt: "2026-08-21T00:00:00.000Z",
    updatedAt: "2026-08-21T00:00:00.000Z",
  };
  const operation: SessionRelocationOperation = {
    id: "relocation-1",
    idempotencyKey: "relocate-once",
    sessionId: session.id,
    sourceHostId: "source-host",
    targetHostId: "target-host",
    basePlacementEpoch: 2,
    targetPlacementEpoch: 3,
    phase: "snapshotting",
    message: "test",
    attempt: 1,
    createdAt: "2026-08-21T00:00:00.000Z",
    updatedAt: "2026-08-21T00:00:00.000Z",
  };
  const context: SessionRelocationAdapterContext = {
    operation,
    session,
    signal: new AbortController().signal,
  };
  return {
    root,
    sourceHome,
    targetHome,
    artifactRoot,
    sourceHarness,
    targetHarness,
    appServer,
    context,
    relocator: (
      overrides: Partial<
        Pick<
          Parameters<typeof createCodexSessionCheckpointRelocator>[0],
          "normalizedHistory" | "resumeSource" | "onTargetActivated"
        >
      > = {},
    ) =>
      createCodexSessionCheckpointRelocator({
        artifactRoot,
        sourceHarness: () => sourceHarness,
        targetHarness: () => targetHarness,
        appServer,
        nonce: () => "validation-nonce",
        now: () => "2026-08-21T00:00:01.000Z",
        ...overrides,
      }),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

class FakeCodexAppServer implements CodexRelocationAppServer {
  calls: Array<{ codexHome: string; method: string; params: unknown }> = [];
  private nextThread = 1;

  constructor(private readonly versions: Map<string, string>) {}

  async version(harness: CodexRelocationHarness) {
    const direct = this.versions.get(resolve(harness.codexHome));
    if (direct) return direct;
    const targetVersion = Array.from(this.versions.entries()).find(([home]) =>
      resolve(harness.codexHome).startsWith(dirname(home)),
    )?.[1];
    return targetVersion ?? "0.144.1";
  }

  async request(harness: CodexRelocationHarness, method: string, params: unknown) {
    this.calls.push({ codexHome: harness.codexHome, method, params });
    const request = params as Record<string, unknown>;
    if (method === "thread/start") {
      const id = `replay-thread-${this.nextThread++}`;
      await seedRollout(harness.codexHome, id, harness.cwd, await this.version(harness), false);
      return { thread: { id, name: null, turns: [] } };
    }
    const threadId = String(request.threadId ?? "");
    const rolloutPath = findCodexRolloutFileById(harness.codexHome, threadId);
    if (!rolloutPath) throw new Error(`thread ${threadId} is missing`);
    if (method === "thread/read" || method === "thread/resume") {
      return readFakeThread(rolloutPath, threadId);
    }
    if (method === "thread/inject_items") {
      const items = Array.isArray(request.items) ? request.items : [];
      await appendLines(
        rolloutPath,
        items.map((item) => ({ type: "response_item", payload: item })),
      );
      return {};
    }
    if (method === "thread/name/set") {
      await appendLines(rolloutPath, [
        { type: "thread_name", payload: { name: String(request.name ?? "") } },
      ]);
      return {};
    }
    throw new Error(`Unexpected fake Codex method: ${method}`);
  }

  async createThreadWithItems(harness: CodexRelocationHarness, items: unknown[], name: string) {
    const started = (await this.request(harness, "thread/start", {})) as {
      thread: { id: string };
    };
    await this.request(harness, "thread/inject_items", {
      threadId: started.thread.id,
      items,
    });
    await this.request(harness, "thread/name/set", {
      threadId: started.thread.id,
      name,
    });
    return { threadId: started.thread.id };
  }
}

async function seedRollout(
  codexHome: string,
  threadId: string,
  cwd: string,
  version: string,
  corrupt: boolean,
) {
  const path = join(
    codexHome,
    "sessions",
    "2026",
    "08",
    "21",
    `rollout-2026-08-21T00-00-00-${threadId}.jsonl`,
  );
  await mkdir(dirname(path), { recursive: true });
  const lines = [
    {
      timestamp: "2026-08-21T00:00:00.000Z",
      type: "session_meta",
      payload: { id: threadId, session_id: threadId, cwd, cli_version: version },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "native question" }],
      },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "native answer" }],
      },
    },
  ];
  const text = `${lines.map((line) => JSON.stringify(line)).join("\n")}\n${
    corrupt ? "{not-json\n" : ""
  }`;
  await writeFile(path, text, { mode: 0o600 });
  return path;
}

async function appendLines(path: string, values: unknown[]) {
  const current = await readFile(path, "utf8");
  await writeFile(path, `${current}${values.map((value) => JSON.stringify(value)).join("\n")}\n`);
}

async function readFakeThread(path: string, threadId: string) {
  const lines = (await readFile(path, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const names = lines.filter((line) => line.type === "thread_name");
  const name = (names.at(-1)?.payload as { name?: string } | undefined)?.name ?? null;
  const items: unknown[] = [];
  for (const line of lines) {
    if (line.type !== "response_item") continue;
    const payload = line.payload as Record<string, unknown>;
    if (payload.type !== "message") continue;
    const content = Array.isArray(payload.content) ? payload.content : [];
    const text = content
      .map((item) => (item as { text?: unknown }).text)
      .filter((item): item is string => typeof item === "string")
      .join("\n");
    if (payload.role === "user") {
      items.push({ type: "userMessage", content: [{ type: "text", text }] });
    } else if (payload.role === "assistant") {
      items.push({ type: "agentMessage", text });
    }
  }
  return { thread: { id: threadId, name, turns: [{ items }] } };
}

async function fileExists(path: string) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
