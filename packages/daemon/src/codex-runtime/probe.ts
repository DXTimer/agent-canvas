import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { mkdtemp, mkdir, realpath, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import type { CodexRuntimeInstallation, CodexRuntimeSource } from "@agent-canvas/shared";
import { JsonRpcStdioClient } from "../sessions/provider-runtime/codex-app-server/json-rpc-stdio-client";
import { agentRuntimeEnvironment } from "../sessions/agent-runtime-environment";

export const runFile = promisify(execFile);
export async function sha256File(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
export function openCodexClient(executable: string, env: NodeJS.ProcessEnv, cwd?: string) {
  const child = spawn(executable, ["app-server"], {
    env,
    cwd,
    stdio: "pipe",
  }) as ChildProcessWithoutNullStreams;
  const client = new JsonRpcStdioClient({
    stdin: child.stdin,
    stdout: child.stdout,
    onExit: (cb) => child.once("exit", cb),
  });
  child.on("error", (error) => client.dispose(error));
  // Drain without retaining credentials, native errors or prompts.
  child.stderr.resume();
  client.onServerRequest((_method, id) =>
    client.respondError(id, { code: -32601, message: "No interactive requests in runtime setup." }),
  );
  const close = () => {
    client.dispose();
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
    timer.unref();
    child.once("exit", () => clearTimeout(timer));
  };
  return { child, client, close };
}
export async function initializeCodex(client: JsonRpcStdioClient, signal?: AbortSignal) {
  const result = await client.request(
    "initialize",
    {
      clientInfo: { name: "agent_canvas", title: "Agent Canvas", version: "1" },
      capabilities: { experimentalApi: true },
    },
    { timeoutMs: 8000, signal },
  );
  client.notify("initialized");
  return result;
}

const probeCache = new Map<string, { stamp: string; value: CodexRuntimeInstallation }>();
const executableAliases = new Map<string, string>();
/** Official npm launchers delegate to a native binary; fingerprint that binary. */
export async function resolveCodexExecutable(
  path: string,
  platform = process.platform,
  arch = process.arch,
) {
  const executable = await realpath(path);
  if (/(?:^|\/)mise\/shims\/codex$/.test(path)) {
    try {
      const resolved = (
        await runFile(executable, ["which", "codex"], { timeout: 3000, maxBuffer: 16384 })
      ).stdout.trim();
      if (resolved.startsWith("/") && resolved !== path)
        return resolveCodexExecutable(resolved, platform, arch);
    } catch {
      /* An unresolved shim remains an unavailable candidate. */
    }
  }
  if (
    basename(executable) !== "codex.js" ||
    basename(dirname(executable)) !== "bin" ||
    !["darwin", "linux"].includes(platform) ||
    !["arm64", "x64"].includes(arch)
  )
    return executable;
  const root = join(dirname(executable), "..");
  try {
    const metadata = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    if (metadata.name !== "@openai/codex") return executable;
    const target = `${arch === "arm64" ? "aarch64" : "x86_64"}-${platform === "darwin" ? "apple-darwin" : "unknown-linux-musl"}`;
    let vendor = join(root, "vendor");
    try {
      vendor = join(
        dirname(
          createRequire(executable).resolve(
            `@openai/codex-${platform === "darwin" ? "darwin" : "linux"}-${arch}/package.json`,
          ),
        ),
        "vendor",
      );
    } catch {
      /* Older npm releases keep their native artifacts inside the main package. */
    }
    for (const relative of ["bin/codex", "codex/codex"]) {
      const native = await realpath(join(vendor, target, relative)).catch(() => undefined);
      if (native) {
        executableAliases.set(executable, native);
        executableAliases.set(path, native);
        return native;
      }
    }
  } catch {
    /* Unrecognized wrappers keep their original executable and bounded probe. */
  }
  return executable;
}
export function currentCodexIdentity(executable: string) {
  try {
    executable = executableAliases.get(executable) ?? executable;
    const info = statSync(executable);
    const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
    return [...probeCache.values()].find(
      (entry) =>
        entry.value.executable === executable && entry.stamp === stamp && entry.value.usable,
    )?.value;
  } catch {
    return undefined;
  }
}
export async function probeCodex(
  path: string,
  source: CodexRuntimeSource,
  installationKey?: string,
): Promise<CodexRuntimeInstallation> {
  const executable = await resolveCodexExecutable(path);
  const info = await stat(executable);
  const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
  const key = `${source}:${installationKey ?? executable}`;
  const previous = probeCache.get(key);
  if (previous?.stamp === stamp && previous.value.usable && !executable.endsWith(".js"))
    return previous.value;
  const fingerprint = await sha256File(executable);
  const id = createHash("sha256").update(key).digest("hex").slice(0, 24);
  const value: CodexRuntimeInstallation = {
    id,
    source,
    executable,
    fingerprint,
    generation: `${id}:${fingerprint}`,
    version: "unknown",
    usable: false,
  };
  const temporary = await mkdtemp(join(tmpdir(), "canvas-codex-probe-"));
  try {
    const version = await runFile(executable, ["--version"], { timeout: 8000, maxBuffer: 16384 });
    const match = version.stdout.trim().match(/^codex(?:-cli)?\s+(\d+\.\d+\.\d+(?:-[\w.-]+)?)/);
    if (!match) throw new Error("Could not identify the Codex runtime version.");
    value.version = match[1]!;
    value.generation = `${id}:${value.version}:${fingerprint}`;
    const home = join(temporary, "codex");
    await mkdir(home);
    const env: NodeJS.ProcessEnv = {
      ...agentRuntimeEnvironment(),
      HOME: temporary,
      CODEX_HOME: home,
      CODEX_SQLITE_HOME: home,
    };
    for (const name of ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "ACCESS_TOKEN"])
      delete env[name];
    const rpc = openCodexClient(executable, env, temporary);
    try {
      await initializeCodex(rpc.client);
    } finally {
      rpc.close();
    }
    value.usable = true;
  } catch {
    value.problem = "This installation could not complete the Codex compatibility check.";
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  probeCache.set(key, { stamp, value });
  return value;
}

export function compareCodexVersions(a: string, b: string): number {
  if (!/^\d+\.\d+\.\d+/.test(a) || !/^\d+\.\d+\.\d+/.test(b))
    return a === b ? 0 : a === "unknown" ? -1 : 1;
  const [ac, ap] = a.split("-"),
    [bc, bp] = b.split("-");
  const av = ac!.split(".").map(Number),
    bv = bc!.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (av[i] !== bv[i]) return av[i]! - bv[i]!;
  if (!ap && bp) return 1;
  if (ap && !bp) return -1;
  return (ap ?? "").localeCompare(bp ?? "", undefined, { numeric: true });
}
