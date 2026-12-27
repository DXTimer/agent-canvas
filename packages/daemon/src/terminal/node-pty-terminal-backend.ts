import { createRequire } from "node:module";
import type { LiveTerminalBackend, TerminalExit } from "./terminal-backend-types";

const requireNative = createRequire(import.meta.url);

type NodePtyModule = typeof import("@lydell/node-pty");
type NodePtyInstance = ReturnType<NodePtyModule["spawn"]>;

function loadNodePty() {
  return requireNative("@lydell/node-pty") as NodePtyModule;
}

export class NodePtyTerminalBackend implements LiveTerminalBackend {
  readonly source = "claude-code-node-pty";
  private readonly term: NodePtyInstance;

  constructor(
    command: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number },
  ) {
    this.term = loadNodePty().spawn(command, args, {
      name: "xterm-256color",
      cols: options.cols,
      rows: options.rows,
      cwd: options.cwd,
      env: options.env,
    });
  }

  write(data: Buffer | string) {
    this.term.write(Buffer.isBuffer(data) ? data.toString("utf8") : data);
  }

  writeLine(text: string) {
    this.term.write(`${text}\r`);
  }

  resize(cols: number, rows: number) {
    this.term.resize(cols, rows);
  }

  kill() {
    this.term.kill();
  }

  async stop() {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        listener.dispose();
        reject(new Error("Managed PTY exit was not acknowledged."));
      }, 10_000);
      const listener = this.term.onExit(() => {
        clearTimeout(timer);
        listener.dispose();
        resolve();
      });
      try {
        this.kill();
      } catch (error) {
        clearTimeout(timer);
        listener.dispose();
        reject(error);
      }
    });
  }

  onData(listener: (text: string) => void) {
    this.term.onData(listener);
  }

  onExit(listener: (exit: TerminalExit) => void) {
    this.term.onExit(({ exitCode, signal }) => listener({ exitCode, signal }));
  }
}
