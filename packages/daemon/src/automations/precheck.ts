import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AutomationRun } from "@agent-canvas/shared";

export async function executeAutomationPrecheck(
  command: string,
  cwd: string,
  timeoutSeconds = 30,
  signal?: AbortSignal,
): Promise<NonNullable<AutomationRun["precheck"]>> {
  signal?.throwIfAborted();
  const windows = process.platform === "win32";
  const child = spawn(
    windows ? "cmd.exe" : process.env.SHELL || "/bin/sh",
    windows ? ["/d", "/s", "/c", command] : ["-c", command],
    {
      cwd,
      env: process.env,
      detached: !windows,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "",
    stderr = "",
    captured = 0,
    timedOut = false;
  const kill = () => {
    if (!windows && child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* The process group has already exited. */
      }
    } else child.kill("SIGKILL");
  };
  const collect = (stream: "stdout" | "stderr", chunk: Buffer) => {
    const remaining = 64 * 1024 - captured;
    if (remaining <= 0) return;
    const retained = chunk.subarray(0, remaining);
    captured += retained.byteLength;
    if (stream === "stdout") stdout += retained.toString("utf8");
    else stderr += retained.toString("utf8");
  };
  child.stdout.on("data", (chunk) => collect("stdout", chunk));
  child.stderr.on("data", (chunk) => collect("stderr", chunk));
  signal?.addEventListener("abort", kill, { once: true });
  const timeout = setTimeout(() => {
    timedOut = true;
    kill();
  }, timeoutSeconds * 1000);
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", kill);
      child.once("close", resolve);
    });
    signal?.throwIfAborted();
    return { exitCode, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", kill);
    kill();
  }
}

/** A pipe watched by a small supervisor also closes on an abrupt daemon exit. */
export async function runAutomationPrecheck(
  command: string,
  cwd: string,
  timeoutSeconds = 30,
  signal?: AbortSignal,
): Promise<NonNullable<AutomationRun["precheck"]>> {
  signal?.throwIfAborted();
  const childPath = fileURLToPath(new URL("./precheck-child.ts", import.meta.url));
  const child = spawn(
    process.execPath,
    existsSync(childPath) ? ["--no-env-file", childPath] : ["__automation-precheck"],
    { stdio: ["pipe", "pipe", "pipe"], env: process.env },
  );
  let output = "";
  let errorOutput = "";
  const abort = () => child.stdin.end();
  signal?.addEventListener("abort", abort, { once: true });
  child.stdin.write(`${JSON.stringify({ command, cwd, timeoutSeconds })}\n`);
  child.stdout.on("data", (chunk) => {
    output += chunk.toString();
    if (output.length > 512_000) child.kill("SIGKILL");
  });
  child.stderr.on("data", (chunk) => {
    errorOutput = `${errorOutput}${chunk}`.slice(-4000);
  });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    signal?.throwIfAborted();
    if (code !== 0) throw new Error(errorOutput || "Precheck supervisor stopped without a result.");
    const result = JSON.parse(output) as {
      result?: NonNullable<AutomationRun["precheck"]>;
      error?: string;
    };
    if (!result.result) throw new Error(result.error ?? "Precheck returned no result.");
    return result.result;
  } finally {
    signal?.removeEventListener("abort", abort);
    child.stdin.end();
  }
}

export async function automationPrecheckChild() {
  const controller = new AbortController();
  let data = "";
  let received = false;
  process.stdin.on("end", () => {
    if (!received) process.exit(1);
    controller.abort();
  });
  const input = await new Promise<{ command: string; cwd: string; timeoutSeconds: number }>(
    (resolve, reject) => {
      process.stdin.on("data", (chunk) => {
        data += chunk.toString();
        if (data.length > 256_000) {
          reject(new Error("Precheck input exceeded its bound."));
          return;
        }
        if (!data.includes("\n")) return;
        try {
          received = true;
          resolve(JSON.parse(data.slice(0, data.indexOf("\n"))));
        } catch (error) {
          reject(error);
        }
      });
    },
  );
  try {
    const result = await executeAutomationPrecheck(
      input.command,
      input.cwd,
      input.timeoutSeconds,
      controller.signal,
    );
    process.stdout.write(JSON.stringify({ result }));
  } catch (error) {
    process.stdout.write(
      JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
    );
  }
  process.exit(0);
}
