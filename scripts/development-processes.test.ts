import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const project = resolve(import.meta.dir, "..");

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function until(check: () => Promise<boolean>, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for development process state");
    await Bun.sleep(25);
  }
}

async function responds(port: number) {
  try {
    await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(200) });
    return true;
  } catch {
    return false;
  }
}

async function fixture(extraEnvironment = "") {
  const root = await mkdtemp(join(tmpdir(), "ac-dev-lifecycle-"));
  const daemonPort = await freePort();
  let controlPort = await freePort();
  while (controlPort === daemonPort) controlPort = await freePort();
  for (const directory of [".agent-canvas/local", "packages/daemon/src", "node_modules/vite/bin"])
    await mkdir(join(root, directory), { recursive: true });
  await writeFile(join(root, "node_modules/vite/package.json"), '{"type":"module"}');
  await writeFile(
    join(root, ".agent-canvas/environments.json"),
    await readFile(join(project, ".agent-canvas/environments.json")),
  );
  await writeFile(
    join(root, ".agent-canvas/local/development.env"),
    `AGENT_CANVAS_DAEMON_PORT=${daemonPort}\nAGENT_CANVAS_CONTROL_PORT=${controlPort}\n${extraEnvironment}`,
  );
  for (const [name, file, port] of [
    ["daemon", "packages/daemon/src/index.ts", daemonPort],
    ["control", "node_modules/vite/bin/vite.js", controlPort],
  ] as const) {
    await writeFile(
      join(root, file),
      `
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(root, `${name}.pid`))}, String(process.pid));
if (process.env.TEST_IGNORE_TERM === "1") process.on("SIGTERM", () => {});
else if (process.env.TEST_DELAY_TERM === "1") process.on("SIGTERM", () => setTimeout(() => process.exit(0), 200));
createServer((request, response) => {
  response.writeHead(process.env.TEST_UNHEALTHY === "1" ? 503 : 200);
  response.end('{"ok":true}');
}).listen(${port}, "127.0.0.1");
`,
    );
  }
  const children: ChildProcess[] = [];
  const launch = (wrapped = false) => {
    const args = ["--no-env-file", join(project, "scripts/dev.mjs")];
    const child = spawn(process.execPath, wrapped ? ["run", ...args] : args, {
      cwd: root,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let output = "";
    child.stdout!.on("data", (data) => {
      output += data;
    });
    child.stderr!.on("data", (data) => {
      output += data;
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    return { child, exited, output: () => output };
  };
  const stopped = () =>
    until(async () => !(await responds(daemonPort)) && !(await responds(controlPort)));
  return {
    root,
    daemonPort,
    controlPort,
    launch,
    stopped,
    ready: () => until(() => responds(controlPort)),
    async dispose() {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
      for (const name of ["daemon", "control"]) {
        try {
          process.kill(Number(await readFile(join(root, `${name}.pid`), "utf8")), "SIGKILL");
        } catch {
          /* The ordinary success path already stopped both services. */
        }
      }
      await stopped();
      await rm(root, { recursive: true, force: true });
    },
  };
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  test(`dev handles ${signal}, waits for child exit and can immediately restart`, async () => {
    const f = await fixture("TEST_DELAY_TERM=1\n");
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const { child, exited } = f.launch();
        await f.ready();
        child.kill(signal);
        expect(await exited).toBe({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal]);
        expect(await responds(f.daemonPort)).toBe(false);
        expect(await responds(f.controlPort)).toBe(false);
      }
    } finally {
      await f.dispose();
    }
  }, 15000);
}

test("killing the launcher closes its IPC channels instead of orphaning listeners", async () => {
  const f = await fixture();
  try {
    const { child, exited } = f.launch();
    await f.ready();
    child.kill("SIGKILL");
    await exited;
    await f.stopped();
  } finally {
    await f.dispose();
  }
}, 12000);

test("killing the outer bun run process also stops the development stack", async () => {
  const f = await fixture();
  try {
    const { child, exited } = f.launch(true);
    await f.ready();
    child.kill("SIGKILL");
    await exited;
    await f.stopped();
  } finally {
    await f.dispose();
  }
}, 12000);

test("failed daemon readiness stops its listener and never starts the frontend", async () => {
  const f = await fixture("TEST_UNHEALTHY=1\nAGENT_CANVAS_DAEMON_STARTUP_TIMEOUT_MS=400\n");
  try {
    const { exited, output } = f.launch();
    expect(await exited).toBe(1);
    expect(output()).toContain("Daemon did not become healthy");
    expect(await responds(f.daemonPort)).toBe(false);
    expect(await responds(f.controlPort)).toBe(false);
    expect(await Bun.file(join(f.root, "control.pid")).exists()).toBe(false);
  } finally {
    await f.dispose();
  }
}, 12000);

test("a child exit shuts down the sibling service", async () => {
  const f = await fixture();
  try {
    const { exited } = f.launch();
    await f.ready();
    process.kill(Number(await readFile(join(f.root, "daemon.pid"), "utf8")), "SIGTERM");
    expect(await exited).toBe(1);
    expect(await responds(f.controlPort)).toBe(false);
  } finally {
    await f.dispose();
  }
}, 12000);

test("repeated signals still wait, and a stuck service has a bounded shutdown", async () => {
  const f = await fixture("TEST_IGNORE_TERM=1\n");
  try {
    const { child, exited } = f.launch();
    await f.ready();
    child.kill("SIGINT");
    await Bun.sleep(100);
    child.kill("SIGINT");
    expect(await exited).toBe(130);
    expect(await responds(f.daemonPort)).toBe(false);
    expect(await responds(f.controlPort)).toBe(false);
  } finally {
    await f.dispose();
  }
}, 15000);
