/**
 * Service liveness for one preview environment.
 *
 * Two sources, in order:
 *
 * 1. **Supervisor.** When `.env.preview` defines `OVERMIND_SOCKET`, ask
 *    overmind. This is the only source that can see processes with no port —
 *    workers, schedulers, consumers, outbox publishers — which on a real stack
 *    are the majority. `OVERMIND_SOCKET`/`OVERMIND_PROCFILE` are overmind's own
 *    native variables, so `provision.sh` has to write them anyway and the
 *    daemon never has to reproduce the socket-path hashing.
 * 2. **Ports.** Otherwise TCP-connect each port in the ledger. Covers repos
 *    with no supervisor at the cost of seeing only port-holding services.
 *
 * Every probe is read-only. Nothing here starts, stops, or restarts anything.
 */

import { execFile } from "node:child_process";
import { createConnection } from "node:net";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type {
  PreviewService,
  PreviewServiceSource,
  PreviewServiceStatus,
} from "@agent-canvas/shared";
import { commandExists, commandPath } from "../system/commands";

/** A wedged socket must never stall the shared tick. */
const OVERMIND_TIMEOUT_MS = 2_000;
const TCP_PROBE_TIMEOUT_MS = 750;

/** Hard ceiling on ports probed for a single environment. */
export const MAX_PORTS_PER_ENVIRONMENT = 32;

export type SupervisorProbe = {
  /** True when the socket exists but nothing is listening — a leaked supervisor. */
  stale: boolean;
  socketPath?: string;
  statuses: Map<string, PreviewServiceStatus>;
  reachable: boolean;
  /**
   * Whether a socket file exists at all. Distinguishes "the stack was never
   * started" (no file — every process is genuinely `not_started`) from "there
   * is a supervisor we could not reach" (file present — a portless process's
   * state is `unknown`, because nothing here can determine it).
   */
  socketPresent?: boolean;
};

export function overmindAvailable(): boolean {
  return commandExists("overmind");
}

/**
 * `overmind status` prints a fixed whitespace-aligned table:
 *
 *     PROCESS   PID       STATUS
 *     api       85983     running
 *     worker-x  0         dead
 *
 * Process names cannot contain whitespace (Procfile syntax forbids it), so
 * splitting on runs of whitespace is sound.
 */
export function parseOvermindStatus(stdout: string): Map<string, PreviewServiceStatus> {
  const statuses = new Map<string, PreviewServiceStatus>();
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const fields = line.split(/\s+/u);
    if (fields.length < 3) continue;
    const [name, , status] = fields;
    if (name === "PROCESS") continue;
    statuses.set(name, status === "running" ? "running" : "dead");
  }
  return statuses;
}

/**
 * Procfile lines are `name: command`. Comments and blanks are skipped. Only the
 * names matter here — the daemon never runs these commands.
 */
export function parseProcfileNames(contents: string): string[] {
  const names: string[] = [];
  for (const rawLine of contents.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const match = /^([A-Za-z0-9_-]+)\s*:/u.exec(line);
    if (match) names.push(match[1]);
  }
  return names;
}

/**
 * Outcome of asking the supervisor. `refused` is the only one that means the
 * socket is dead: a timeout on a loaded machine, or a missing binary, says
 * nothing about whether the supervisor is alive, and reporting either as a
 * leak would put a healthy env at the top of the fleet panel under "N leaking".
 */
type OvermindOutcome =
  | { kind: "ok"; stdout: string }
  | { kind: "refused" }
  | { kind: "indeterminate" };

function runOvermindStatus(socketPath: string): Promise<OvermindOutcome> {
  return new Promise((resolve) => {
    const binary = commandPath("overmind");
    if (!binary) {
      resolve({ kind: "indeterminate" });
      return;
    }
    execFile(
      binary,
      ["status", "--socket", socketPath],
      { timeout: OVERMIND_TIMEOUT_MS, killSignal: "SIGKILL", encoding: "utf8" },
      (error, stdout) => {
        if (!error) {
          resolve({ kind: "ok", stdout: stdout ?? "" });
          return;
        }
        // The timeout path kills the child, so node reports `killed`/`signal`
        // rather than an exit code. Spawn failures (ENOENT, EACCES) carry a
        // string code. Neither is evidence about the socket.
        const failure = error as { killed?: boolean; signal?: unknown; code?: unknown };
        if (failure.killed || failure.signal || typeof failure.code === "string") {
          resolve({ kind: "indeterminate" });
          return;
        }
        resolve({ kind: "refused" });
      },
    );
  });
}

/**
 * Ask the supervisor named by `.env.preview`.
 *
 * A socket file whose daemon is gone reports `stale`. That is both "no
 * supervisor" for status purposes and a leak worth showing — the ledger cannot
 * see it, and it is free to detect here.
 */
export async function probeSupervisor(values: Map<string, string>): Promise<SupervisorProbe> {
  const socketPath = values.get("OVERMIND_SOCKET")?.trim();
  if (!socketPath || !isAbsolute(socketPath)) {
    return { stale: false, statuses: new Map(), reachable: false };
  }
  try {
    const info = await stat(socketPath);
    if (!info.isSocket())
      return { stale: false, socketPath, statuses: new Map(), reachable: false };
  } catch {
    // No socket file at all: the stack was never started, or was cleaned up.
    return { stale: false, socketPath, statuses: new Map(), reachable: false };
  }
  if (!overmindAvailable()) {
    return { stale: false, socketPath, statuses: new Map(), reachable: false };
  }

  const outcome = await runOvermindStatus(socketPath);
  if (outcome.kind === "ok") {
    return {
      stale: false,
      socketPath,
      statuses: parseOvermindStatus(outcome.stdout),
      reachable: true,
    };
  }
  // Only a refused connection proves the socket file outlived its daemon.
  return {
    stale: outcome.kind === "refused",
    socketPath,
    statuses: new Map(),
    reachable: false,
    socketPresent: true,
  };
}

/** The service names the environment expects, from its Procfile. */
export async function readProcfileNames(
  repoRoot: string,
  values: Map<string, string>,
): Promise<string[]> {
  const configured = values.get("OVERMIND_PROCFILE")?.trim();
  if (!configured) return [];
  const path = isAbsolute(configured) ? configured : join(repoRoot, configured);
  try {
    return parseProcfileNames(await readFile(path, "utf8"));
  } catch {
    return [];
  }
}

/** Is anything accepting connections on this local port? */
export function probePort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (listening: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(TCP_PROBE_TIMEOUT_MS);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/**
 * Resolve every service for one environment.
 *
 * When a supervisor answers, the Procfile is the roster: processes it lists but
 * overmind does not report were never launched. Collapsing that into `dead`
 * would render a `-l lean` stack as fully green while its whole async group is
 * absent.
 */
export async function resolvePreviewServices({
  repoRoot,
  values,
  ports,
  now,
}: {
  repoRoot: string;
  values: Map<string, string>;
  ports: Record<string, number>;
  now: () => string;
}): Promise<{
  services: PreviewService[];
  source: PreviewServiceSource;
  supervisor: SupervisorProbe;
}> {
  const checkedAt = now();
  const supervisor = await probeSupervisor(values);

  const roster = await readProcfileNames(repoRoot, values);

  if (supervisor.reachable) {
    // A process overmind reports but the Procfile does not name still counts.
    const names = roster.length > 0 ? roster : [...supervisor.statuses.keys()];
    for (const name of supervisor.statuses.keys()) {
      if (!names.includes(name)) names.push(name);
    }
    const services = names.map<PreviewService>((name) => {
      const port = ports[name];
      return {
        name,
        status: supervisor.statuses.get(name) ?? "not_started",
        port,
        url: port === undefined ? undefined : `http://localhost:${port}`,
        checkedAt,
      };
    });
    return { services, source: "supervisor", supervisor };
  }

  // The Procfile is still the roster when the supervisor is not answering: the
  // environment HAS those processes. Falling through to a bare port probe here
  // would report "0/5" for an 11-process stack and hide the portless half
  // entirely, which is the opposite of what someone opening this panel wants.
  //
  // Liveness, though, comes from TCP probes, so the source is `ports` — saying
  // `supervisor` would suppress the UI's "liveness from port probes" caveat and
  // present probe-derived state as supervisor-derived truth.
  //
  // A portless process is only `not_started` when there is no socket at all,
  // which does mean nothing was ever launched. If a socket exists but we could
  // not reach it, its state is genuinely `unknown` — the stack may well be
  // running under a supervisor we cannot talk to.
  if (roster.length > 0) {
    const portlessStatus: PreviewServiceStatus = supervisor.socketPresent
      ? "unknown"
      : "not_started";
    const services = await Promise.all(
      roster.slice(0, MAX_PORTS_PER_ENVIRONMENT).map<Promise<PreviewService>>(async (name) => {
        const port = ports[name];
        if (port === undefined) return { name, status: portlessStatus, checkedAt };
        return {
          name,
          status: (await probePort(port)) ? "running" : portlessStatus,
          port,
          url: `http://localhost:${port}`,
          checkedAt,
        };
      }),
    );
    return { services, source: "ports", supervisor };
  }

  const entries = Object.entries(ports).slice(0, MAX_PORTS_PER_ENVIRONMENT);
  if (entries.length === 0) {
    return { services: [], source: "none", supervisor };
  }
  const services = await Promise.all(
    entries.map<Promise<PreviewService>>(async ([name, port]) => ({
      name,
      status: (await probePort(port)) ? "running" : "dead",
      port,
      url: `http://localhost:${port}`,
      checkedAt,
    })),
  );
  services.sort((a, b) => a.name.localeCompare(b.name));
  return { services, source: "ports", supervisor };
}
