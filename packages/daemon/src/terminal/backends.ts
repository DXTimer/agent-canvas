import { appendFile } from "node:fs/promises";
import { NodePtyTerminalBackend } from "./node-pty-terminal-backend";
import {
  RmuxControlTerminalBackend,
  rmuxSessionExists as rmuxBackendSessionExists,
} from "./rmux-terminal-backend";
import type { LiveTerminalBackend } from "./terminal-backend-types";
export type { LiveTerminalBackend, TerminalExit } from "./terminal-backend-types";

export const terminalBackendKind = process.env.AGENT_CANVAS_TERMINAL_BACKEND ?? "rmux";

/**
 * Appends a terminal chunk without blocking the thread that forwards it.
 *
 * This runs once per PTY chunk, on `term.onData` — the most latency-sensitive
 * path in the daemon, since it is literally how terminal output reaches the
 * client. A CPU profile of a serving daemon put the synchronous version at 17%
 * of main-thread self time, the single largest cost after the statement cache
 * landed, which makes it the thing most directly responsible for the terminal
 * feeling slow.
 *
 * Order is preserved per file by chaining rather than by blocking: each append
 * waits for the previous one to the SAME path, so a session's log stays in the
 * order its chunks arrived, while other sessions and the rest of the loop carry
 * on. Two sessions never wait for each other.
 *
 * Deliberately not awaited by callers. The log is a diagnostic trail, and
 * making the PTY forward path wait on a disk write to keep it exactly caught up
 * is the trade this exists to undo. A crash can therefore lose the tail —
 * accepted, and the same trade already ruled for raw event logs. What must not
 * happen is a lost rejection, because a silently failing log looks identical to
 * an idle session, so every chain ends in the error path.
 */
const terminalLogChains = new Map<string, Promise<void>>();

export function writeTerminalLogChunk(path: string, source: string, text: string) {
  const previous = terminalLogChains.get(path) ?? Promise.resolve();
  const chain = previous
    .then(() => appendFile(path, text))
    .catch((error: unknown) => {
      console.error(`Writing the ${source} terminal log at ${path} failed.`, error);
    })
    .finally(() => {
      // Only the last link clears the entry; anything queued behind it has
      // already replaced the chain with its own link.
      if (terminalLogChains.get(path) === chain) terminalLogChains.delete(path);
    });
  terminalLogChains.set(path, chain);
}

/** Resolves once every queued append has been written. For shutdown and tests. */
export async function flushTerminalLogs() {
  while (terminalLogChains.size) {
    await Promise.all([...terminalLogChains.values()]);
  }
}

export function createTerminalBackend(
  sessionId: string,
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number },
): LiveTerminalBackend {
  if (terminalBackendKind === "node-pty") {
    return new NodePtyTerminalBackend(command, args, options);
  }
  if (terminalBackendKind === "rmux") {
    return new RmuxControlTerminalBackend(sessionId, command, args, options);
  }
  throw new Error(`Unknown terminal backend: ${terminalBackendKind}`);
}

export function attachTerminalBackend(
  sessionId: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number },
): LiveTerminalBackend {
  if (terminalBackendKind !== "rmux") {
    throw new Error(
      `Restart recovery is not supported for terminal backend: ${terminalBackendKind}`,
    );
  }
  return new RmuxControlTerminalBackend(sessionId, "", [], { ...options, mode: "attach" });
}

export function rmuxSessionExists(sessionId: string) {
  if (terminalBackendKind !== "rmux") return false;
  return rmuxBackendSessionExists(sessionId);
}
