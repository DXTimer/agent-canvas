import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  FilesystemContextRecord,
  RuntimeEvent,
  SessionRecord,
  SessionRelocationOperation,
} from "@agent-canvas/shared";
import type { SessionMessage, SessionStore } from "@anthropic-ai/claude-agent-sdk";
import {
  applyClaudeRelocationVersionPolicy,
  createClaudeSessionRelocator,
  latestLocalClaudeInterruptionReceipt,
  verifyLocalClaudeTranscript,
  waitForLocalClaudeTranscriptStable,
} from "./claude-session-relocator";
import {
  PortableClaudeSessionStore,
  claudeProjectKey,
  materializeClaudePtySession,
} from "./claude-relocation-session-store";
import type { SessionRelocationAdapterContext } from "./relocation-adapters";

const ADAPTER_SESSION_ID = "11111111-1111-4111-8111-111111111111";

test("Claude relocation version policy can only downgrade exact continuity", () => {
  const versions = {
    sdk: "0.3.202",
    claudeCode: "2.1.238",
    claudePty: "2.1.238",
  };
  expect(applyClaudeRelocationVersionPolicy(versions, {})).toEqual(versions);
  expect(
    applyClaudeRelocationVersionPolicy(versions, {
      AGENT_CANVAS_CLAUDE_RELOCATION_FORCE_REPLAY: "1",
    }),
  ).toEqual({
    sdk: "unknown-forced-replay",
    claudeCode: "unknown-forced-replay",
    claudePty: "unknown-forced-replay",
  });
});

test("Claude transcript verification rejects missing and corrupt native JSONL", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-claude-transcript-"));
  const project = join(root, "projects", "-source-worktree");
  await mkdir(project, { recursive: true });
  try {
    await expect(
      verifyLocalClaudeTranscript(ADAPTER_SESSION_ID, context("source-host", "/source"), root),
    ).rejects.toThrow("was not found");
    await writeFile(join(project, `${ADAPTER_SESSION_ID}.jsonl`), '{"type":"user"}\nnot-json\n');
    await expect(
      verifyLocalClaudeTranscript(ADAPTER_SESSION_ID, context("source-host", "/source"), root),
    ).rejects.toThrow("corrupt at line 2");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Claude transcript stability waits through a late final JSONL write", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-claude-transcript-stable-"));
  const project = join(root, "projects", "-source-worktree");
  const transcript = join(project, `${ADAPTER_SESSION_ID}.jsonl`);
  await mkdir(project, { recursive: true });
  await writeFile(transcript, '{"type":"user"}\n');
  let clock = 0;
  let polls = 0;
  try {
    await waitForLocalClaudeTranscriptStable(
      ADAPTER_SESSION_ID,
      context("source-host", "/source"),
      {
        explicitConfigDir: root,
        quietMs: 100,
        pollMs: 50,
        timeoutMs: 500,
        now: () => clock,
        sleep: async (milliseconds) => {
          clock += milliseconds;
          polls += 1;
          if (polls === 1) {
            await writeFile(transcript, '{"type":"user"}\n{"type":"assistant"}\n');
          }
        },
      },
    );
    expect(polls).toBe(3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Claude interruption receipt identifies the durable native JSONL boundary", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-claude-interruption-"));
  const project = join(root, "projects", "-source-worktree");
  await mkdir(project, { recursive: true });
  await writeFile(
    join(project, `${ADAPTER_SESSION_ID}.jsonl`),
    `${JSON.stringify({
      type: "user",
      uuid: "interrupt-entry",
      interruptedMessageId: "assistant-message",
      message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
    })}\n`,
  );
  try {
    await expect(
      latestLocalClaudeInterruptionReceipt(
        ADAPTER_SESSION_ID,
        context("source-host", "/source"),
        root,
      ),
    ).resolves.toBe("interrupt-entry:assistant-message");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function fixture(
  root: string,
  options: {
    verifyError?: string;
    sourceVersion?: string;
    targetVersion?: string;
    transport?: "claude-sdk" | "claude-pty";
  } = {},
) {
  const session: SessionRecord = {
    id: "session-1",
    hostId: "source-host",
    placement: { ownerHostId: "source-host", epoch: 4 },
    contextId: "context-1",
    runtimeAdapter: "claude-code",
    status: "running",
    title: "Relocate Claude",
    prompt: "Implement continuity",
    adapterSessionId: ADAPTER_SESSION_ID,
    createdAt: "2026-08-20T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
  };
  const operation: SessionRelocationOperation = {
    id: "operation-1",
    idempotencyKey: "once",
    sessionId: session.id,
    sourceHostId: "source-host",
    targetHostId: "target-host",
    basePlacementEpoch: 4,
    targetPlacementEpoch: 5,
    phase: "snapshotting",
    message: "snapshot",
    attempt: 1,
    createdAt: "2026-08-20T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
  };
  const sourceContext = context("source-host", "/source/worktree");
  const targetContext = context("target-host", "/target/worktree");
  const events: RuntimeEvent[] = [
    event("user", "Please preserve the current plan."),
    event("assistant", "The relocation core is implemented; provider continuity remains."),
  ];
  const activations: Array<{
    mode: "exact" | "replay";
    adapterSessionId: string;
    prompt?: string;
    store?: SessionStore;
  }> = [];
  const relocator = createClaudeSessionRelocator({
    stagingRoot: root,
    contextFor: (_context, hostId) =>
      hostId === "source-host"
        ? sourceContext
        : hostId === "target-host"
          ? targetContext
          : undefined,
    historyForSession: () => events,
    sourceVersions: () => ({
      sdk: options.sourceVersion ?? "0.3.238",
      claudeCode: "2.1.238",
      claudePty: options.sourceVersion ?? "2.1.238",
    }),
    targetVersions: () => ({
      sdk: options.targetVersion ?? "0.3.238",
      claudeCode: "2.1.238",
      claudePty: options.targetVersion ?? "2.1.238",
    }),
    transportFor: () => options.transport ?? "claude-sdk",
    verifySourceTranscript: async () => {
      if (options.verifyError) throw new Error(options.verifyError);
    },
    importToStore: async (sessionId, store) => {
      await store.append({ projectKey: "source-project", sessionId }, transcriptEntries(sessionId));
    },
    readMessages: async (sessionId) => transcriptMessages(sessionId),
    activateTarget: async (_context, activation) => {
      const adapterSessionId =
        activation.continuityMode === "exact"
          ? activation.adapterSessionId
          : "22222222-2222-4222-8222-222222222222";
      activations.push({
        mode: activation.continuityMode,
        adapterSessionId,
        prompt: activation.replayPrompt,
        store: activation.sessionStore,
      });
      return { adapterSessionId };
    },
    nonce: () => "validation-nonce",
  });
  return {
    relocator,
    session,
    operation,
    context: { operation, session, signal: new AbortController().signal },
    activations,
  };
}

test("Claude exact checkpoint round-trips SDK SessionStore and adapterSessionId", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-claude-relocation-"));
  try {
    const value = fixture(root);
    const snapshot = await value.relocator.snapshot(value.context);
    expect(snapshot).toMatchObject({
      checkpointRef: "session-relocation-checkpoint:v1:operation-1:1",
      continuityMode: "exact",
      providerMetadata: {
        sourceAdapterSessionId: ADAPTER_SESSION_ID,
        targetPlacementEpoch: 5,
        provider: { format: "claude-session-store@1" },
      },
    });
    const importing = withMode(value.context, "exact", "importing");
    expect(await value.relocator.importCheckpoint(importing)).toMatchObject({
      continuityMode: "exact",
    });
    const validating = withMode(value.context, "exact", "validating");
    expect(await value.relocator.validate(validating)).toMatchObject({
      validationRef: expect.stringContaining("nonce:validation-nonce"),
    });
    const activated = await value.relocator.activateTarget(
      withMode(value.context, "exact", "committing"),
    );
    expect(activated).toEqual({ adapterSessionId: ADAPTER_SESSION_ID });
    const store = value.activations[0]?.store;
    expect(
      await store?.load({
        projectKey: "different-target-project",
        sessionId: ADAPTER_SESSION_ID,
      }),
    ).toHaveLength(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Claude PTY exact checkpoint preserves native JSONL transport metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-claude-relocation-"));
  try {
    const value = fixture(root, { transport: "claude-pty" });
    expect(await value.relocator.snapshot(value.context)).toMatchObject({
      continuityMode: "exact",
      providerMetadata: {
        provider: {
          transport: "claude-pty",
          format: "claude-native-jsonl@1",
          version: "2.1.238",
        },
      },
    });
    expect(
      await value.relocator.importCheckpoint(withMode(value.context, "exact", "importing")),
    ).toMatchObject({ continuityMode: "exact" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("portable Claude store materializes the native PTY transcript under target cwd", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-claude-pty-import-"));
  const cwd = join(root, "target worktree");
  const configDir = join(root, "claude-config");
  await mkdir(cwd, { recursive: true });
  try {
    const store = new PortableClaudeSessionStore();
    await store.append(
      { projectKey: "source-project", sessionId: ADAPTER_SESSION_ID },
      transcriptEntries(ADAPTER_SESSION_ID),
    );
    await store.append(
      {
        projectKey: "source-project",
        sessionId: ADAPTER_SESSION_ID,
        subpath: "subagents/agent-abc",
      },
      [{ type: "assistant", uuid: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }],
    );
    const result = await materializeClaudePtySession({
      store,
      sessionId: ADAPTER_SESSION_ID,
      cwd,
      configDir,
    });
    const projectKey = await claudeProjectKey(cwd);
    expect(result.transcriptPath).toBe(
      join(configDir, "projects", projectKey, `${ADAPTER_SESSION_ID}.jsonl`),
    );
    expect((await readFile(result.transcriptPath, "utf8")).trim().split("\n")).toHaveLength(2);
    expect(
      await readFile(
        join(configDir, "projects", projectKey, ADAPTER_SESSION_ID, "subagents", "agent-abc.jsonl"),
        "utf8",
      ),
    ).toContain("cccccccc-cccc-4ccc-8ccc-cccccccccccc");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const transcriptFailure of ["transcript missing", "transcript corrupt at line 3"]) {
  test(`Claude ${transcriptFailure} uses normalized replay continuity`, async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-canvas-claude-relocation-"));
    try {
      const value = fixture(root, { verifyError: transcriptFailure });
      expect(await value.relocator.snapshot(value.context)).toMatchObject({
        continuityMode: "replay",
      });
      const importing = withMode(value.context, "replay", "importing");
      expect(await value.relocator.importCheckpoint(importing)).toMatchObject({
        continuityMode: "replay",
      });
      await value.relocator.validate(withMode(value.context, "replay", "validating"));
      const activated = await value.relocator.activateTarget(
        withMode(value.context, "replay", "committing"),
      );
      expect(activated?.adapterSessionId).not.toBe(ADAPTER_SESSION_ID);
      expect(value.activations[0]?.prompt).toContain("Please preserve the current plan.");
      expect(value.activations[0]?.prompt).toContain("<handoff-summary>");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("Claude provider version mismatch downgrades an exact checkpoint to replay", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-claude-relocation-"));
  try {
    const value = fixture(root, { targetVersion: "0.4.0" });
    expect(await value.relocator.snapshot(value.context)).toMatchObject({
      continuityMode: "exact",
    });
    expect(
      await value.relocator.importCheckpoint(withMode(value.context, "exact", "importing")),
    ).toMatchObject({ continuityMode: "replay" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Claude unknown provider versions never claim exact continuity", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-claude-relocation-"));
  try {
    const value = fixture(root, {
      transport: "claude-pty",
      sourceVersion: "unknown",
      targetVersion: "unknown",
    });
    expect(await value.relocator.snapshot(value.context)).toMatchObject({
      continuityMode: "exact",
    });
    expect(
      await value.relocator.importCheckpoint(withMode(value.context, "exact", "importing")),
    ).toMatchObject({ continuityMode: "replay" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Claude unknown target version cannot claim exact continuity", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-claude-relocation-"));
  try {
    const value = fixture(root, { targetVersion: "unknown" });
    expect(await value.relocator.snapshot(value.context)).toMatchObject({
      continuityMode: "exact",
    });
    expect(
      await value.relocator.importCheckpoint(withMode(value.context, "exact", "importing")),
    ).toMatchObject({ continuityMode: "replay" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function context(hostId: string, path: string): FilesystemContextRecord {
  return {
    id: `context-${hostId}`,
    hostId,
    path,
    type: "repo_worktree",
    label: hostId,
    createdAt: "2026-08-20T00:00:00.000Z",
    lastUsedAt: "2026-08-20T00:00:00.000Z",
  };
}

function event(role: "user" | "assistant", text: string): RuntimeEvent {
  return {
    type: "message_chunk",
    role,
    text,
    sessionId: "session-1",
    providerInstanceId: "claude-sdk",
    providerKind: "claude-code",
    timestamp: "2026-08-20T00:00:00.000Z",
  };
}

function transcriptEntries(sessionId: string) {
  return [
    {
      type: "user",
      uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      sessionId,
      message: { role: "user", content: "Continue the exact session." },
    },
    {
      type: "assistant",
      uuid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      sessionId,
      message: { role: "assistant", content: [{ type: "text", text: "Ready." }] },
    },
  ];
}

function transcriptMessages(sessionId: string): SessionMessage[] {
  return transcriptEntries(sessionId).map((entry) => ({
    type: entry.type as "user" | "assistant",
    uuid: entry.uuid,
    session_id: sessionId,
    message: entry.message,
    parent_tool_use_id: null,
    parent_agent_id: null,
  }));
}

function withMode(
  context: SessionRelocationAdapterContext,
  continuityMode: "exact" | "replay",
  phase: SessionRelocationOperation["phase"],
): SessionRelocationAdapterContext {
  return {
    ...context,
    operation: { ...context.operation, phase, continuityMode },
  };
}
