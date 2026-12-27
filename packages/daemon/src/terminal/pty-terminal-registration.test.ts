import { expect, test } from "bun:test";
import type { SessionRecord, SessionStatus } from "@agent-canvas/shared";
import { createPtyTerminalRegistration } from "./pty-terminal-registration";
import type { LiveTerminalBackend, TerminalExit } from "./terminal-backend-types";

test("Codex output forwards while discovery is pending; replaced terminals reject late identities", async () => {
  let onData!: (text: string) => void, onExit!: (exit: TerminalExit) => void;
  const term: LiveTerminalBackend = {
    source: "test",
    write() {},
    resize() {},
    kill() {},
    onData(listener) {
      onData = listener;
    },
    onExit(listener) {
      onExit = listener;
    },
  };
  const session = {
    id: "async-discovery",
    runtimeAdapter: "codex-cli",
    status: "running",
  } as SessionRecord;
  const live = new Map<string, LiveTerminalBackend>();
  let resolveDiscovery!: (id: string) => void,
    calls = 0;
  const pending = new Promise<string>((resolve) => {
    resolveDiscovery = resolve;
  });
  const forwarded: string[] = [],
    updates: string[] = [];
  let sessionReads = 0;
  const registration = createPtyTerminalRegistration({
    liveTerminalSessions: live,
    getSession: () => {
      sessionReads++;
      return session;
    },
    updateSessionAdapterSessionId: (_id, nativeId) => updates.push(nativeId),
    emitRuntimeEvent() {},
    ingestClaudeHookEvents() {},
    ingestCodexTerminalJsonLines() {},
    findCodexSessionId() {
      throw new Error("Synchronous discovery must not run");
    },
    discoverCodexSessionId: async () => {
      calls++;
      return pending;
    },
    onChunk: (_id, text) => forwarded.push(text),
  });
  registration.registerCodexTerminal(
    session,
    term,
    { runDir: "/tmp/registration-proof", terminalLog: "/tmp/unused-terminal" },
    { summary: "Attached", raw: {} },
  );
  onData("first");
  onData("second");
  expect(forwarded).toEqual(["first", "second"]);
  await Bun.sleep(0);
  expect(calls).toBe(1);
  expect(sessionReads).toBe(1);
  live.set(session.id, { ...term });
  resolveDiscovery("stale-native");
  await Bun.sleep(0);
  expect(updates).toEqual([]);
  onExit({ exitCode: 0 });
});

test("quiet Claude terminals poll hooks and their latest transcript once per tick", async () => {
  let exit!: (outcome: TerminalExit) => void;
  let passes = 0;
  const term: LiveTerminalBackend = {
    source: "test",
    write() {},
    resize() {},
    kill() {},
    onData() {},
    onExit(listener) {
      exit = listener;
    },
  };
  const session = {
    id: "quiet-claude",
    status: "running",
    runtimeAdapter: "claude-code",
  } as SessionRecord;
  const registration = createPtyTerminalRegistration({
    liveTerminalSessions: new Map(),
    getSession: () => session,
    emitRuntimeEvent() {},
    updateSessionAdapterSessionId() {},
    ingestClaudeHookEvents: async () => {
      passes++;
    },
    ingestCodexTerminalJsonLines() {},
    findCodexSessionId: () => "",
  });
  registration.registerClaudeTerminal(
    session,
    term,
    { sessionRuntimeDir: "/tmp/registration-proof", hookLog: "/tmp/unused-hooks" },
    { summary: "Attached", raw: {} },
  );
  try {
    await Bun.sleep(1_050);
    expect(passes).toBe(1);
  } finally {
    exit({ exitCode: 0 });
  }
  // Final ingestion and the delayed final-transcript refresh still run on exit.
  await Bun.sleep(0);
  expect(passes).toBe(3);
});

test("Claude background attachment detaches without recording a worker exit", async () => {
  for (const external of [false, true]) {
    let exit: ((outcome: TerminalExit) => void) | undefined;
    const term: LiveTerminalBackend = {
      source: "test",
      write() {},
      resize() {},
      kill() {},
      onData() {},
      onExit(listener) {
        exit = listener;
      },
    };
    const liveTerminals = new Map<string, LiveTerminalBackend>();
    const statuses: SessionStatus[] = [];
    const exits: TerminalExit[] = [];
    const session: SessionRecord = {
      id: `session-${external}`,
      hostId: "local",
      contextId: "test",
      runtimeAdapter: "claude-code",
      status: "running",
      title: "Test",
      prompt: "",
      createdAt: "2026-09-30T00:00:00Z",
      updatedAt: "2026-09-30T00:00:00Z",
      ...(external
        ? { externalClaudeBackground: { backgroundId: "native-1", configDir: "/tmp/profile" } }
        : {}),
    };
    const registration = createPtyTerminalRegistration({
      liveTerminalSessions: liveTerminals,
      getSession: () => session,
      emitRuntimeEvent: (_id, event) => {
        if (event.type === "session_status") statuses.push(event.status);
      },
      updateSessionAdapterSessionId() {},
      ingestClaudeHookEvents() {},
      ingestCodexTerminalJsonLines() {},
      findCodexSessionId: () => "",
      onExit: (_id, outcome) => {
        exits.push(outcome);
      },
    });
    registration.registerClaudeTerminal(
      session,
      term,
      {
        sessionRuntimeDir: "/tmp/registration-proof",
        hookLog: "/tmp/registration-proof/hooks.jsonl",
      },
      { summary: "Attached", raw: {} },
    );
    expect(liveTerminals.get(session.id)).toBe(term);
    exit!({ exitCode: 1 });
    expect(liveTerminals.has(session.id)).toBe(false);
    await Bun.sleep(0);
    expect(exits).toEqual([{ exitCode: 1 }]);
    // The registration publishes availability; only canonical ingestion owns exit state.
    expect(statuses).toEqual(["running"]);
  }
});

test("attachment loss requests recovery before slow transcript ingestion finishes", async () => {
  let exit!: (outcome: TerminalExit) => void;
  let finishIngestion!: () => void;
  const ingestion = new Promise<void>((resolve) => (finishIngestion = resolve));
  const term: LiveTerminalBackend = {
    source: "rmux-control",
    write() {},
    resize() {},
    kill() {},
    onData() {},
    onExit(listener) {
      exit = listener;
    },
  };
  const session = { id: "lost", status: "running", runtimeAdapter: "claude-code" } as SessionRecord;
  const live = new Map<string, LiveTerminalBackend>();
  const observed: string[] = [];
  const registration = createPtyTerminalRegistration({
    liveTerminalSessions: live,
    getSession: () => session,
    updateSessionAdapterSessionId() {},
    emitRuntimeEvent() {},
    ingestClaudeHookEvents: () => ingestion,
    ingestCodexTerminalJsonLines() {},
    findCodexSessionId: () => "",
    onExit: () => observed.push("exit"),
    onAttachmentLost: () => {
      expect(live.has(session.id)).toBe(false);
      observed.push("recover");
    },
  });
  registration.registerClaudeTerminal(
    session,
    term,
    { sessionRuntimeDir: "/tmp/registration-proof", hookLog: "/tmp/unused-hooks" },
    { summary: "Attached", raw: {} },
  );
  exit({ exitCode: null, attachmentLost: true });
  expect(observed).toEqual(["exit", "recover"]);
  finishIngestion();
  await Bun.sleep(0);
  expect(observed).toEqual(["exit", "recover"]);
});

test("Codex exit waits for an in-flight canonical commit and drains final transcript records", async () => {
  let exit!: (outcome: TerminalExit) => void;
  let finishFirstPass!: () => void;
  let markStarted!: () => void;
  let markExited!: () => void;
  const firstPass = new Promise<void>((resolve) => (finishFirstPass = resolve));
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const exited = new Promise<void>((resolve) => (markExited = resolve));
  const observed: string[] = [];
  const homes: (string | undefined)[] = [];
  const term: LiveTerminalBackend = {
    source: "test",
    write() {},
    resize() {},
    kill() {},
    onData() {},
    onExit(listener) {
      exit = listener;
    },
  };
  const session: SessionRecord = {
    id: "codex-drain",
    hostId: "local",
    contextId: "test",
    title: "Drain test",
    prompt: "",
    createdAt: "2026-10-04T00:00:00Z",
    updatedAt: "2026-10-04T00:00:00Z",
    status: "running",
    runtimeAdapter: "codex-cli",
    adapterSessionId: "native",
  };
  const registration = createPtyTerminalRegistration({
    liveTerminalSessions: new Map(),
    getSession: () => session,
    updateSessionAdapterSessionId() {},
    emitRuntimeEvent() {},
    ingestClaudeHookEvents() {},
    ingestCodexTerminalJsonLines() {},
    findCodexSessionId: () => "",
    ingestCodexRollout: async (_sessionId, _nativeId, codexHome) => {
      homes.push(codexHome);
      if (!observed.length) {
        observed.push("started");
        markStarted();
        await firstPass;
        observed.push("committed");
      } else observed.push("final commit");
    },
    onExit: () => {
      observed.push("exit");
      markExited();
    },
  });
  registration.registerCodexTerminal(
    session,
    term,
    {
      runDir: "/tmp/registration-proof",
      terminalLog: "/tmp/unused-terminal",
      codexHome: "/tmp/private-codex-home",
    },
    { summary: "Attached", raw: {} },
  );
  await started;
  exit({ exitCode: 0 });
  await Bun.sleep(0);
  expect(observed).toEqual(["started"]);
  finishFirstPass();
  await exited;
  expect(observed).toEqual(["started", "committed", "final commit", "exit"]);
  expect(homes).toEqual(["/tmp/private-codex-home", "/tmp/private-codex-home"]);
});
