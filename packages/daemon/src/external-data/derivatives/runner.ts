import { spawn } from "node:child_process";

export type BoundedProcessRequest = {
  executable: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  input?: Uint8Array;
  timeoutMs: number;
  maximumLogBytes: number;
  signal?: AbortSignal;
};

export type BoundedProcessResult = {
  stdout: Uint8Array;
  stderr: Uint8Array;
};

/**
 * Launches a processor without a shell, inherited credentials, or inherited
 * standard handles and bounds wall time plus captured output. This is a
 * process-isolation primitive, not a claim of kernel sandboxing; callers that
 * parse active/complex formats must additionally select a packaged OS sandbox.
 */
export async function runBoundedProcess(
  request: BoundedProcessRequest,
): Promise<BoundedProcessResult> {
  if (!request.executable || request.executable.includes("\0")) {
    throw new Error("Invalid processor executable.");
  }
  if (
    !Number.isSafeInteger(request.timeoutMs) ||
    request.timeoutMs < 1 ||
    !Number.isSafeInteger(request.maximumLogBytes) ||
    request.maximumLogBytes < 0
  ) {
    throw new Error("Invalid bounded processor limits.");
  }
  if (request.signal?.aborted) throw abortError();

  const child = spawn(request.executable, request.args, {
    cwd: request.cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      ...request.env,
    },
    shell: false,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let capturedBytes = 0;
  let settled = false;
  let rejectExecution: (error: Error) => void = () => {};

  const terminateProcessGroup = () => {
    if (process.platform !== "win32" && child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // The process group may already be gone. Do not fall back to signaling
        // a possibly reused positive PID after the group leader has exited.
      }
    }
  };

  const terminate = () => {
    terminateProcessGroup();
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGKILL");
  };

  const collect = (target: Buffer[], chunk: Buffer) => {
    capturedBytes += chunk.byteLength;
    if (capturedBytes > request.maximumLogBytes) {
      fail(new Error("Processor log output exceeded its configured limit."));
      return;
    }
    target.push(Buffer.from(chunk));
  };
  const fail = (error: Error) => {
    if (settled) return;
    settled = true;
    terminate();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    rejectExecution(error);
  };
  child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
  child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
  const onAbort = () => fail(abortError());
  request.signal?.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(
    () => fail(new Error("Processor exited unsuccessfully (execution timed out).")),
    request.timeoutMs,
  );

  try {
    if (request.input) child.stdin.end(request.input);
    else child.stdin.end();
    const result = await new Promise<BoundedProcessResult>((resolve, reject) => {
      rejectExecution = reject;
      child.once("error", reject);
      // Stop descendants when the leader exits, then wait for buffered output
      // to drain before checking limits or returning captured bytes.
      child.once("exit", terminateProcessGroup);
      child.once("close", (code, signal) => {
        if (settled) return;
        settled = true;
        if (request.signal?.aborted) {
          reject(abortError());
          return;
        }
        if (capturedBytes > request.maximumLogBytes) {
          reject(new Error("Processor log output exceeded its configured limit."));
          return;
        }
        if (code !== 0) {
          const error = new Error(
            `Processor exited unsuccessfully (${code === null ? String(signal) : String(code)}).`,
          );
          // Keep a bounded diagnostic available to trusted orchestration and
          // host-acceptance callers without incorporating parser-controlled
          // stderr into the public error message.
          Object.defineProperty(error, "stderr", {
            value: Buffer.concat(stderr).toString("utf8").slice(0, request.maximumLogBytes),
            enumerable: false,
          });
          reject(error);
          return;
        }
        resolve({
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
        });
      });
    });
    return result;
  } finally {
    clearTimeout(timeout);
    request.signal?.removeEventListener("abort", onAbort);
    // A successful group leader can exit after spawning a descendant that
    // keeps running. Always terminate the detached group before returning,
    // even when the leader itself reported success.
    terminateProcessGroup();
    if (!settled) child.kill("SIGKILL");
  }
}

function abortError() {
  const error = new Error("Processor execution was aborted.");
  error.name = "AbortError";
  return error;
}
