import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, resolve } from "node:path";
import type {
  DataConnectionRecord,
  IntegrationInstanceRecord,
  IntegrationRouteInventory,
} from "@agent-canvas/shared";
import { assertReadOnlyQuery } from "../external-data/postgresql-query-policy";

export type ManagedPsqlResult = {
  executable: string;
  version: string;
};

export class ManagedCliInventoryDriftError extends Error {
  constructor() {
    super("Managed CLI executable changed after setup authorization.");
    this.name = "ManagedCliInventoryDriftError";
  }
}

export type ManagedPsqlRunner = (
  instance: IntegrationInstanceRecord,
  credential: { username: string; password: string },
  expectedInventory: IntegrationRouteInventory,
) => Promise<ManagedPsqlResult>;

export type ManagedPsqlQueryRunner = (
  connection: DataConnectionRecord,
  credential: string | undefined,
  query: string,
  options: { rowLimit: number; timeoutMs: number; signal?: AbortSignal },
  expectedInventory: IntegrationRouteInventory,
) => Promise<{ rows: Record<string, unknown>[] }>;

export function inspectManagedPsql(command = "psql"): IntegrationRouteInventory {
  if (command !== "psql") throw new Error("Unsupported managed CLI command.");
  const inventory = inspectRunnableCommand(command, ["--version"]);
  const version = inventory.version;
  assertVersion(version);
  return inventory;
}

export function inspectHomebrewInstaller(): IntegrationRouteInventory {
  const inventory = inspectRunnableCommand("brew", ["--version"]);
  assertTrustedInstaller(inventory.executablePath);
  if (!/^Homebrew [0-9]+(?:\.[0-9]+){1,2}(?:[-+\s].*)?$/m.test(inventory.version)) {
    throw new Error("Homebrew returned an unsupported version string.");
  }
  return inventory;
}

export async function runManagedPsqlHealth(
  instance: IntegrationInstanceRecord,
  credential: { username: string; password: string },
  expectedInventory: IntegrationRouteInventory,
): Promise<ManagedPsqlResult> {
  if (instance.definitionId !== "postgresql") {
    throw new Error("Managed psql only supports PostgreSQL integrations.");
  }
  const inventory = inspectManagedPsql("psql");
  assertExpectedInventory(inventory, expectedInventory);
  const executable = inventory.executablePath;
  const versionOutput = await runBounded(
    executable,
    ["--version"],
    minimalEnvironment(),
    5_000,
    16 * 1024,
  );
  const version = versionOutput.stdout.trim();
  assertVersion(version);
  const sslMode = String(instance.config.sslMode ?? "require");
  const childEnvironment = {
    ...minimalEnvironment(),
    PGPASSWORD: requiredText(credential.password, "PostgreSQL password"),
    PGSSLMODE: sslMode,
    PGCONNECT_TIMEOUT: "5",
    PGOPTIONS: "-c default_transaction_read_only=on -c statement_timeout=5000",
  };
  try {
    await runBounded(
      executable,
      [
        "--no-psqlrc",
        "--set=ON_ERROR_STOP=1",
        "--host",
        requiredText(instance.config.host, "PostgreSQL host"),
        "--port",
        String(requiredPort(instance.config.port ?? 5432)),
        "--dbname",
        requiredText(instance.config.database, "PostgreSQL database"),
        "--username",
        requiredText(credential.username, "PostgreSQL username"),
        "--tuples-only",
        "--no-align",
        "--command",
        "SELECT 1 AS agent_canvas_health",
      ],
      childEnvironment,
      10_000,
      64 * 1024,
    );
  } finally {
    childEnvironment.PGPASSWORD = "";
    credential.password = "";
  }
  assertExpectedInventory(inspectManagedPsql("psql"), expectedInventory);
  return { executable, version };
}

export async function runManagedPsqlQuery(
  connection: DataConnectionRecord,
  credential: string | undefined,
  query: string,
  options: { rowLimit: number; timeoutMs: number; signal?: AbortSignal },
  expectedInventory: IntegrationRouteInventory,
): Promise<{ rows: Record<string, unknown>[] }> {
  if (connection.kind !== "postgresql") {
    throw new Error("Managed psql only supports PostgreSQL connections.");
  }
  const inventory = inspectManagedPsql("psql");
  assertExpectedInventory(inventory, expectedInventory);
  const username = requiredText(
    connection.config.username ?? connection.config.user,
    "PostgreSQL username",
  );
  const password = requiredText(credential, "PostgreSQL password");
  const rowLimit = requiredBoundedInteger(options.rowLimit, 1, 10_001, "row limit");
  const timeoutMs = requiredBoundedInteger(options.timeoutMs, 100, 120_000, "timeout");
  const readOnlyQuery = assertReadOnlyQuery(query);
  const wrapped =
    `SELECT row_to_json(agent_canvas_capture) FROM (${readOnlyQuery}) ` +
    `AS agent_canvas_capture LIMIT ${rowLimit}`;
  const childEnvironment = {
    ...minimalEnvironment(),
    PGPASSWORD: password,
    PGSSLMODE: String(
      connection.config.sslMode ?? (connection.config.tls === false ? "disable" : "require"),
    ),
    PGCONNECT_TIMEOUT: "5",
    PGOPTIONS: `-c default_transaction_read_only=on -c statement_timeout=${timeoutMs}`,
  };
  try {
    const result = await runBounded(
      inventory.executablePath,
      [
        "--no-psqlrc",
        "--quiet",
        "--set=ON_ERROR_STOP=1",
        "--host",
        requiredText(connection.config.hostname ?? connection.config.host, "PostgreSQL host"),
        "--port",
        String(requiredPort(connection.config.port ?? 5432)),
        "--dbname",
        requiredText(connection.config.database, "PostgreSQL database"),
        "--username",
        username,
        "--tuples-only",
        "--no-align",
        "--command",
        wrapped,
      ],
      childEnvironment,
      timeoutMs + 5_000,
      64 * 1024 * 1024,
      options.signal,
    );
    const rows = result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const row = JSON.parse(line) as unknown;
        if (!row || typeof row !== "object" || Array.isArray(row)) {
          throw new Error("Managed psql returned an invalid JSON row.");
        }
        return row as Record<string, unknown>;
      });
    assertExpectedInventory(inspectManagedPsql("psql"), expectedInventory);
    return { rows };
  } finally {
    childEnvironment.PGPASSWORD = "";
  }
}

function assertExpectedInventory(
  actual: IntegrationRouteInventory,
  expected: IntegrationRouteInventory,
) {
  if (
    actual.command !== expected.command ||
    actual.executablePath !== expected.executablePath ||
    actual.sha256 !== expected.sha256 ||
    actual.version !== expected.version
  ) {
    throw new ManagedCliInventoryDriftError();
  }
}

function assertVersion(version: string) {
  if (!/^psql \(PostgreSQL\) [0-9]+(?:\.[0-9]+){0,2}(?:\s.*)?$/.test(version)) {
    throw new Error("Installed psql returned an unsupported version string.");
  }
}

function inspectRunnableCommand(command: string, versionArgs: string[]): IntegrationRouteInventory {
  const discovered = findExecutable(command, process.env.PATH);
  if (!discovered) throw new Error(`Managed ${command} executable is not installed.`);
  const executablePath = realpathSync(discovered);
  const bytes = readFileSync(executablePath);
  if (bytes.byteLength > 128 * 1024 * 1024) throw new Error("Managed CLI executable is too large.");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  bytes.fill(0);
  const probe = spawnSync(executablePath, versionArgs, {
    env: minimalEnvironment(),
    encoding: "utf8",
    maxBuffer: 16 * 1024,
    shell: false,
    timeout: 5_000,
  });
  const version = probe.status === 0 ? probe.stdout.trim() : "";
  if (!version || version.length > 200 || /[\r\n].*[\r\n]/.test(version)) {
    throw new Error(`Managed ${command} returned an invalid version string.`);
  }
  return { command, executablePath, sha256, version };
}

function assertTrustedInstaller(executablePath: string) {
  const currentUid = process.getuid?.();
  const file = statSync(executablePath);
  if (!file.isFile() || isMutableByDaemonUserOrOthers(file.mode, file.uid, currentUid)) {
    throw new Error("Managed CLI installer is owned or writable by the daemon user.");
  }
  let directory = dirname(executablePath);
  while (true) {
    const metadata = statSync(directory);
    if (
      isMutableByDaemonUserOrOthers(metadata.mode, metadata.uid, currentUid) &&
      (metadata.mode & 0o1000) === 0
    ) {
      throw new Error("Managed CLI installer path is mutable by the daemon user or other users.");
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
}

function isMutableByDaemonUserOrOthers(
  mode: number,
  ownerUid: number,
  currentUid: number | undefined,
) {
  if (currentUid !== undefined && ownerUid === currentUid) return true;
  if ((mode & 0o002) !== 0) return true;
  return (mode & 0o020) !== 0;
}

function minimalEnvironment() {
  return Object.fromEntries(
    ["HOME", "LANG", "LC_ALL", "PATH", "SYSTEMROOT", "TMPDIR"].flatMap((key) => {
      const value = process.env[key];
      return value === undefined ? [] : [[key, value]];
    }),
  ) as Record<string, string>;
}

function findExecutable(name: string, pathValue: string | undefined) {
  const pathCandidates = (pathValue ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((directory) => resolve(directory, name));
  const managedCandidates =
    name === "psql"
      ? [
          "/opt/homebrew/opt/postgresql@17/bin/psql",
          "/usr/local/opt/postgresql@17/bin/psql",
          "/opt/homebrew/opt/libpq/bin/psql",
          "/usr/local/opt/libpq/bin/psql",
        ]
      : name === "brew"
        ? ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]
        : [];
  for (const candidate of [...new Set([...pathCandidates, ...managedCandidates])]) {
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue to the next PATH entry.
    }
  }
  return undefined;
}

async function runBounded(
  executable: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
  outputLimit: number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const child = spawn(executable, args, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  });
  let stdout: Buffer = Buffer.alloc(0);
  let stderr: Buffer = Buffer.alloc(0);
  let exceeded = false;
  const append = (current: Buffer, chunk: Buffer) => {
    if (current.byteLength + chunk.byteLength > outputLimit) {
      exceeded = true;
      child.kill("SIGKILL");
      return current;
    }
    return Buffer.concat([current, chunk]);
  };
  child.stdout.on("data", (chunk: Buffer) => {
    stdout = append(stdout, chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = append(stderr, chunk);
  });
  let timedOut = false;
  let aborted = false;
  const abort = () => {
    aborted = true;
    child.kill("SIGKILL");
  };
  signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  }).finally(() => {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  });
  const stdoutText = stdout.toString("utf8");
  stdout.fill(0);
  stderr.fill(0);
  if (timedOut) throw new Error("Managed CLI timed out.");
  if (aborted) throw new Error("Managed CLI capture was cancelled.");
  if (exceeded) throw new Error("Managed CLI output exceeded its limit.");
  if (code !== 0) throw new Error("Managed CLI provider check failed.");
  return {
    stdout: stdoutText,
  };
}

function requiredBoundedInteger(value: unknown, minimum: number, maximum: number, label: string) {
  if (!Number.isInteger(value) || Number(value) < minimum || Number(value) > maximum) {
    throw new Error(`Managed CLI ${label} is invalid.`);
  }
  return Number(value);
}

function requiredText(value: unknown, label: string) {
  if (typeof value !== "string" || value.length === 0 || /[\0\r\n]/.test(value)) {
    throw new Error(`${label} is invalid.`);
  }
  return value;
}

function requiredPort(value: unknown) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error("PostgreSQL port is invalid.");
  }
  return value;
}
