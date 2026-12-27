import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  BootstrapHostRequest,
  TestConnectionResponse,
  UpdateHostDaemonRequest,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { commandExists } from "../system/commands";
import { normalizeDaemonAddress } from "./address";

const execFileAsync = promisify(execFile);
const uploadTimeoutMs = 10 * 60_000;

function sshHostFromAddress(address: string) {
  try {
    return new URL(normalizeDaemonAddress(address)).hostname;
  } catch {
    return address.replace(/^https?:\/\//, "").split(":")[0];
  }
}

function sshBaseArgs(request: BootstrapHostRequest | UpdateHostDaemonRequest, address: string) {
  const target = `${request.sshUser}@${sshHostFromAddress(address)}`;
  const args = [
    "-o",
    `BatchMode=${request.sshAuth.kind === "password" ? "no" : "yes"}`,
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-p",
    String(request.sshPort ?? 22),
  ];
  return { target, args };
}

export function commandFailureMessage(error: unknown) {
  if (error instanceof Error) {
    const failure = error as Error & { stderr?: Buffer | string; stdout?: Buffer | string };
    const stderr = Buffer.isBuffer(failure.stderr)
      ? failure.stderr.toString("utf8")
      : failure.stderr;
    const stdout = Buffer.isBuffer(failure.stdout)
      ? failure.stdout.toString("utf8")
      : failure.stdout;
    const detail = (stderr || stdout || error.message).trim();
    if (/operation timed out|timed out|ETIMEDOUT/i.test(detail)) {
      return "The SSH command timed out before producing output. Check the host/IP, SSH port, firewall, and whether the selected auth method can connect without an interactive prompt.";
    }
    return detail || error.message;
  }
  return String(error);
}

function prepareSshAuth(auth: BootstrapHostRequest["sshAuth"]) {
  if (auth.kind === "password") {
    if (!commandExists("sshpass")) {
      throw httpError(
        400,
        "Password SSH setup requires sshpass on the controller. Use SSH key auth or install sshpass.",
      );
    }
    return { prefix: ["sshpass", "-p", auth.value], keyArgs: [], dispose: () => {} };
  }
  const value = auth.keyPathOrValue.trim();
  if (value.includes("PRIVATE KEY")) {
    const tempDir = mkdtempSync(join(tmpdir(), "agent-canvas-ssh-key-"));
    const keyPath = join(tempDir, "id");
    try {
      writeFileSync(keyPath, value.endsWith("\n") ? value : `${value}\n`, { mode: 0o600 });
      return {
        prefix: [],
        keyArgs: ["-i", keyPath],
        dispose: () => rmSync(tempDir, { recursive: true, force: true }),
      };
    } catch (error) {
      rmSync(tempDir, { recursive: true, force: true });
      throw error;
    }
  }
  return { prefix: [], keyArgs: value ? ["-i", value] : [], dispose: () => {} };
}

function sshAuthLabel(auth: BootstrapHostRequest["sshAuth"]) {
  return auth.kind === "password" ? "password" : "SSH key";
}

export function execSsh(
  request: BootstrapHostRequest | UpdateHostDaemonRequest,
  address: string,
  command: string,
  timeoutMs = 120_000,
) {
  const { target, args } = sshBaseArgs(request, address);
  const { prefix, keyArgs, dispose } = prepareSshAuth(request.sshAuth);
  try {
    return execFileSync(
      prefix[0] ?? "ssh",
      [...prefix.slice(1), ...(prefix[0] ? ["ssh"] : []), ...args, ...keyArgs, target, command],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: timeoutMs,
      },
    );
  } finally {
    dispose();
  }
}

export function testSshConnection(
  request: BootstrapHostRequest | UpdateHostDaemonRequest,
  address: string,
): TestConnectionResponse {
  try {
    execSsh(request, address, "printf 'ssh ok'", 10_000);
    return {
      ok: true,
      detail: `SSH ${sshAuthLabel(request.sshAuth)} auth succeeded for ${request.sshUser}@${sshHostFromAddress(
        address,
      )}:${request.sshPort ?? 22}`,
    };
  } catch (error) {
    return {
      ok: false,
      detail: `SSH ${sshAuthLabel(request.sshAuth)} auth failed: ${commandFailureMessage(error)}`,
    };
  }
}

export async function scpToRemote(
  request: BootstrapHostRequest | UpdateHostDaemonRequest,
  address: string,
  localPath: string,
  remotePath: string,
  timeoutMs = uploadTimeoutMs,
) {
  const { target } = sshBaseArgs(request, address);
  const { prefix, keyArgs, dispose } = prepareSshAuth(request.sshAuth);
  try {
    await execFileAsync(
      prefix[0] ?? "scp",
      [
        ...prefix.slice(1),
        ...(prefix[0] ? ["scp"] : []),
        "-P",
        String(request.sshPort ?? 22),
        "-o",
        `BatchMode=${request.sshAuth.kind === "password" ? "no" : "yes"}`,
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        "ConnectTimeout=15",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        ...keyArgs,
        localPath,
        `${target}:${remotePath}`,
      ],
      {
        encoding: "utf8",
        timeout: timeoutMs,
      },
    );
  } catch (error) {
    if (error instanceof Error && "killed" in error && error.killed) {
      throw new Error(
        `The SSH upload exceeded its ${Math.round(timeoutMs / 60_000)}-minute transfer limit. Check the connection speed and retry the update.`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    dispose();
  }
}

export function remoteBunCompileTarget(
  request: BootstrapHostRequest | UpdateHostDaemonRequest,
  address: string,
) {
  const output = execSsh(request, address, "uname -s && uname -m", 10_000);
  const [systemRaw = "", machineRaw = ""] = output
    .trim()
    .split(/\n+/)
    .map((item) => item.trim().toLowerCase());
  const machine =
    machineRaw === "aarch64" || machineRaw === "arm64"
      ? "arm64"
      : machineRaw === "x86_64" || machineRaw === "amd64"
        ? "x64"
        : "";
  if (systemRaw === "darwin" && machine) return `bun-darwin-${machine}`;
  if (systemRaw === "linux" && machine) return `bun-linux-${machine}`;
  throw httpError(
    400,
    `Unsupported remote daemon binary target from uname: ${systemRaw || "unknown"} ${
      machineRaw || "unknown"
    }`,
  );
}
