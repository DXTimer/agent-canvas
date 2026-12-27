import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("./development-entry.mjs", import.meta.url));

/** Own only the services we spawn; never signal a process discovered by port. */
export class DevelopmentProcesses {
  private children = new Map<ChildProcess, Promise<void>>();
  private stopping: Promise<void> | undefined;

  constructor(
    private options: {
      cwd: string;
      environment: NodeJS.ProcessEnv;
      onExit: (name: string, code: number | null, signal: NodeJS.Signals | null) => void;
      onError: (name: string, error: Error) => void;
      graceMs?: number;
    },
  ) {}

  start(name: string, runtime: string, filename: string, args: string[] = []) {
    if (this.stopping) throw new Error("Development services are stopping.");
    const child = spawn(
      runtime,
      [...(runtime === "bun" ? ["--no-env-file"] : []), entry, filename, ...args],
      {
        cwd: this.options.cwd,
        env: this.options.environment,
        stdio: ["inherit", "inherit", "inherit", "ipc"],
      },
    );
    const exited = new Promise<void>((resolve) => {
      child.once("error", (error) => {
        resolve();
        this.children.delete(child);
        if (!this.stopping) this.options.onError(name, error);
      });
      child.once("exit", (code, signal) => {
        resolve();
        this.children.delete(child);
        if (!this.stopping) this.options.onExit(name, code, signal);
      });
    });
    this.children.set(child, exited);
    return child;
  }

  stop(): Promise<void> {
    this.stopping ??= this.stopChildren();
    return this.stopping;
  }

  private async stopChildren() {
    const children = [...this.children];
    for (const [child] of children) child.kill("SIGTERM");
    // A delivered signal is not an exit. Wait before releasing the launcher,
    // and bound shutdown if a service has installed a stuck signal handler.
    const force = setTimeout(() => {
      for (const [child] of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
    }, this.options.graceMs ?? 5_000);
    try {
      await Promise.all(children.map(([, exited]) => exited));
    } finally {
      clearTimeout(force);
    }
  }
}
