import { describe, expect, test } from "bun:test";
import type {
  FilesystemContextRecord,
  ForkSessionRequest,
  ProviderInstanceRecord,
  RuntimeEvent,
  SessionRecord,
  StartSessionRequest,
} from "@agent-canvas/shared";
import { encodeTerminalInput } from "../../terminal/input";
import { createCliRuntimeProvider, type CliRuntimeDispatch } from "./cli-runtime-provider";
import { projectRuntimeEvent } from "./normalized-event-projection";
import { createProviderService, type ProviderService } from "./provider-service";

type StartCall = {
  session: SessionRecord;
  context: FilesystemContextRecord;
  request: StartSessionRequest;
};
type ResumeCall = { session: SessionRecord; context: FilesystemContextRecord };
type FollowUpCall = { session: SessionRecord; text: string };
type CleanupCall = { session: SessionRecord };
type ForkCall = {
  parentSession: SessionRecord;
  childSession: SessionRecord;
  context: FilesystemContextRecord;
  request: ForkSessionRequest;
};

function createSpyDispatch() {
  const startCalls: StartCall[] = [];
  const resumeCalls: ResumeCall[] = [];
  const followUpCalls: FollowUpCall[] = [];
  const cleanupCalls: CleanupCall[] = [];
  const forkCalls: ForkCall[] = [];

  const dispatch: CliRuntimeDispatch = {
    start: (session, context, request) => {
      startCalls.push({ session, context, request });
    },
    resume: (session, context) => {
      resumeCalls.push({ session, context });
    },
    followUp: (session, text) => {
      followUpCalls.push({ session, text });
    },
    cleanup: (session) => {
      cleanupCalls.push({ session });
    },
    fork: (parentSession, childSession, context, request) => {
      forkCalls.push({ parentSession, childSession, context, request });
    },
  };

  return { dispatch, startCalls, resumeCalls, followUpCalls, cleanupCalls, forkCalls };
}

function sessionRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "session-1",
    hostId: "host-1",
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "created",
    title: "Test session",
    prompt: "do a thing",
    createdAt: "2026-07-04T00:00:00.000Z",
    updatedAt: "2026-07-04T00:00:00.000Z",
    ...overrides,
  };
}

function contextRecord(): FilesystemContextRecord {
  return {
    id: "context-1",
    hostId: "host-1",
    path: "/tmp/context-1",
    type: "arbitrary_directory",
    label: "context-1",
    createdAt: "2026-07-04T00:00:00.000Z",
    lastUsedAt: "2026-07-04T00:00:00.000Z",
  };
}

const instance: ProviderInstanceRecord = {
  id: "cli-test",
  kind: "codex-cli",
  hostId: "host-1",
  label: "CLI runtime (test)",
  transport: "codex-pty",
  config: {},
  enabled: true,
  createdAt: "2026-07-04T00:00:00.000Z",
  updatedAt: "2026-07-04T00:00:00.000Z",
};

type TerminalWrite = { sessionId: string; bytes: string };

function buildService(session: SessionRecord) {
  const spy = createSpyDispatch();
  const sessions = new Map<string, SessionRecord>([[session.id, session]]);
  const terminalWrites: TerminalWrite[] = [];
  const provider = createCliRuntimeProvider({
    instance,
    dispatch: spy.dispatch,
    lookupSession: (id) => sessions.get(id),
    writeTerminalInput: (sessionId, bytes) => {
      terminalWrites.push({ sessionId, bytes });
      return true;
    },
    now: () => "2026-07-04T00:00:00.000Z",
  });
  const service = createProviderService({ defaultProvider: provider });
  return { spy, sessions, provider, service, terminalWrites };
}

test("owned transcript recovery can retire waits after a native continuation ID change without trusting unrelated roots", () => {
  const session = sessionRecord({ runtimeAdapter: "claude-code", adapterSessionId: "original" });
  const { provider } = buildService(session);
  const events: RuntimeEvent[] = [];
  provider.onEvent((event) => events.push(event));
  const entry = {
    type: "assistant",
    sessionId: "continued-native",
    message: { id: "native-final", model: "claude", stop_reason: "end_turn", content: [] },
  };
  provider.ingestClaudeTranscriptEntry(session.id, entry, "owned-source", {
    runtimeStatusOnly: true,
    rootWaitsMayResolve: true,
  });
  expect(
    events.some((event) => event.type === "runtime_observation" && event.rootWaitsResolved),
  ).toBe(false);
  events.length = 0;
  provider.ingestClaudeTranscriptEntry(session.id, entry, "owned-source", {
    runtimeStatusOnly: true,
    rootWaitsMayResolve: true,
    ownedTranscript: true,
  });
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "runtime_observation",
      threadId: "original",
      rootWaitsResolved: true,
    }),
  );
  events.length = 0;
  provider.ingestClaudeTranscriptEntry(
    session.id,
    { ...entry, isSidechain: true, agentId: "child" },
    "child-source",
    { rootWaitsMayResolve: true, ownedTranscript: true },
  );
  expect(
    events.some((event) => event.type === "runtime_observation" && event.rootWaitsResolved),
  ).toBe(false);
});

describe("ProviderService + CliRuntimeProvider parity", () => {
  test("an adopted Claude attach exit reports lost observation without finishing its worker", () => {
    const session = sessionRecord({
      runtimeAdapter: "claude-code",
      status: "running",
      externalClaudeBackground: { backgroundId: "worker-1", configDir: "/tmp/claude-profile" },
    });
    const { provider } = buildService(session);
    const events: RuntimeEvent[] = [];
    provider.onEvent((event) => events.push(event));
    for (const exitCode of [0, 1, null]) provider.ingestTerminalExit(session.id, exitCode);
    expect(events).toHaveLength(3);
    for (const event of events) {
      expect(event).toMatchObject({
        type: "runtime_observation",
        source: "claude-agents",
        activity: "unavailable",
      });
      expect("attention" in event).toBe(false);
      expect(projectRuntimeEvent(event)).toBeNull();
    }
    expect(session.status).toBe("running");
  });

  test("ordinary terminal exits still report the owning process lifecycle", () => {
    const session = sessionRecord({ runtimeAdapter: "claude-code", status: "running" });
    const { provider } = buildService(session);
    const events: RuntimeEvent[] = [];
    provider.onEvent((event) => events.push(event));
    provider.ingestTerminalExit(session.id, 0);
    provider.ingestTerminalExit(session.id, 1);
    expect(events).toEqual([
      expect.objectContaining({ type: "session_status", status: "finished" }),
      expect.objectContaining({ type: "session_status", status: "failed" }),
    ]);
  });

  test("start() invokes the underlying dispatch.start exactly once with the same args", () => {
    const session = sessionRecord();
    const context = contextRecord();
    const request: StartSessionRequest = {
      runtimeAdapter: "codex-cli",
      prompt: "do a thing",
      mode: "real",
    };
    const { spy, service } = buildService(session);

    const binding = service.start(session, context, request);

    expect(spy.startCalls).toHaveLength(1);
    expect(spy.startCalls[0]!.session).toBe(session);
    expect(spy.startCalls[0]!.context).toBe(context);
    expect(spy.startCalls[0]!.request).toBe(request);
    expect(spy.followUpCalls).toHaveLength(0);
    expect(binding.sessionId).toBe(session.id);
    // The binding routes by the session's default-instance id (kind slug), not
    // the wrapping provider's representative instance id.
    expect(binding.providerInstanceId).toBe("cli-test");
    expect(service.getBinding(session.id)).toEqual(binding);
  });

  test("followUp() routes to dispatch.followUp with the same session and text", () => {
    const session = sessionRecord();
    const { spy, service } = buildService(session);

    service.followUp(session, "next turn");

    expect(spy.followUpCalls).toHaveLength(1);
    expect(spy.followUpCalls[0]!.session).toBe(session);
    expect(spy.followUpCalls[0]!.text).toBe("next turn");
  });

  test("resume() routes to the promptless dispatch operation", async () => {
    const session = sessionRecord({ adapterSessionId: "native-session-1" });
    const context = contextRecord();
    const { spy, service } = buildService(session);

    await service.resume(session, context);

    expect(spy.resumeCalls).toEqual([{ session, context }]);
    expect(spy.followUpCalls).toHaveLength(0);
  });

  test("stop() routes to dispatch.cleanup with the same session", () => {
    const session = sessionRecord();
    const { spy, service } = buildService(session);

    void service.stop(session);

    expect(spy.cleanupCalls).toHaveLength(1);
    expect(spy.cleanupCalls[0]!.session).toBe(session);
  });

  test("fork() routes to dispatch.fork with parent, child, context and fork request", () => {
    const parent = sessionRecord({ id: "parent-1" });
    const child = sessionRecord({ id: "child-1", parentSessionId: "parent-1" });
    const context = contextRecord();
    const forkRequest: ForkSessionRequest = { prompt: "fork prompt", title: "child title" };

    const spy = createSpyDispatch();
    const sessions = new Map<string, SessionRecord>([
      [parent.id, parent],
      [child.id, child],
    ]);
    const provider = createCliRuntimeProvider({
      instance,
      dispatch: spy.dispatch,
      lookupSession: (id) => sessions.get(id),
      now: () => "2026-07-04T00:00:00.000Z",
    });
    const service = createProviderService({ defaultProvider: provider });

    const binding = service.fork(parent, child, context, forkRequest);

    expect(spy.forkCalls).toHaveLength(1);
    expect(spy.forkCalls[0]!.parentSession).toBe(parent);
    expect(spy.forkCalls[0]!.childSession).toBe(child);
    expect(spy.forkCalls[0]!.context).toBe(context);
    expect(spy.forkCalls[0]!.request.prompt).toBe("fork prompt");
    expect(spy.forkCalls[0]!.request.title).toBe("child title");
    expect(binding?.sessionId).toBe(child.id);
  });

  test("capabilities() reports structuredApprovals === false", () => {
    const session = sessionRecord();
    const { provider, service } = buildService(session);

    expect(provider.capabilities().structuredApprovals).toBe(false);
    expect(service.providerFor(session).capabilities().structuredApprovals).toBe(false);
  });

  test("ingestClaudeHookRecord emits a mapped RuntimeEvent through onEvent", () => {
    const session = sessionRecord();
    const { provider } = buildService(session);

    const events: RuntimeEvent[] = [];
    provider.onEvent((event) => events.push(event));

    provider.ingestClaudeHookRecord(session.id, {
      input: { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu_1" },
    });

    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("tool_call");
    if (events[0]!.type !== "tool_call") throw new Error("narrow");
    expect(events[0]!.name).toBe("Bash");
    expect(events[0]!.sessionId).toBe(session.id);
    // providerInstanceId is derived from the session's adapter kind ("codex-cli").
    expect(events[0]!.providerInstanceId).toBe("cli-test");
    expect(events[0]!.providerKind).toBe("codex-cli");
  });

  test("ingestCodexJsonEvent emits mapped RuntimeEvents through onEvent", () => {
    const session = sessionRecord();
    const { provider } = buildService(session);

    const types: string[] = [];
    provider.onEvent((event) => types.push(event.type));

    provider.ingestCodexJsonEvent(session.id, {
      type: "turn.completed",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });

    expect(types).toEqual(["turn_finished", "usage"]);
  });

  test("native Codex PTY transcript owns turn boundaries and keeps stable replay identities", () => {
    const session = sessionRecord({ adapterSessionId: "native-thread" });
    const { provider } = buildService(session);
    const events: RuntimeEvent[] = [];
    provider.onEvent((event) => events.push(event));
    const started = {
      type: "event_msg",
      timestamp: "2026-10-04T10:28:11.150Z",
      payload: { type: "task_started", turn_id: "native-turn" },
    };
    const reply = {
      type: "response_item",
      timestamp: "2026-10-04T10:28:15.985Z",
      payload: {
        type: "message",
        id: "native-message",
        role: "assistant",
        content: [{ type: "output_text", text: "PTY_READY" }],
      },
    };
    provider.ingestCodexRolloutEntry(session.id, started, "rollout:1:1");
    provider.ingestCodexRolloutEntry(session.id, reply, "rollout:1:2");
    provider.ingestCodexRolloutEntry(
      session.id,
      {
        type: "event_msg",
        payload: { type: "item_completed", item: { type: "AgentMessage", text: "PTY_READY" } },
      },
      "rollout:1:3",
    );
    provider.ingestCodexRolloutEntry(
      session.id,
      { type: "event_msg", payload: { type: "task_complete", turn_id: "native-turn" } },
      "rollout:1:4",
    );
    expect(events.map((e) => e.type)).toEqual(["turn_started", "message_chunk", "turn_finished"]);
    expect(events.every((e) => e.threadId === "native-thread" && e.turnId === "native-turn")).toBe(
      true,
    );
    expect(events[1]).toMatchObject({
      text: "PTY_READY",
      contentMode: "snapshot",
      itemId: "native-message",
      timestamp: reply.timestamp,
    });
    provider.ingestCodexRolloutEntry(session.id, reply, "rollout:1:2");
    expect(events.at(-1)?.eventId).toBe(events[1]?.eventId);
  });

  test("native PTY messages without IDs keep distinct stable occurrences and native final markers", () => {
    const session = sessionRecord({ adapterSessionId: "native-thread" });
    const { provider } = buildService(session);
    const events: RuntimeEvent[] = [];
    provider.onEvent((event) => events.push(event));
    provider.ingestCodexRolloutEntry(
      session.id,
      {
        type: "event_msg",
        payload: { type: "task_started", turn_id: "turn" },
      },
      "native:0",
    );
    const entry = (channel: string, text: string) => ({
      type: "response_item",
      payload: {
        type: "message",
        id: null,
        role: "assistant",
        channel,
        content: [{ type: "output_text", text }],
      },
    });
    provider.ingestCodexRolloutEntry(session.id, entry("commentary", "Working"), "native:1");
    provider.ingestCodexRolloutEntry(session.id, entry("final", "Done"), "native:2");
    provider.ingestCodexRolloutEntry(
      session.id,
      {
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "turn", last_agent_message: "Done" },
      },
      "native:3",
    );
    expect(events[1]).toMatchObject({ type: "message_chunk", messagePhase: "commentary" });
    expect(events[2]).toMatchObject({ type: "message_chunk", messagePhase: "final_answer" });
    expect(events[1]?.itemId).not.toBe(events[2]?.itemId);
    expect(events[3]).toMatchObject({ type: "turn_finished", assistantTextSnapshot: "Done" });
    provider.ingestCodexRolloutEntry(session.id, entry("final", "Done"), "native:2");
    expect(events.at(-1)?.itemId).toBe(events[2]?.itemId);
    expect(events.at(-1)?.eventId).toBe(events[2]?.eventId);
  });

  test("ingestPtyChunk demotes a permission-looking chunk to a notice (no phantom approval)", () => {
    const session = sessionRecord();
    const { provider } = buildService(session);

    const events: RuntimeEvent[] = [];
    provider.onEvent((event) => events.push(event));

    provider.ingestPtyChunk(session.id, "Claude needs your permission to run Bash. Approve? (y/n)");

    // A PTY chunk that merely looks like a permission prompt no longer mints an
    // approval_request (the composer is gated off for PTY anyway, but a phantom
    // approval used to persist and stick the timeline at "pending approval N/M").
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("notice");
    expect(events[0]!.sessionId).toBe(session.id);
    expect(events[0]!.providerInstanceId).toBe("cli-test");
  });

  test("ingestPtyChunk still surfaces the folder-trust prompt as an approval_request", () => {
    const session = sessionRecord();
    const { provider } = buildService(session);

    const events: RuntimeEvent[] = [];
    provider.onEvent((event) => events.push(event));

    provider.ingestPtyChunk(
      session.id,
      "Do you trust the files in this folder?\n 1. Yes, I trust this folder  2. No",
    );

    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("approval_request");
    if (events[0]!.type !== "approval_request") throw new Error("narrow");
    expect(events[0]!.requestId.length).toBeGreaterThan(0);
  });

  test("ingestPtyChunk reconstructs a split folder-trust prompt once across TUI redraws", () => {
    const session = sessionRecord();
    const { provider } = buildService(session);

    const events: RuntimeEvent[] = [];
    provider.onEvent((event) => events.push(event));

    provider.ingestPtyChunk(session.id, "Accessing\u001b[12Gworkspace\nQuick saf");
    provider.ingestPtyChunk(
      session.id,
      "ety\u001b[15Gcheck: Is\u001b[25Gthis a project you created or one you tru",
    );
    provider.ingestPtyChunk(session.id, "st?\n1. Yes,\u001b[12GI tru");
    provider.ingestPtyChunk(session.id, "st\u001b[20Gthis\u001b[25Gfolder\nEnter to confirm");
    provider.ingestPtyChunk(session.id, "\rQuick safety check: redraw");

    const approvals = events.filter((event) => event.type === "approval_request");
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.sessionId).toBe(session.id);
  });

  test("start() emits a session_status RuntimeEvent through the service fan-out", () => {
    const session = sessionRecord({ status: "created" });
    const context = contextRecord();
    const request: StartSessionRequest = { runtimeAdapter: "codex-cli", prompt: "do a thing" };
    const { service } = buildService(session);

    const events: string[] = [];
    service.onEvent((event) => {
      if (event.type === "session_status") events.push(event.status);
    });

    service.start(session, context, request);

    expect(events).toEqual(["starting"]);
  });
});

describe("CliRuntimeProvider structured ops routed through ProviderService", () => {
  test("interrupt() writes Ctrl-C to the live terminal", () => {
    const session = sessionRecord();
    const { service, terminalWrites } = buildService(session);

    service.interrupt(session);

    expect(terminalWrites).toHaveLength(1);
    expect(terminalWrites[0]!.sessionId).toBe(session.id);
    expect(terminalWrites[0]!.bytes).toBe(encodeTerminalInput({ key: "ctrl_c" }));
  });

  test("structured approval on a PTY is not-found and never guesses a keystroke", async () => {
    const session = sessionRecord();
    const { service, terminalWrites } = buildService(session);

    const events: RuntimeEvent[] = [];
    service.onEvent((event) => events.push(event));

    expect(await service.respondToApproval(session, "req-allow", "allow", "looks safe")).toEqual({
      status: "not_found",
    });
    expect(await service.respondToApproval(session, "req-deny", "deny")).toEqual({
      status: "not_found",
    });
    expect(terminalWrites).toEqual([]);
    expect(events).toEqual([]);
  });

  test("respondToUserInput forwards keystrokes and waits for native input evidence", async () => {
    const session = sessionRecord();
    const { service, terminalWrites } = buildService(session);

    const events: RuntimeEvent[] = [];
    service.onEvent((event) => events.push(event));

    await service.respondToUserInput(session, "ui-1", "the answer");

    expect(terminalWrites.map((write) => write.bytes)).toEqual(["the answer\r"]);
    expect(events).toHaveLength(0);
  });
});

describe("CliRuntimeProvider bug fixes", () => {
  test("followUp on a session-lookup miss surfaces an error instead of dropping silently", () => {
    const session = sessionRecord();
    const spy = createSpyDispatch();
    const sessions = new Map<string, SessionRecord>(); // empty -> lookup miss
    const provider = createCliRuntimeProvider({
      instance,
      dispatch: spy.dispatch,
      lookupSession: (id) => sessions.get(id),
      now: () => "2026-07-04T00:00:00.000Z",
    });
    const service = createProviderService({ defaultProvider: provider });

    const events: RuntimeEvent[] = [];
    service.onEvent((event) => events.push(event));

    service.followUp(session, "hello");

    // The turn is NOT forwarded to the dispatch...
    expect(spy.followUpCalls).toHaveLength(0);
    // ...and an error is surfaced on the canonical stream rather than swallowed.
    const errors = events.filter((event) => event.type === "error");
    expect(errors).toHaveLength(1);
    if (errors[0]!.type !== "error") throw new Error("narrow");
    expect(errors[0]!.fatal).toBe(false);
    expect(errors[0]!.sessionId).toBe(session.id);
  });

  test("startSession publishes starting and lets canonical runner facts own the live status", () => {
    const session = sessionRecord({ status: "created" });
    const sessions = new Map<string, SessionRecord>([[session.id, session]]);
    const startCalls: StartCall[] = [];
    // A real handler transitions the live session as it starts; the provider must
    // emit that live status, not the snapshot captured before dispatch ran.
    const dispatch: CliRuntimeDispatch = {
      start: (s, context, request) => {
        startCalls.push({ session: s, context, request });
        sessions.set(s.id, { ...s, status: "running" });
      },
      resume: () => {},
      followUp: () => {},
      cleanup: () => {},
      fork: () => {},
    };
    const provider = createCliRuntimeProvider({
      instance,
      dispatch,
      lookupSession: (id) => sessions.get(id),
      now: () => "2026-07-04T00:00:00.000Z",
    });
    const service = createProviderService({ defaultProvider: provider });

    const statuses: string[] = [];
    service.onEvent((event) => {
      if (event.type === "session_status") statuses.push(event.status);
    });

    const binding = service.start(session, contextRecord(), {
      runtimeAdapter: "codex-cli",
      prompt: "x",
    });

    expect(startCalls).toHaveLength(1);
    expect(statuses).toEqual(["starting"]);
    expect(binding.status).toBe("running");
  });

  test("stop runs cleanup and does NOT emit a synthetic 'stopped' status", () => {
    // The recorded session_stopped event is owned by the dedicated stop/delete
    // actions (the sole producer); the provider only performs cleanup, so it
    // must not emit a status that the projection consumer would double-record.
    const session = sessionRecord();
    const { spy, service } = buildService(session);

    const statuses: string[] = [];
    service.onEvent((event) => {
      if (event.type === "session_status") statuses.push(event.status);
    });

    void service.stop(session);

    expect(spy.cleanupCalls).toHaveLength(1);
    expect(statuses).toEqual([]);
  });

  test("stop on a missing session neither cleans up nor emits a stale status", () => {
    const session = sessionRecord();
    const spy = createSpyDispatch();
    const sessions = new Map<string, SessionRecord>(); // session already gone
    const provider = createCliRuntimeProvider({
      instance,
      dispatch: spy.dispatch,
      lookupSession: (id) => sessions.get(id),
      now: () => "2026-07-04T00:00:00.000Z",
    });
    const service = createProviderService({ defaultProvider: provider });

    const statuses: string[] = [];
    service.onEvent((event) => {
      if (event.type === "session_status") statuses.push(event.status);
    });

    void service.stop(session);

    expect(spy.cleanupCalls).toHaveLength(0);
    expect(statuses).toEqual([]);
  });
});

describe("CliRuntimeProvider start/fork failure does not double-record lifecycle", () => {
  type ProjectedRecord = { type: string; summary: string; level?: string };

  // Model the index.ts projection consumer (index.ts:941): subscribe to the
  // service event stream, project each RuntimeEvent, and push non-null
  // projections into a record sink — the sole NormalizedEventRecord producer for
  // provider events.
  function wireProjectionConsumer(service: ProviderService, sink: ProjectedRecord[]) {
    service.onEvent((event) => {
      const projected = projectRuntimeEvent(event);
      if (!projected) return;
      sink.push({ type: projected.type, summary: projected.summary, level: projected.level });
    });
  }

  test("a synchronous start failure records session_failed exactly once (runner owns it)", () => {
    const session = sessionRecord({ status: "created" });
    const sessions = new Map<string, SessionRecord>([[session.id, session]]);
    const records: ProjectedRecord[] = [];
    // The runner's sync-failure branch (claude-pty-session-runner.ts:49-53 /
    // :90-97): set status 'failed' AND record session_failed directly. The runner
    // is the OWNING producer of that lifecycle record.
    const dispatch: CliRuntimeDispatch = {
      start: (s) => {
        sessions.set(s.id, { ...s, status: "failed" });
        records.push({
          type: "session_failed",
          summary: "Claude Code is not available on PATH.",
          level: "error",
        });
      },
      resume: () => {},
      followUp: () => {},
      cleanup: () => {},
      fork: () => {},
    };
    const provider = createCliRuntimeProvider({
      instance,
      dispatch,
      lookupSession: (id) => sessions.get(id),
      now: () => "2026-07-04T00:00:00.000Z",
    });
    const service = createProviderService({ defaultProvider: provider });
    wireProjectionConsumer(service, records);

    service.start(session, contextRecord(), { runtimeAdapter: "codex-cli", prompt: "x" });

    // Exactly ONE session_failed: the runner's direct record. The provider must
    // NOT project a SECOND one from emitCurrentStatus reading the live 'failed'
    // status — that duplicate is the exact regression this unit removes.
    const failures = records.filter((record) => record.type === "session_failed");
    expect(failures).toHaveLength(1);
  });

  test("a successful start (status 'starting') records no lifecycle event", () => {
    const session = sessionRecord({ status: "created" });
    const sessions = new Map<string, SessionRecord>([[session.id, session]]);
    // A real handler transitions to 'starting' as it launches and records the
    // (separately-owned) session_started event — but no NormalizedEventRecord
    // flows through the provider stream for a healthy start.
    const dispatch: CliRuntimeDispatch = {
      start: (s) => {
        sessions.set(s.id, { ...s, status: "starting" });
      },
      resume: () => {},
      followUp: () => {},
      cleanup: () => {},
      fork: () => {},
    };
    const provider = createCliRuntimeProvider({
      instance,
      dispatch,
      lookupSession: (id) => sessions.get(id),
      now: () => "2026-07-04T00:00:00.000Z",
    });
    const service = createProviderService({ defaultProvider: provider });
    const records: ProjectedRecord[] = [];
    wireProjectionConsumer(service, records);

    service.start(session, contextRecord(), { runtimeAdapter: "codex-cli", prompt: "x" });

    // 'starting' projects to null -> the projection consumer records nothing, and
    // certainly no session_failed.
    expect(records).toHaveLength(0);
  });
});

test("Claude transcript replay caches empty turn histories and refreshes after resume", () => {
  const session = sessionRecord({ runtimeAdapter: "claude-code", adapterSessionId: "native" });
  const calls: (string | undefined)[] = [];
  const provider = createCliRuntimeProvider({
    instance,
    dispatch: createSpyDispatch().dispatch,
    lookupSession: () => session,
    rootTurnHistory: (_id, generation) => {
      calls.push(generation);
      return [];
    },
  });
  const entries: RuntimeEvent[] = [];
  provider.onEvent((event) => entries.push(event));
  const transcript = (n: number) =>
    provider.ingestClaudeTranscriptEntry(session.id, {
      type: "assistant",
      uuid: `item-${n}`,
      timestamp: "2026-10-01T00:00:30Z",
      message: { content: [{ type: "text", text: "replay" }] },
    });
  provider.ingestClaudeTranscriptEntry(session.id, { type: "progress" });
  expect(calls).toEqual([]);
  for (let n = 0; n < 100; n++) transcript(n);
  expect(calls).toHaveLength(1);
  expect(entries).toHaveLength(100);
  provider.ingestClaudeHookRecord(
    session.id,
    {
      timestamp: "2026-10-01T00:01:00Z",
      input: { hook_event_name: "UserPromptSubmit", prompt: "new" },
    },
    "new-prompt",
  );
  provider.ingestClaudeTranscriptEntry(session.id, {
    type: "assistant",
    uuid: "new-response",
    timestamp: "2026-10-01T00:01:30Z",
    message: { content: [{ type: "text", text: "new output" }] },
  });
  expect(calls).toHaveLength(1);
  expect(entries.at(-1)?.turnId).toBe(
    entries.find((event) => event.type === "turn_started")?.turnId,
  );
  provider.resumeSession({ session, context: contextRecord() });
  transcript(101);
  transcript(102);
  expect(calls).toHaveLength(2);
  expect(calls[1]).not.toBe(calls[0]);
});

test("Claude replay loads durable turn metadata once and keeps late text on its originating turn", () => {
  const session = sessionRecord({ runtimeAdapter: "claude-code", adapterSessionId: "native" });
  let reads = 0;
  const provider = createCliRuntimeProvider({
    instance,
    dispatch: createSpyDispatch().dispatch,
    lookupSession: () => session,
    rootTurnHistory: (_id, generation) => {
      reads++;
      return [
        {
          turnId: "older-generation",
          timestamp: "2026-10-01T00:00:00Z",
          runtimeGenerationId: "other",
        },
        { turnId: "first", timestamp: "2026-10-01T00:00:00Z", runtimeGenerationId: generation },
        { turnId: "second", timestamp: "2026-10-01T00:01:00Z", runtimeGenerationId: generation },
      ];
    },
  });
  const events: RuntimeEvent[] = [];
  provider.onEvent((event) => events.push(event));
  for (const [n, timestamp] of ["2026-10-01T00:00:30Z", "2026-10-01T00:01:30Z"].entries())
    provider.ingestClaudeTranscriptEntry(session.id, {
      type: "assistant",
      uuid: `item-${n}`,
      timestamp,
      message: { content: [{ type: "text", text: "late" }] },
    });
  expect(reads).toBe(1);
  expect(events.map((event) => event.turnId)).toEqual(["first", "second"]);
});

test("native transcript timestamps keep late text on its old root turn", () => {
  const session = sessionRecord({ runtimeAdapter: "claude-code", adapterSessionId: "native" });
  const { provider } = buildService(session);
  const events: RuntimeEvent[] = [];
  provider.onEvent((event) => events.push(event));
  provider.ingestClaudeHookRecord(
    session.id,
    {
      timestamp: "2026-10-01T00:00:00Z",
      input: { hook_event_name: "UserPromptSubmit", prompt: "first" },
    },
    "cursor-first",
  );
  provider.ingestClaudeHookRecord(
    session.id,
    {
      timestamp: "2026-10-01T00:01:00Z",
      input: { hook_event_name: "UserPromptSubmit", prompt: "second" },
    },
    "cursor-second",
  );
  provider.ingestClaudeTranscriptEntry(
    session.id,
    {
      type: "assistant",
      uuid: "native-item",
      sessionId: "native",
      timestamp: "2026-10-01T00:00:30Z",
      message: { content: [{ type: "text", text: "late first" }] },
    },
    "transcript-cursor",
  );
  const turns = events.filter((event) => event.type === "turn_started");
  expect(turns).toHaveLength(2);
  expect(events.find((event) => event.type === "message_chunk")).toMatchObject({
    turnId: turns[0]!.turnId,
    threadId: "native",
    timestamp: "2026-10-01T00:00:30Z",
    text: "late first",
  });
});

test("confirmed exit classes distinguish signal and unknown outcomes from clean exit", () => {
  for (const [code, signal, expected] of [
    [0, undefined, "finished"],
    [1, undefined, "failed"],
    [null, undefined, "failed"],
    [undefined, undefined, "failed"],
    [0, "SIGTERM", "failed"],
    [null, "SIGKILL", "failed"],
  ] as const) {
    const session = sessionRecord({ status: "running" });
    const { provider } = buildService(session);
    const events: RuntimeEvent[] = [];
    provider.onEvent((event) => events.push(event));
    provider.ingestTerminalExit(session.id, code, { signal });
    expect(events[0]).toMatchObject({
      type: "session_status",
      status: expected,
      termination: { exitCode: code ?? null },
    });
  }
});

test("native prompt identity correlates hooks, transcript and explicit interruption", () => {
  const { provider } = buildService(sessionRecord({ runtimeAdapter: "claude-code" }));
  const events: RuntimeEvent[] = [];
  provider.onEvent((event) => events.push(event));
  provider.ingestClaudeHookRecord(
    "session-1",
    {
      timestamp: "2026-10-01T00:00:00Z",
      input: { hook_event_name: "UserPromptSubmit", prompt_id: "native-turn", prompt: "work" },
    },
    "hook-cursor",
  );
  provider.ingestClaudeTranscriptEntry(
    "session-1",
    {
      type: "user",
      uuid: "interruption-entry",
      parentUuid: "native-result",
      promptId: "native-turn",
      interruptedMessageId: "native-assistant",
      timestamp: "2026-10-01T00:00:05Z",
      message: { content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] },
    },
    "native-cursor",
  );
  expect(events[0]).toMatchObject({ type: "turn_started", turnId: "native-turn" });
  expect(events.at(-1)).toMatchObject({
    type: "turn_finished",
    turnId: "native-turn",
    stopReason: "interrupted",
    nativeItemId: "native-assistant",
    nativeParentItemId: "native-result",
  });
  const count = events.filter((event) => event.type === "turn_finished").length;
  provider.ingestClaudeTranscriptEntry(
    "session-1",
    {
      type: "user",
      uuid: "ordinary",
      promptId: "native-turn",
      message: { content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] },
    },
    "ordinary-cursor",
  );
  provider.ingestClaudeTranscriptEntry(
    "session-1",
    {
      type: "user",
      uuid: "child",
      isSidechain: true,
      interruptedMessageId: "child-item",
      message: { content: [{ type: "text", text: "interrupted" }] },
    },
    "child-cursor",
  );
  expect(events.filter((event) => event.type === "turn_finished")).toHaveLength(count);
  expect(events.at(-1)).toMatchObject({ type: "message_chunk", parentThreadId: "session-1" });
});
