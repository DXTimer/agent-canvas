import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocket } from "ws";
import { RmuxControlTerminalBackend } from "../packages/daemon/src/terminal/rmux-terminal-backend.ts";
import { configureTerminalWebSocketUpgrade } from "../packages/daemon/src/terminal/websocket-upgrade.ts";
import { broadcastTerminalOutput } from "../packages/daemon/src/terminal/client-connections.ts";

/** Actual AppKit/Metal, rmux backend and daemon arbiter with a browser protocol client. */
export async function verifyNativeViewport(command, directory, rmux, endpoint) {
  const id = endpoint.slice("agent-canvas-".length);
  const terminal = new RmuxControlTerminalBackend(id, "/bin/sh", [], {
    mode: "attach",
    cwd: directory,
    env: process.env,
    cols: 80,
    rows: 24,
  });
  terminal.onData((data, sequence) => broadcastTerminalOutput(id, data, sequence));
  const server = createServer();
  configureTerminalWebSocketUpgrade({
    server,
    bindHost: "127.0.0.1",
    port: 0,
    localHostId: "native-acceptance",
    liveTerminalSessions: new Map([[id, terminal]]),
    getSession: (sessionId) => (sessionId === id ? { id, status: "running" } : undefined),
    listHosts: () => [],
    upsertHost: () => ({ id: "native-acceptance" }),
    assertLocalWritable: () => {},
    assertHostWritable: () => {},
    assertTerminalAllowed: () => {},
    readLocalTerminalLog: () => "",
    getTrustRecord: () => undefined,
    signedRequestHeaders: () => new Headers(),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `ws://127.0.0.1:${server.address().port}/ws/sessions/${id}/terminal`;
  const browser = new WebSocket(url);
  const native = new WebSocket(`${url}?viewer=native`);
  const frames = [],
    nativeMessages = [],
    phases = [];
  browser.on("message", (data, binary) => {
    if (binary && data.length) frames.push(JSON.parse(String(data)));
  });
  native.on("message", (data) => {
    if (data.length) nativeMessages.push(String(data));
  });
  let child;
  try {
    await Promise.all([once(browser, "open"), once(native, "open")]);
    await until(() => nativeMessages.includes('{"type":"native-ready"}'));
    browser.send(
      JSON.stringify({
        type: "resize",
        cols: 80,
        rows: 24,
        outputGeometry: true,
        visible: true,
        focused: false,
      }),
    );
    await until(() => frames.at(-1)?.cols === 80);
    child = Bun.spawn(command, {
      env: { ...process.env, AGENT_CANVAS_NATIVE_ACCEPTANCE_VIEWPORT: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const errors = new Response(child.stderr).text();
    let pending = "",
      latest;
    for await (const chunk of child.stdout) {
      pending += Buffer.from(chunk).toString("utf8");
      let newline;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (line.startsWith("GEOMETRY ")) {
          latest = JSON.parse(line.slice(9));
          assert.equal(latest.endpoint, endpoint);
          native.send(JSON.stringify({ type: "resize", outputGeometry: true, ...latest }));
        } else if (line.startsWith("PHASE ")) {
          const phase = line.slice(6);
          assert.ok(latest, "Native geometry callback did not fire");
          const expected =
            phase === "hidden" || phase === "closed" ? { cols: 80, rows: 24 } : latest;
          await until(() => {
            const actual = execFileSync(
              rmux,
              [
                "-L",
                endpoint,
                "display-message",
                "-p",
                "-t",
                endpoint,
                "#{pane_width}:#{pane_height}",
              ],
              { encoding: "utf8" },
            ).trim();
            return (
              actual === `${expected.cols}:${expected.rows}` &&
              frames.at(-1)?.cols === expected.cols &&
              frames.at(-1)?.rows === expected.rows
            );
          });
          if (phase === "initial") {
            const flags = execFileSync(
              rmux,
              ["-L", endpoint, "list-clients", "-F", "#{client_flags}"],
              { encoding: "utf8" },
            );
            assert.ok(
              flags.includes("ignore-size"),
              "Native rmux client must disable independent sizing",
            );
          }
          phases.push({ phase, cols: expected.cols, rows: expected.rows });
          writeFileSync(join(directory, phase), "verified");
        }
      }
    }
    const exit = await child.exited;
    assert.equal(exit, 0, await errors);
    assert.deepEqual(
      phases.map(({ phase }) => phase),
      ["initial", "resized", "hidden", "restored", "closed"],
    );
    assert.equal(
      nativeMessages.length,
      1,
      "Native geometry lease received duplicate terminal output",
    );
    await until(
      () =>
        !execFileSync(rmux, ["-L", endpoint, "list-clients", "-F", "#{client_flags}"], {
          encoding: "utf8",
        }).includes("ignore-size"),
    );
    return {
      phases,
      outputFrames: frames.length,
      nativeOutputCopies: 0,
      scope:
        "Real GhosttyKit/AppKit, rmux and daemon viewport arbiter; browser WebSocket protocol client; isolated shell workload",
    };
  } finally {
    child?.kill();
    for (const socket of [native, browser]) {
      if (socket.readyState !== socket.CLOSED) {
        socket.close();
        await once(socket, "close");
      }
    }
    await new Promise((resolve) => server.close(resolve));
    terminal.kill();
  }
}

async function until(check) {
  const deadline = Date.now() + 4000;
  while (!check()) {
    if (Date.now() >= deadline)
      throw new Error("Native/browser viewport synchronization timed out");
    await Bun.sleep(20);
  }
}
