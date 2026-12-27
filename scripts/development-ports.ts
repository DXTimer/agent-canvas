import { createServer } from "node:net";

export function developmentPorts(environment: NodeJS.ProcessEnv) {
  function port(name: string, fallback: number) {
    const value = environment[name] ?? String(fallback);
    if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535)
      throw new Error(`${name} must be a port between 1 and 65535.`);
    return Number(value);
  }
  const daemon = port("AGENT_CANVAS_DAEMON_PORT", 43187);
  const control = port("AGENT_CANVAS_CONTROL_PORT", 5173);
  if (daemon === control) throw new Error("Daemon and Vite must use different ports.");
  return { daemon, control };
}

/** Fail before opening the database or launching providers in a second daemon. */
export async function requireDevelopmentPort(port: number, name: string) {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      reject(
        error.code === "EADDRINUSE"
          ? new Error(
              `${name} port ${port} is already in use. Connect with bun run dev:desktop; use bun run dev:control only if the frontend is not running yet. To restart the daemon, finish local work and stop its owning terminal or Host first. No existing process was stopped.`,
            )
          : error,
      );
    });
    server.listen(port, "127.0.0.1", () =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
}
