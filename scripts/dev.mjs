import { developmentEnvironment } from "./development-environment.ts";
import { developmentPorts, requireDevelopmentPort } from "./development-ports.ts";
import { DevelopmentProcesses } from "./development-processes.ts";

const environment = await developmentEnvironment();
const { daemon: daemonPort, control: controlPort } = developmentPorts(environment);
try {
  await requireDevelopmentPort(daemonPort, "Daemon");
  await requireDevelopmentPort(controlPort, "Vite");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
const healthUrl = `http://127.0.0.1:${daemonPort}/health`;
const startupTimeoutMs = Number(environment.AGENT_CANVAS_DAEMON_STARTUP_TIMEOUT_MS ?? 20_000);

const startup = new AbortController();
const children = new DevelopmentProcesses({
  cwd: process.cwd(),
  environment,
  onExit(name, code, signal) {
    const suffix = signal ? `signal ${signal}` : `code ${code ?? 0}`;
    console.error(`${name} exited with ${suffix}`);
    void shutdown(code || 1);
  },
  onError(name, error) {
    console.error(`${name} failed to start: ${error.message}`);
    void shutdown(1);
  },
});
let shutdownPromise;
let parentCheck;
function shutdown(code) {
  shutdownPromise ??= (async () => {
    startup.abort();
    clearInterval(parentCheck);
    await children.stop();
    process.exit(code);
  })();
  return shutdownPromise;
}

async function waitForDaemon() {
  const deadline = Date.now() + startupTimeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    startup.signal.throwIfAborted();
    try {
      const response = await fetch(healthUrl, {
        signal: AbortSignal.any([startup.signal, AbortSignal.timeout(1_000)]),
      });
      if (response.ok) return;
      lastError = `${response.status} ${response.statusText}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Daemon did not become healthy at ${healthUrl}: ${lastError}`);
}

for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
]) {
  // Keep handling repeat signals while awaiting child exit.
  process.on(signal, () => void shutdown(code));
}
// `bun run dev` is itself a parent process. If it is killed without forwarding
// a signal, close this launcher too instead of leaving the whole stack behind.
const parentPid = process.ppid;
if (parentPid > 1) {
  parentCheck = setInterval(() => {
    try {
      process.kill(parentPid, 0);
    } catch (error) {
      if (error.code === "ESRCH") void shutdown(0);
    }
  }, 500);
  parentCheck.unref();
}

// The environment was resolved above. Do not resolve separately for each child
// or let Bun load stale generated dotenv output as a second upstream source.
try {
  const skillsBuild = Bun.spawn(
    ["cargo", "build", "--locked", "--manifest-path", "packages/skills-manager-host/Cargo.toml"],
    { cwd: process.cwd(), stdout: "inherit", stderr: "inherit" },
  );
  if ((await skillsBuild.exited) !== 0) throw new Error("Skills Manager host build failed.");
  children.start("daemon", "bun", "packages/daemon/src/index.ts");
  await waitForDaemon();
  startup.signal.throwIfAborted();
  // Vite's WebSocket proxy uses Node's net.Socket.destroySoon(), which Bun's
  // upgraded sockets do not implement. A rejected handshake must not crash
  // control (and consequently stop the daemon).
  children.start("control", "node", "node_modules/vite/bin/vite.js", [
    "--host",
    "127.0.0.1",
    "packages/control",
  ]);
} catch (error) {
  if (!startup.signal.aborted) console.error(error instanceof Error ? error.message : error);
  await (shutdownPromise ?? shutdown(1));
}
