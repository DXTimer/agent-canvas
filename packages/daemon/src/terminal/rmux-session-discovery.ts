import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { rmuxEndpointForSession } from "./rmux-control-helpers";

const AGENT_CANVAS_SOCKET =
  /^agent-canvas-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function rmuxSocketDirectory(uid = process.getuid?.()) {
  return uid === undefined ? undefined : join("/tmp", `rmux-${uid}`);
}

export function sessionIdFromRmuxSocketName(name: string) {
  return AGENT_CANVAS_SOCKET.exec(name)?.[1];
}

export function discoverAgentCanvasRmuxSessionIds(
  socketDirectory = rmuxSocketDirectory(),
): string[] {
  if (!socketDirectory) return [];
  try {
    return readdirSync(socketDirectory)
      .filter((name) => {
        if (!sessionIdFromRmuxSocketName(name)) return false;
        try {
          return lstatSync(join(socketDirectory, name)).isSocket();
        } catch {
          return false;
        }
      })
      .map((name) => sessionIdFromRmuxSocketName(name)!)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Stops only the rmux server process that owns this exact Agent Canvas socket.
 * This is the compatibility fallback used when a package upgrade leaves an old
 * rmux server alive but the new client can no longer speak its protocol.
 */
export function terminateIncompatibleRmuxServer(sessionId: string) {
  const socketDirectory = rmuxSocketDirectory();
  if (!socketDirectory) return false;
  let socketPath: string;
  try {
    // lsof compares the kernel's canonical Unix-socket path. On macOS /tmp is a
    // symlink to /private/tmp, so passing the non-canonical spelling finds no
    // owner even though the socket is live.
    socketPath = realpathSync(join(socketDirectory, rmuxEndpointForSession(sessionId).socketName));
  } catch {
    return false;
  }
  let pids: number[];
  try {
    pids = execFileSync("lsof", ["-t", socketPath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 2_000,
    })
      .split(/\s+/)
      .map(Number)
      .filter((pid) => Number.isSafeInteger(pid) && pid > 1);
  } catch {
    return false;
  }

  let terminated = false;
  for (const pid of new Set(pids)) {
    try {
      const command = execFileSync("ps", ["-p", String(pid), "-o", "comm="], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 2_000,
      }).trim();
      if (!isRmuxServerCommand(command)) continue;
      process.kill(pid, "SIGTERM");
      terminated = true;
    } catch {
      // The process may have exited between lsof and kill.
    }
  }
  return terminated;
}

export function isRmuxServerCommand(command: string) {
  const executable = basename(command.trim());
  return executable === "rmux" || executable === "rmux-daemon";
}
