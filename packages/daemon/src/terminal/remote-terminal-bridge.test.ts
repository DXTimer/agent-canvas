import { strict as assert } from "node:assert";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import test from "node:test";
import type { HostRecord } from "@agent-canvas/shared";
import { WebSocket, WebSocketServer } from "ws";

import { bridgeRemoteTerminal } from "./remote-terminal-bridge";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing test server address");
  return address.port;
}

async function closeServer(server: Server) {
  server.close();
  await once(server, "close");
}

await test("buffers resize and keyboard frames until the remote terminal socket opens", async () => {
  const remoteServer = createServer();
  const remoteWss = new WebSocketServer({ noServer: true });
  let releaseRemoteUpgrade: (() => void) | undefined;
  let resolveRemoteUpgradeStarted: (() => void) | undefined;
  const remoteUpgradeStarted = new Promise<void>((resolve) => {
    resolveRemoteUpgradeStarted = resolve;
  });
  remoteServer.on("upgrade", (request, socket, head) => {
    releaseRemoteUpgrade = () => {
      remoteWss.handleUpgrade(request, socket, head, (remote) => {
        remoteWss.emit("connection", remote, request);
      });
    };
    resolveRemoteUpgradeStarted?.();
  });
  const remotePort = await listen(remoteServer);

  const receivedFrames = new Promise<Array<{ text: string; isBinary: boolean }>>(
    (resolve, reject) => {
      remoteWss.on("connection", (remote) => {
        const frames: Array<{ text: string; isBinary: boolean }> = [];
        remote.on("message", (data, isBinary) => {
          frames.push({ text: data.toString(), isBinary });
          if (frames.length === 2) resolve(frames);
        });
        remote.on("error", reject);
      });
    },
  );

  const bridgeServer = createServer();
  const bridgeWss = new WebSocketServer({ server: bridgeServer });
  const remoteHost = {
    id: "remote-host",
    address: `http://127.0.0.1:${remotePort}`,
    pairing: { state: "paired" },
  } as HostRecord;
  bridgeWss.on("connection", (client) => {
    bridgeRemoteTerminal({
      client,
      targetHostId: remoteHost.id,
      sessionId: "session-1",
      findHost: () => remoteHost,
      assertWritable: () => undefined,
      assertTerminal: () => undefined,
      signedRequestHeaders: () => new Headers(),
    });
  });
  const bridgePort = await listen(bridgeServer);

  const browser = new WebSocket(`ws://127.0.0.1:${bridgePort}`);
  await once(browser, "open");
  await remoteUpgradeStarted;

  const resize = JSON.stringify({ type: "resize", cols: 197, rows: 48 });
  browser.send(resize);
  browser.send(Buffer.from("question\r"));
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.ok(releaseRemoteUpgrade, "the bridge should have started the remote upgrade");
  releaseRemoteUpgrade();
  assert.deepEqual(await receivedFrames, [
    { text: resize, isBinary: false },
    { text: "question\r", isBinary: true },
  ]);

  browser.close();
  await once(browser, "close");
  bridgeWss.close();
  remoteWss.close();
  await closeServer(bridgeServer);
  await closeServer(remoteServer);
});

/** Drive only the host-admissibility gate: does this host get a 1008, or a dial-out? */
function admissionOutcome(pairing: HostRecord["pairing"]) {
  const closes: Array<{ code: number; reason: string }> = [];
  let dialled = false;
  const host: HostRecord = {
    id: "remote-1",
    name: "Remote",
    // Unroutable on purpose: reaching the dial-out is the signal, not connecting.
    address: "http://127.0.0.1:1",
    daemonVersion: "test",
    capabilities: [],
    lastSeen: "2026-09-05T00:00:00.000Z",
    status: "online",
    pairing,
  };
  bridgeRemoteTerminal({
    client: {
      readyState: 1,
      OPEN: 1,
      CONNECTING: 0,
      close: (code: number, reason: string) => closes.push({ code, reason }),
      on: () => undefined,
      send: () => undefined,
    } as never,
    targetHostId: "remote-1",
    sessionId: "session-1",
    findHost: () => host,
    assertWritable: () => undefined,
    assertTerminal: () => undefined,
    signedRequestHeaders: () => {
      dialled = true;
      return new Headers();
    },
  });
  return { rejected: closes.length > 0, code: closes[0]?.code, dialled };
}

await test("a host mid-pairing-flap still gets a terminal connection attempt", () => {
  // `error` is transient: a healthy tailscale peer passes through it on any
  // blip (measured at 4 of 8 terminal connections, each cleared by the next
  // heartbeat). Rejecting on it killed the terminal for every session on that
  // host, which reads to a user as a session that has gone dead.
  const flapping = admissionOutcome({
    state: "error",
    lastSeen: "2026-09-05T00:00:00.000Z",
    address: "http://remote.test",
    pairedAt: "2026-08-01T00:00:00.000Z",
  });

  assert.equal(flapping.rejected, false, "an errored host that was paired must still be tried");
  assert.equal(flapping.dialled, true);
});

await test("a paired host is admitted", () => {
  const paired = admissionOutcome({
    state: "paired",
    lastSeen: "2026-09-05T00:00:00.000Z",
    address: "http://remote.test",
  });

  assert.equal(paired.rejected, false);
  assert.equal(paired.dialled, true);
});

await test("a host that never completed pairing is still rejected", () => {
  // Nothing to connect with: no handshake ever finished, so there is no
  // credential to sign with and the attempt could only fail.
  for (const state of ["unpaired", "pairing"] as const) {
    const outcome = admissionOutcome({
      state,
      lastSeen: "2026-09-05T00:00:00.000Z",
      address: "http://remote.test",
    });
    assert.equal(outcome.rejected, true, `${state} must be rejected`);
    assert.equal(outcome.code, 1008);
    assert.equal(outcome.dialled, false);
  }

  const errorWithoutHandshake = admissionOutcome({
    state: "error",
    lastSeen: "2026-09-05T00:00:00.000Z",
    address: "http://remote.test",
  });
  assert.equal(errorWithoutHandshake.rejected, true, "error with no pairedAt has no credential");
});
