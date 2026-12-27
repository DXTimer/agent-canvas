import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const root = fileURLToPath(new URL("../", import.meta.url));

test("control survives rejected terminal upgrades and still proxies terminal bytes", async () => {
  // Exercise the actual standalone development command and Vite configuration.
  // A normal HTTP reply to an upgrade is the path that called Bun's missing
  // socket.destroySoon() and killed both development processes.
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const command = manifest.scripts["dev:control"].split(" -- ").at(-1).split(" ");
  const startup = await readFile(new URL("./dev.mjs", import.meta.url), "utf8");
  expect(command[0]).toBe("node");
  expect(startup).toMatch(
    /start\("control",\s*\[[\s\S]*?"node",\s*"node_modules\/vite\/bin\/vite.js"/,
  );

  const upstream = spawn("node", ["scripts/fixtures/terminal-proxy-upstream.mjs"], {
    cwd: root,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const upstreamPort = Number((await once(upstream.stdout, "data"))[0].toString().trim());
  const portReservation = createServer();
  portReservation.listen(0, "127.0.0.1");
  await once(portReservation, "listening");
  const controlPort = (portReservation.address() as { port: number }).port;
  await new Promise<void>((resolve) => portReservation.close(() => resolve()));
  const child = spawn(
    command[0],
    [...command.slice(1), "--port", String(controlPort), "--strictPort"],
    {
      cwd: root,
      env: {
        ...process.env,
        NO_COLOR: "1",
        AGENT_CANVAS_DAEMON_PORT: String(upstreamPort),
        AGENT_CANVAS_CONTROL_PORT: String(controlPort),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  const collect = (chunk: Buffer) => {
    output += chunk.toString();
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  let client: WebSocket | undefined;
  try {
    const deadline = Date.now() + 20_000;
    while (!output.match(/http:\/\/127\.0\.0\.1:\d+/)) {
      if (child.exitCode !== null || Date.now() > deadline)
        throw new Error(`Control failed to start: ${output}`);
      await Bun.sleep(25);
    }
    const base = output.match(/http:\/\/127\.0\.0\.1:\d+/)![0];
    const terminalUrl = base.replace("http:", "ws:") + "/ws/sessions/proxy-regression/terminal";
    const denied = createConnection({ host: "127.0.0.1", port: Number(new URL(base).port) });
    denied.setTimeout(5_000, () =>
      denied.destroy(new Error("Terminal rejection did not complete")),
    );
    const response = new Promise<string>((resolve, rejectResponse) => {
      let data = "";
      denied.on("data", (chunk) => {
        data += chunk.toString();
      });
      denied.once("end", () => resolve(data));
      denied.once("error", rejectResponse);
    });
    denied.write(
      `GET /ws/sessions/proxy-regression/terminal HTTP/1.1\r\nHost: ${new URL(base).host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
    );
    const rejected = await response;
    if (!rejected) throw new Error(`Empty terminal response. Control output: ${output}`);
    expect(rejected).toContain("HTTP/1.1 401 Unauthorized");
    expect(rejected.endsWith("denied")).toBe(true);
    expect(await (await fetch(`${base}/health`)).text()).toBe("healthy");
    expect(child.exitCode).toBeNull();
    await fetch(`http://127.0.0.1:${upstreamPort}/allow`, { method: "POST" });
    client = new WebSocket(terminalUrl);
    const ready = once(client, "message");
    await once(client, "open");
    expect((await ready)[0].toString()).toBe("terminal ready\r\n");
    const echoed = once(client, "message");
    const input = Buffer.from([0x1b, 0x5b, 0x41, 0x00, 0xff]);
    client.send(input);
    const [data, binary] = await echoed;
    expect(Buffer.from(data)).toEqual(input);
    expect(binary).toBe(true);
    expect(output).not.toContain("destroySoon is not a function");
  } finally {
    client?.terminate();
    upstream.kill("SIGTERM");
    if (child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  }
}, 30_000);
