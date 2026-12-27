import { strict as assert } from "node:assert";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import type { HostRecord, SessionRecord } from "@agent-canvas/shared";
import { WebSocket } from "ws";

import type { LiveTerminalBackend } from "./backends";
import { broadcastTerminalOutput } from "./client-connections";
import { TERMINAL_FLOW_CONTROL_LIMITS } from "./client-flow-control";
import { configureTerminalWebSocketUpgrade } from "./websocket-upgrade";
import { createPtyTerminalRegistration } from "./pty-terminal-registration";
import { RmuxControlTerminalBackend } from "./rmux-terminal-backend";
import { commandPath } from "../system/commands";

function terminalFixture() {
  const snapshots: Array<{ cols: number; rows: number }> = [];
  const resizes: Array<{ cols: number; rows: number }> = [];
  const exitListeners: Array<() => void> = [];
  const terminal: LiveTerminalBackend = {
    source: "rmux-control",
    write: () => undefined,
    resize: (cols, rows) => {
      resizes.push({ cols, rows });
    },
    snapshot: (cols, rows) => {
      snapshots.push({ cols, rows });
      return `snapshot:${cols}x${rows}`;
    },
    kill: () => exitListeners.forEach((listener) => listener()),
    onData: () => undefined,
    onExit: (listener) => exitListeners.push(() => listener({ exitCode: 0 })),
  };
  return { terminal, snapshots, resizes };
}

async function terminalServer(
  terminal: LiveTerminalBackend | undefined,
  sessionId = "session-1",
  options: {
    pingIntervalMs?: number;
    status?: SessionRecord["status"];
    readLog?: () => string;
    adapter?: "claude" | "codex";
    requestTerminalRecovery?: (sessionId: string) => void;
    backendWaitMs?: number;
  } = {},
) {
  const server = createServer();
  const session = { id: sessionId, status: options.status } as SessionRecord;
  const host = { id: "host-1" } as HostRecord;
  const liveTerminals = new Map(terminal ? [[session.id, terminal]] : []);
  const registration = createPtyTerminalRegistration({
    liveTerminalSessions: liveTerminals,
    getSession: () => session,
    updateSessionAdapterSessionId: () => undefined,
    emitRuntimeEvent: () => undefined,
    ingestClaudeHookEvents: () => undefined,
    ingestCodexTerminalJsonLines: () => undefined,
    findCodexSessionId: () => "",
  });

  configureTerminalWebSocketUpgrade({
    server,
    bindHost: "127.0.0.1",
    port: 0,
    localHostId: host.id,
    liveTerminalSessions: liveTerminals,
    getSession: (sessionId) => (sessionId === session.id ? session : undefined),
    listHosts: () => [host],
    upsertHost: () => host,
    assertLocalWritable: () => undefined,
    assertHostWritable: () => undefined,
    assertTerminalAllowed: () => undefined,
    readLocalTerminalLog: options.readLog ?? (() => ""),

    getTrustRecord: () => undefined,
    signedRequestHeaders: () => new Headers(),
    requestTerminalRecovery: options.requestTerminalRecovery,
    backendWaitMs: options.backendWaitMs,
    ...(options.pingIntervalMs === undefined ? {} : { pingIntervalMs: options.pingIntervalMs }),
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing test server address");
  return {
    server,
    attach: (backend: LiveTerminalBackend) => {
      server.once("close", () => backend.kill());
      if (options.adapter === "codex")
        registration.registerCodexTerminal(
          session,
          backend,
          { runDir: "/tmp/websocket-registration", terminalLog: "/tmp/unused-terminal.log" },
          { summary: "Attached", raw: {} },
        );
      else
        registration.registerClaudeTerminal(
          session,
          backend,
          { sessionRuntimeDir: "/tmp/websocket-registration", hookLog: "/tmp/unused-hooks" },
          { summary: "Attached", raw: {} },
        );
    },
    sessionId: session.id,
    url: `ws://127.0.0.1:${address.port}/ws/sessions/${session.id}/terminal`,
  };
}

for (const status of ["starting", "running", "needs_attention"] as const) {
  await test(`a ${status} session waits for its backend without replaying its archive`, async () => {
    let logReads = 0;
    const { server, url, sessionId, attach } = await terminalServer(undefined, `gap-${status}`, {
      status,
      adapter: status === "needs_attention" ? "codex" : "claude",
      readLog: () => {
        logReads++;
        return "OLD_ARCHIVE";
      },
    });
    const client = new WebSocket(url);
    const messages: string[] = [];
    client.on("message", (message) => messages.push(message.toString()));
    try {
      await once(client, "open");
      client.send(JSON.stringify({ type: "resize", cols: 91, rows: 27 }));
      // A pong follows the preceding resize on the same connection, proving
      // that the server saved the grid while no backend existed.
      client.ping();
      await once(client, "pong");
      const fixture = terminalFixture();
      const snapshot = once(client, "message", { signal: AbortSignal.timeout(1000) });
      attach(fixture.terminal);
      assert.equal((await snapshot)[0].toString(), "snapshot:91x27");
      assert.deepEqual(fixture.resizes, [{ cols: 91, rows: 27 }]);
      assert.deepEqual(fixture.snapshots, [{ cols: 91, rows: 27 }]);
      const received = once(client, "message");
      broadcastTerminalOutput(sessionId, "LIVE_AFTER_RESUME");
      await received;
      assert.equal(logReads, 0);
      assert.deepEqual(messages, ["snapshot:91x27", "LIVE_AFTER_RESUME"]);
    } finally {
      await closeSocketAndServer(client, server);
    }
  });
}

await test("opening a detached viewer requests recovery and receives a fresh screen", async () => {
  const fixture = terminalFixture();
  let recoveries = 0;
  const instance = await terminalServer(undefined, "viewer-recovery", {
    status: "running",
    requestTerminalRecovery: (sessionId) => {
      assert.equal(sessionId, "viewer-recovery");
      recoveries++;
      setTimeout(() => instance.attach(fixture.terminal), 15);
    },
  });
  const client = new WebSocket(instance.url);
  try {
    const message = once(client, "message", { signal: AbortSignal.timeout(1000) });
    await once(client, "open");
    client.send(JSON.stringify({ type: "resize", cols: 91, rows: 27 }));
    assert.equal((await message)[0].toString(), "snapshot:91x27");
    assert.equal(recoveries, 1);
  } finally {
    await closeSocketAndServer(client, instance.server);
  }
});

await test("an unavailable backend closes the viewer instead of keeping a blank socket alive", async () => {
  let recoveries = 0;
  const { server, url } = await terminalServer(undefined, "unavailable-backend", {
    status: "running",
    backendWaitMs: 30,
    requestTerminalRecovery: () => recoveries++,
    readLog: () => {
      throw new Error("A live viewer must not replay its archive");
    },
  });
  const client = new WebSocket(url);
  try {
    const closed = once(client, "close", { signal: AbortSignal.timeout(1000) });
    const [code, reason] = await closed;
    assert.equal(code, 1013);
    assert.match(reason.toString(), /attachment unavailable/);
    assert.equal(recoveries, 1);
  } finally {
    // Bun can retain the HTTP upgrade counter after a server-initiated close.
    // This assertion already awaited the socket's close; stop the listener.
    client.terminate();
    server.close();
    server.closeAllConnections();
    server.unref();
  }
});

await test("a delayed backend snapshots the default grid for a viewer without a resize", async () => {
  const fixture = terminalFixture();
  const { server, url, attach } = await terminalServer(undefined, "gap-default", {
    status: "running",
  });
  const client = new WebSocket(url);
  try {
    await once(client, "open");
    const message = once(client, "message", { signal: AbortSignal.timeout(1000) });
    attach(fixture.terminal);
    assert.equal((await message)[0].toString(), "snapshot:120x36");
    assert.deepEqual(fixture.resizes, [{ cols: 120, rows: 36 }]);
  } finally {
    await closeSocketAndServer(client, server);
  }
});

await test("a viewer closed before backend attachment does not resize or snapshot it", async () => {
  const fixture = terminalFixture();
  const { server, url, attach } = await terminalServer(undefined, "gap-closed", {
    status: "running",
  });
  const client = new WebSocket(url);
  await once(client, "open");
  client.send(JSON.stringify({ type: "resize", cols: 91, rows: 27 }));
  client.ping();
  await once(client, "pong");
  await closeSocketAndServer(client, server);
  attach(fixture.terminal);
  assert.deepEqual(fixture.resizes, []);
  assert.deepEqual(fixture.snapshots, []);
  fixture.terminal.kill();
});

await test("a delayed raw backend receives the saved grid and forwards live output", async () => {
  const fixture = terminalFixture();
  const { server, url, sessionId, attach } = await terminalServer(undefined, "gap-raw", {
    status: "starting",
    adapter: "codex",
  });
  const client = new WebSocket(url);
  try {
    await once(client, "open");
    client.send(JSON.stringify({ type: "resize", cols: 91, rows: 27 }));
    client.ping();
    await once(client, "pong");
    attach({ ...fixture.terminal, snapshot: undefined });
    assert.deepEqual(fixture.resizes, [{ cols: 91, rows: 27 }]);
    assert.deepEqual(fixture.snapshots, []);
    const message = once(client, "message", { signal: AbortSignal.timeout(1000) });
    broadcastTerminalOutput(sessionId, "LIVE_RAW");
    assert.equal((await message)[0].toString(), "LIVE_RAW");
  } finally {
    await closeSocketAndServer(client, server);
  }
});

await test(
  "a delayed real rmux attachment restores an idle screen at the viewer's saved grid",
  { skip: !commandPath("rmux"), timeout: 10000 },
  async () => {
    const { server, url, attach } = await terminalServer(undefined, "gap-real-rmux", {
      status: "running",
      readLog: () => {
        throw new Error("A recovered live terminal must not replay its archive.");
      },
    });
    const client = new WebSocket(url);
    const terminal = new RmuxControlTerminalBackend(
      `websocket-attachment-${process.pid}-${Date.now()}`,
      "/bin/sh",
      ["-c", "printf 'DELAYED_ATTACHMENT_OK'; sleep 10"],
      { cwd: process.cwd(), env: process.env, cols: 120, rows: 40 },
    );
    try {
      await once(client, "open");
      client.send(JSON.stringify({ type: "resize", cols: 91, rows: 27, outputGeometry: true }));
      client.ping();
      await once(client, "pong");
      // Let the shell reach its idle screen before the daemon attaches it.
      await new Promise((resolve) => setTimeout(resolve, 150));
      const message = once(client, "message", { signal: AbortSignal.timeout(5000) });
      attach(terminal);
      const frame = JSON.parse((await message)[0].toString());
      assert.equal(frame.cols, 91);
      assert.equal(frame.rows, 27);
      assert.match(frame.data, /DELAYED_ATTACHMENT_OK/);
    } finally {
      terminal.kill();
      await closeSocketAndServer(client, server);
    }
  },
);

await test("an inactive socket retains its archived output fallback", async () => {
  const { server, url } = await terminalServer(undefined, "archived-session", {
    status: "stopped",
    readLog: () => "OLD_ARCHIVE",
  });
  const client = new WebSocket(url);
  try {
    const [message] = await once(client, "message");
    assert.equal(message.toString(), "OLD_ARCHIVE");
  } finally {
    await closeSocketAndServer(client, server);
  }
});

async function closeSocketAndServer(client: WebSocket, server: ReturnType<typeof createServer>) {
  if (client.readyState !== client.CLOSED) {
    const closed = once(client, "close");
    client.close();
    await closed;
  }
  const closed = once(server, "close");
  server.close();
  await closed;
}

await test("the first measured resize determines the initial terminal snapshot grid", async () => {
  const fixture = terminalFixture();
  const { server, url } = await terminalServer(fixture.terminal);
  const client = new WebSocket(url);

  await once(client, "open");
  client.send(JSON.stringify({ type: "resize", cols: 91, rows: 27 }));
  const [message] = await once(client, "message");

  assert.equal(message.toString(), "snapshot:91x27");
  assert.deepEqual(fixture.snapshots, [{ cols: 91, rows: 27 }]);
  assert.deepEqual(fixture.resizes, [{ cols: 91, rows: 27 }]);

  await closeSocketAndServer(client, server);
});

await test("a settled snapshot resynchronizes the client after terminal resize", async () => {
  const fixture = terminalFixture();
  const { server, url } = await terminalServer(fixture.terminal);
  const client = new WebSocket(url);

  await once(client, "open");
  client.send(JSON.stringify({ type: "resize", cols: 91, rows: 27 }));
  await once(client, "message");

  client.send(JSON.stringify({ type: "resize", cols: 104, rows: 33 }));
  const [message] = await once(client, "message");

  assert.equal(message.toString(), "snapshot:104x33");
  assert.deepEqual(fixture.snapshots, [
    { cols: 91, rows: 27 },
    { cols: 104, rows: 33 },
  ]);
  assert.deepEqual(fixture.resizes, [
    { cols: 91, rows: 27 },
    { cols: 104, rows: 33 },
  ]);

  await closeSocketAndServer(client, server);
});

await test("clients without a resize still receive a default-grid snapshot", async () => {
  const fixture = terminalFixture();
  const { server, url } = await terminalServer(fixture.terminal);
  const client = new WebSocket(url);

  const [message] = await once(client, "message");

  assert.equal(message.toString(), "snapshot:120x36");
  assert.deepEqual(fixture.snapshots, [{ cols: 120, rows: 36 }]);
  assert.deepEqual(fixture.resizes, [{ cols: 120, rows: 36 }]);

  await closeSocketAndServer(client, server);
});

await test("a delayed snapshot uses the current shared size after another viewer resizes", async () => {
  const fixture = terminalFixture();
  const { server, url } = await terminalServer(fixture.terminal);
  const wide = new WebSocket(url);
  const narrow = new WebSocket(url);
  try {
    await Promise.all([once(wide, "open"), once(narrow, "open")]);
    wide.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
    await once(wide, "message");
    narrow.send(JSON.stringify({ type: "resize", cols: 80, rows: 24 }));
    await once(narrow, "message");
    const afterNarrowAttach = fixture.snapshots.length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(fixture.snapshots.length > afterNarrowAttach);
    assert.ok(
      fixture.snapshots
        .slice(afterNarrowAttach)
        .every(({ cols, rows }) => cols === 80 && rows === 24),
      "the wide viewer's earlier timer must not restore its superseded grid",
    );
  } finally {
    narrow.close();
    await once(narrow, "close");
    await closeSocketAndServer(wide, server);
  }
});

const { highWaterUnits, pendingCapUnits } = TERMINAL_FLOW_CONTROL_LIMITS;

await test("the focused geometry-aware viewer owns resizing while background and cached viewers stay connected", async () => {
  const fixture = terminalFixture();
  const { server, url } = await terminalServer(fixture.terminal, "focused-grid");
  const wide = new WebSocket(url);
  const narrow = new WebSocket(url);
  const frames: Array<{ cols: number; rows: number }> = [];
  narrow.on("message", (data, binary) => {
    if (binary && data.toString()) frames.push(JSON.parse(data.toString()));
  });
  const resize = async (
    client: WebSocket,
    cols: number,
    rows: number,
    visible: boolean,
    focused: boolean,
  ) => {
    client.send(
      JSON.stringify({ type: "resize", cols, rows, outputGeometry: true, visible, focused }),
    );
    await settle();
  };
  try {
    await Promise.all([once(wide, "open"), once(narrow, "open")]);
    await resize(wide, 120, 40, true, true);
    await resize(narrow, 80, 24, true, false);
    assert.deepEqual(fixture.resizes.at(-1), { cols: 120, rows: 40 });
    await resize(wide, 160, 50, true, true);
    assert.deepEqual(fixture.resizes.at(-1), { cols: 160, rows: 50 });
    assert.equal(frames.at(-1)?.cols, 160, "followers parse the owner's actual grid");
    const beforeBlur = fixture.snapshots.length;
    await resize(wide, 160, 50, true, false);
    assert.equal(fixture.snapshots.length, beforeBlur, "focus-only changes do not replay history");
    await resize(wide, 160, 50, true, true);

    // No dimension change is needed to transfer ownership, and a delayed
    // background resize cannot reclaim it. Latest focus wins even before blur.
    await resize(narrow, 80, 24, true, true);
    assert.deepEqual(fixture.resizes.at(-1), { cols: 80, rows: 24 });
    await resize(wide, 150, 45, true, false);
    assert.deepEqual(fixture.resizes.at(-1), { cols: 80, rows: 24 });
    await resize(narrow, 80, 24, false, false);
    assert.deepEqual(fixture.resizes.at(-1), { cols: 150, rows: 45 });
    await resize(wide, 150, 45, false, false);
    assert.deepEqual(
      fixture.resizes.at(-1),
      { cols: 150, rows: 45 },
      "all hidden retains the last usable grid",
    );
    await resize(narrow, 90, 28, true, true);
    assert.deepEqual(fixture.resizes.at(-1), { cols: 90, rows: 28 });
    await resize(wide, 150, 45, true, false);
    assert.deepEqual(fixture.resizes.at(-1), { cols: 90, rows: 28 });
    narrow.close();
    await once(narrow, "close");
    await settle();
    assert.deepEqual(fixture.resizes.at(-1), { cols: 150, rows: 45 });
  } finally {
    if (narrow.readyState !== narrow.CLOSED) {
      narrow.close();
      await once(narrow, "close");
    }
    await closeSocketAndServer(wide, server);
  }
});

await test("visibility hints cannot remove a raw-output viewer's safe grid bounds", async () => {
  const fixture = terminalFixture();
  const { server, url } = await terminalServer(fixture.terminal, "legacy-grid");
  const wide = new WebSocket(url);
  const legacy = new WebSocket(url);
  try {
    await Promise.all([once(wide, "open"), once(legacy, "open")]);
    wide.send(
      JSON.stringify({ type: "resize", cols: 160, rows: 50, outputGeometry: true, focused: true }),
    );
    await once(wide, "message");
    legacy.send(JSON.stringify({ type: "resize", cols: 80, rows: 24, visible: false }));
    await once(legacy, "message");
    assert.deepEqual(fixture.resizes.at(-1), { cols: 80, rows: 24 });
  } finally {
    legacy.close();
    await once(legacy, "close");
    await closeSocketAndServer(wide, server);
  }
});

await test("native geometry viewers share ownership and browser metadata without subscribing to output", async () => {
  const fixture = terminalFixture();
  const { server, url, sessionId } = await terminalServer(fixture.terminal, "native-shared-grid");
  const browser = new WebSocket(url);
  const native = new WebSocket(`${url}?viewer=native`);
  const frames: Array<{ cols: number; rows: number; data: string }> = [];
  const nativeMessages: string[] = [];
  browser.on("message", (data, binary) => {
    if (binary && data.toString()) frames.push(JSON.parse(data.toString()));
  });
  native.on("message", (data) => nativeMessages.push(data.toString()));
  try {
    await Promise.all([once(browser, "open"), once(native, "open")]);
    await settle();
    assert.deepEqual(nativeMessages, ['{"type":"native-ready"}']);
    const resize = async (
      client: WebSocket,
      cols: number,
      rows: number,
      visible = true,
      focused = true,
    ) => {
      client.send(
        JSON.stringify({ type: "resize", outputGeometry: true, cols, rows, visible, focused }),
      );
      await settle();
    };
    await resize(browser, 80, 24, true, false);
    await resize(native, 140, 44);
    assert.deepEqual(fixture.resizes.at(-1), { cols: 140, rows: 44 });
    assert.deepEqual(frames.at(-1), {
      type: "output",
      cols: 140,
      rows: 44,
      data: "snapshot:140x44",
    });
    broadcastTerminalOutput(sessionId, "NATIVE_GRID_OUTPUT");
    await settle();
    assert.equal(frames.at(-1)?.cols, 140);
    assert.equal(frames.at(-1)?.data, "NATIVE_GRID_OUTPUT");
    assert.equal(
      nativeMessages.length,
      1,
      "native connection receives no output copies or snapshots",
    );
    await resize(browser, 80, 24);
    assert.deepEqual(fixture.resizes.at(-1), { cols: 80, rows: 24 });
    await resize(native, 132, 40, true, false);
    assert.deepEqual(
      fixture.resizes.at(-1),
      { cols: 80, rows: 24 },
      "background native resize cannot reclaim focus",
    );
    await resize(native, 132, 40);
    assert.equal(frames.at(-1)?.cols, 132);
    await resize(native, 132, 40, false, false);
    assert.deepEqual(fixture.resizes.at(-1), { cols: 80, rows: 24 });
    await resize(native, 132, 40);
    native.close();
    await once(native, "close");
    await settle();
    assert.deepEqual(fixture.resizes.at(-1), { cols: 80, rows: 24 });
    assert.equal(frames.at(-1)?.cols, 80);
  } finally {
    if (native.readyState !== native.CLOSED) {
      native.close();
      await once(native, "close");
    }
    await closeSocketAndServer(browser, server);
  }
});

await test("negotiated output carries the shared grid and all viewers resync after detach", async () => {
  const fixture = terminalFixture();
  const { server, url, sessionId } = await terminalServer(fixture.terminal, "shared-grid");
  const wide = new WebSocket(url);
  const narrow = new WebSocket(url);
  const frames: Array<{ cols: number; rows: number; data: string }> = [];
  wide.on("message", (data, binary) => {
    if (binary && data.toString()) frames.push(JSON.parse(data.toString()));
  });
  try {
    await Promise.all([once(wide, "open"), once(narrow, "open")]);
    wide.send(JSON.stringify({ type: "resize", cols: 120, rows: 40, outputGeometry: true }));
    await once(wide, "message");
    narrow.send(JSON.stringify({ type: "resize", cols: 80, rows: 24 }));
    await once(narrow, "message");
    await settle();
    assert.deepEqual(frames.at(-1), { type: "output", cols: 80, rows: 24, data: "snapshot:80x24" });
    broadcastTerminalOutput(sessionId, "│ live output │\r\n");
    await settle();
    assert.deepEqual(frames.at(-1), {
      type: "output",
      cols: 80,
      rows: 24,
      data: "│ live output │\r\n",
    });
    narrow.close();
    await once(narrow, "close");
    await settle();
    assert.deepEqual(frames.at(-1), {
      type: "output",
      cols: 120,
      rows: 40,
      data: "snapshot:120x40",
    });
  } finally {
    if (narrow.readyState !== narrow.CLOSED) {
      narrow.close();
      await once(narrow, "close");
    }
    await closeSocketAndServer(wide, server);
  }
});

/**
 * Collects every frame. Nothing is filtered by content: a resync is itself a
 * snapshot frame, so screening those out would hide the behaviour under test.
 */
function collectOutput(client: WebSocket) {
  const frames: string[] = [];
  client.on("message", (data) => {
    frames.push(data.toString());
  });
  return frames;
}

async function settle(times = 6) {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
}

/** Attach, prime with a resize, and wait until the client is registered. */
async function attachPrimedClient(url: string) {
  const client = new WebSocket(url);
  await once(client, "open");
  const frames = collectOutput(client);
  client.send(JSON.stringify({ type: "resize", cols: 80, rows: 24 }));
  await settle();
  // Drop the priming snapshot so each test counts only what it broadcast.
  frames.length = 0;
  return { client, frames };
}

await test("an ack over the socket arms flow control and gates output until credited", async () => {
  const { terminal } = terminalFixture();
  const { server, url, sessionId } = await terminalServer(terminal, "session-flow-gate");
  const { client, frames } = await attachPrimedClient(url);

  client.send(JSON.stringify({ type: "ack", units: 0 }));
  await settle();

  const half = "a".repeat(Math.floor(highWaterUnits / 2));
  broadcastTerminalOutput(sessionId, half); // sent: unacked = high/2
  broadcastTerminalOutput(sessionId, half); // sent: unacked = high
  broadcastTerminalOutput(sessionId, "TAIL"); // queued: at the mark
  await settle(10);
  assert.equal(frames.length, 2, "the third frame must wait behind the high-water mark");

  client.send(JSON.stringify({ type: "ack", units: highWaterUnits }));
  await settle(10);
  assert.equal(frames.length, 3, "crediting the client drains its queue");
  assert.equal(frames[2], "TAIL");

  await closeSocketAndServer(client, server);
});

await test("a client that never acks is not throttled at all", async () => {
  const { terminal } = terminalFixture();
  const { server, url, sessionId } = await terminalServer(terminal, "session-flow-legacy");
  const { client, frames } = await attachPrimedClient(url);

  // No ack is ever sent: this is an older build, a CLI, or a test. It must keep
  // receiving everything rather than stalling behind a mark it never clears.
  const chunk = "b".repeat(highWaterUnits);
  for (let i = 0; i < 4; i += 1) broadcastTerminalOutput(sessionId, chunk);
  await settle(14);
  assert.equal(frames.length, 4);

  await closeSocketAndServer(client, server);
});

await test("a client far past the pending cap is resynced from a snapshot", async () => {
  const { terminal } = terminalFixture();
  const { server, url, sessionId } = await terminalServer(terminal, "session-flow-resync");
  const { client, frames } = await attachPrimedClient(url);

  client.send(JSON.stringify({ type: "ack", units: 0 }));
  await settle();

  broadcastTerminalOutput(sessionId, "c".repeat(highWaterUnits));
  let queued = 0;
  while (queued <= pendingCapUnits) {
    broadcastTerminalOutput(sessionId, "d".repeat(1_000_000));
    queued += 1_000_000;
  }
  client.send(JSON.stringify({ type: "ack", units: highWaterUnits }));
  await settle(14);

  const last = frames.at(-1) ?? "";
  assert.ok(
    last.startsWith("snapshot:"),
    `after dropping a hopeless backlog the client is handed a fresh screen, got ${last.slice(0, 40)}`,
  );

  await closeSocketAndServer(client, server);
});

await test("one stalled client does not hold up another on the same session", async () => {
  const { terminal } = terminalFixture();
  const { server, url, sessionId } = await terminalServer(terminal, "session-flow-isolation");
  const slow = await attachPrimedClient(url);
  const fast = await attachPrimedClient(url);

  // Only the slow client arms flow control, then stops acking.
  slow.client.send(JSON.stringify({ type: "ack", units: 0 }));
  await settle();

  const chunk = "e".repeat(highWaterUnits);
  for (let i = 0; i < 3; i += 1) broadcastTerminalOutput(sessionId, chunk);
  await settle(16);

  // A full high-water chunk lets exactly one frame through before the mark is
  // reached; the rest back up behind it.
  assert.equal(slow.frames.length, 1, "the stalled client backs up");
  assert.equal(fast.frames.length, 3, "its neighbour keeps flowing untouched");

  slow.client.close();
  await once(slow.client, "close");
  await closeSocketAndServer(fast.client, server);
});

await test("a responsive client is pinged and left connected", async () => {
  const fixture = terminalFixture();
  const { server, url } = await terminalServer(fixture.terminal, "session-1", {
    pingIntervalMs: 25,
  });
  const client = new WebSocket(url);

  await once(client, "open");
  // ws auto-pongs, so this client keeps answering.
  await once(client, "ping");
  await once(client, "ping");

  assert.equal(client.readyState, WebSocket.OPEN);

  await closeSocketAndServer(client, server);
});

await test("a client that vanishes stops pinning the shared terminal grid", async () => {
  // The harm from a client the daemon never cleans up is not the wasted socket:
  // A legacy raw-output viewer constrains the shared rmux grid, so a viewer
  // that is gone letterboxes the session for everyone still watching.
  // The keepalive is what turns a peer that died
  // without a FIN into this close.
  //
  // The missed-pong path itself is unit-tested in `socket-keepalive.test.ts`
  // rather than here: bun's `ws` shim ignores the `autoPong: false` option
  // (verified — the client pongs anyway), so a silent peer cannot be expressed
  // against a real server in this runtime.
  const fixture = terminalFixture();
  const { server, url } = await terminalServer(fixture.terminal, "session-1", {
    pingIntervalMs: 25,
  });

  const wide = new WebSocket(url);
  await once(wide, "open");
  wide.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
  await once(wide, "message");

  const narrow = new WebSocket(url);
  await once(narrow, "open");
  narrow.send(JSON.stringify({ type: "resize", cols: 80, rows: 24 }));
  await once(narrow, "message");

  // The narrow client now owns the shared window.
  assert.deepEqual(fixture.resizes.at(-1), { cols: 80, rows: 24 });

  // Vanish without a handshake. Note: a bun `ws` client that terminates itself
  // never emits its own "close", so wait on what the SERVER did, not the client.
  narrow.terminate();
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (fixture.resizes.at(-1)?.cols === 120) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.deepEqual(
    fixture.resizes.at(-1),
    { cols: 120, rows: 40 },
    "the surviving client's grid must be restored once the dead one leaves",
  );

  await closeSocketAndServer(wide, server);
});
