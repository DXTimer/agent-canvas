import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { commandPath } from "../../system/commands";

const execFileAsync = promisify(execFile);
const MAX_REGISTRY_BYTES = 64 * 1024;
const MAX_ROSTER_BYTES = 2 * 1024 * 1024;
const MAX_RECORDS = 10_000;

export type ClaudeDiscoveryProfile = { configDir: string; command?: string };

export type ClaudeTelemetryRecord = {
  nativeSessionId?: string;
  backgroundId?: string;
  name?: string;
  cwd?: string;
  kind?: string;
  status?: string;
  state?: string;
  waitingFor?: string;
  pid?: number;
  startedAt?: number;
  updatedAt?: number;
  statusUpdatedAt?: number;
  version?: string;
  tmux?: string;
  processVerified: boolean;
};

export function defaultClaudeDiscoveryProfile(env: NodeJS.ProcessEnv = process.env) {
  return { configDir: resolve(env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude")) };
}

/** Setting CLAUDE_CONFIG_DIR even to ~/.claude changes Claude's global config path. */
export function claudeProfileEnvironment(
  profile: ClaudeDiscoveryProfile,
  ambient: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = { ...ambient };
  if (
    !ambient.CLAUDE_CONFIG_DIR?.trim() &&
    resolve(profile.configDir) === resolve(homedir(), ".claude")
  ) {
    delete env.CLAUDE_CONFIG_DIR;
  } else {
    env.CLAUDE_CONFIG_DIR = profile.configDir;
  }
  return env;
}

function text(value: unknown, maxLength = 4096): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, maxLength) : undefined;
}

function timestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function isProcessId(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2 ** 31 - 1
  );
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeRecord(value: unknown): ClaudeTelemetryRecord | undefined {
  if (!object(value)) return undefined;
  const nativeSessionId = text(value.sessionId, 256);
  const backgroundId = text(value.id, 256);
  if (!nativeSessionId && !backgroundId) return undefined;
  const waitingFor = object(value.waitingFor)
    ? JSON.stringify(value.waitingFor).slice(0, 4096)
    : text(value.waitingFor);
  return {
    nativeSessionId,
    backgroundId,
    name: text(value.name),
    cwd: text(value.cwd),
    kind: text(value.kind, 256),
    status: text(value.status, 256),
    state: text(value.state, 256),
    waitingFor,
    pid: isProcessId(value.pid) ? value.pid : undefined,
    startedAt: timestamp(value.startedAt),
    updatedAt: timestamp(value.updatedAt),
    statusUpdatedAt: timestamp(value.statusUpdatedAt),
    version: text(value.version, 256),
    tmux: text(value.tmux),
    processVerified: false,
  };
}

function normalizeProcessStart(value: string) {
  return value.trim().replace(/\s+/g, " ");
}

/** One bounded process-table read per poll, rather than one subprocess per session. */
export async function readProcessStarts(): Promise<Map<number, string>> {
  const { stdout } = await execFileAsync("/bin/ps", ["-axo", "pid=,lstart="], {
    encoding: "utf8",
    timeout: 3_000,
    maxBuffer: MAX_ROSTER_BYTES,
    // Claude persists procStart in UTC. Without an explicit TZ a daemon in a
    // different local timezone rejects every live PID despite an exact start match.
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  });
  const starts = new Map<number, string>();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (match && isProcessId(Number(match[1]))) {
      starts.set(Number(match[1]), normalizeProcessStart(match[2]!));
    }
  }
  return starts;
}

/** Reads only numeric .json regular files. Socket authentication .key files are never opened. */
export async function readClaudeRegistry(
  profile: ClaudeDiscoveryProfile,
  processStarts?: ReadonlyMap<number, string>,
): Promise<ClaudeTelemetryRecord[]> {
  const directory = join(profile.configDir, "sessions");
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const files = entries.filter((entry) => entry.isFile() && /^[1-9]\d*\.json$/.test(entry.name));
  if (files.length > MAX_RECORDS) throw new Error("Claude registry exceeds the record limit.");
  const starts = processStarts ?? (await readProcessStarts());
  const records: ClaudeTelemetryRecord[] = [];
  // A bounded read also handles a file that changes between stat and read.
  for (const file of files) {
    let handle;
    try {
      const filenamePid = Number(file.name.slice(0, -5));
      if (!isProcessId(filenamePid)) continue;
      handle = await open(join(directory, file.name), constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_REGISTRY_BYTES) continue;
      const buffer = Buffer.alloc(MAX_REGISTRY_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_REGISTRY_BYTES) continue;
      const value: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
      if (!object(value) || value.pid !== filenamePid) continue;
      const record = normalizeRecord(value);
      if (!record?.nativeSessionId || !record.pid) continue;
      const expectedStart = text(value.procStart);
      const actualStart = starts.get(record.pid);
      // A stale registry entry must not bind to an unrelated process after PID reuse.
      if (!actualStart || !expectedStart || normalizeProcessStart(expectedStart) !== actualStart) {
        continue;
      }
      records.push({ ...record, processVerified: true });
    } catch {
      // Atomic replacements, incomplete JSON, stale and unreadable entries are retried next poll.
    } finally {
      await handle?.close();
    }
  }
  return records;
}

/**
 * Accept exactly one JSON array, including wrappers that print lines around it.
 * This is a bounded JSON decoder only: wrapper output is never interpreted as code.
 */
export function parseClaudeAgentsOutput(output: string): ClaudeTelemetryRecord[] {
  if (Buffer.byteLength(output) > MAX_ROSTER_BYTES)
    throw new Error("Claude roster output is too large.");
  const arrays: unknown[][] = [];
  let lineHasText = false;
  for (let start = 0; start < output.length; start++) {
    if (output[start] === "\n") {
      lineHasText = false;
      continue;
    }
    if (/\s/.test(output[start]!)) continue;
    const candidate = output[start] === "[" && !lineHasText;
    lineHasText = true;
    if (!candidate) continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closed = false;
    for (let end = start; end < output.length; end++) {
      const character = output[end];
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') inString = false;
      } else if (character === '"') inString = true;
      else if (character === "[") depth++;
      else if (character === "]" && --depth === 0) {
        try {
          const value: unknown = JSON.parse(output.slice(start, end + 1));
          if (Array.isArray(value)) arrays.push(value);
        } catch {
          // A wrapper log line may start with '['. It is not a roster.
        }
        start = end;
        closed = true;
        break;
      }
    }
    if (!closed) throw new Error("Claude returned an incomplete JSON roster.");
  }
  if (arrays.length !== 1) throw new Error("Claude did not return one unambiguous JSON roster.");
  const values = arrays[0]!;
  if (values.length > MAX_RECORDS) throw new Error("Claude roster exceeds the record limit.");
  const records = values.map(normalizeRecord);
  if (records.some((record) => !record))
    throw new Error("Claude returned an invalid roster record.");
  return records as ClaudeTelemetryRecord[];
}

export async function readClaudeAgents(
  profile: ClaudeDiscoveryProfile,
): Promise<ClaudeTelemetryRecord[]> {
  const command = profile.command ?? commandPath("claude");
  if (!command) throw new Error("Claude Code executable is unavailable.");
  const { stdout } = await execFileAsync(command, ["agents", "--json", "--all"], {
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: MAX_ROSTER_BYTES,
    env: claudeProfileEnvironment(profile),
    windowsHide: true,
  });
  return parseClaudeAgentsOutput(stdout);
}
