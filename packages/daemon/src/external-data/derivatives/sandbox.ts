import { constants, existsSync } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join, resolve } from "node:path";
import { runBoundedProcess, type BoundedProcessResult } from "./runner";
import { DerivativeQuarantineError } from "./types";

export type SandboxedProcessRequest = {
  executable: string;
  allowedExecutables?: string[];
  args: string[];
  inputRoots: string[];
  outputDirectory: string;
  env?: Record<string, string>;
  timeoutMs: number;
  maximumLogBytes: number;
  signal?: AbortSignal;
  verifiedExecutableIdentities?: ReadonlyMap<string, VerifiedExecutableIdentity>;
};

export type VerifiedExecutableIdentity = {
  canonicalPath: string;
  device: number;
  inode: number;
  sizeBytes: number;
  modifiedAtMs: number;
};

export function processorSandboxAvailability():
  | { available: true; backend: "macos-sandbox-exec" | "linux-bubblewrap" }
  | { available: false; reason: string } {
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    return { available: true, backend: "macos-sandbox-exec" };
  }
  if (process.platform === "linux") {
    const bubblewrap = bubblewrapPath();
    if (bubblewrap) return { available: true, backend: "linux-bubblewrap" };
  }
  return {
    available: false,
    reason: "No supported packaged processor sandbox is installed.",
  };
}

export async function runSandboxedProcess(
  request: SandboxedProcessRequest,
): Promise<BoundedProcessResult> {
  const availability = processorSandboxAvailability();
  if (!availability.available) {
    throw new DerivativeQuarantineError("sandbox_unavailable", availability.reason);
  }
  const executable = await realpath(request.executable);
  const requestedAllowedExecutables = request.allowedExecutables ?? [];
  const allowedExecutables = await Promise.all(
    requestedAllowedExecutables.map((candidate) => realpath(candidate)),
  );
  const outputDirectory = await realpath(request.outputDirectory);
  const inputRoots = await Promise.all(request.inputRoots.map((root) => realpath(root)));
  if (availability.backend === "macos-sandbox-exec") {
    const macosRoots = await macosToolRoots([executable, ...allowedExecutables]);
    const profile = macosProfile({
      executable,
      allowedExecutables,
      inputRoots,
      outputDirectory,
      readOnlyRoots: macosRoots.readOnly,
    });
    await revalidateExecutableIdentities(
      [request.executable, ...requestedAllowedExecutables],
      [executable, ...allowedExecutables],
      request.verifiedExecutableIdentities,
    );
    return runBoundedProcess({
      executable: "/usr/bin/sandbox-exec",
      args: ["-p", profile, "--", executable, ...request.args],
      cwd: outputDirectory,
      env: sandboxEnvironment(request.env, outputDirectory),
      timeoutMs: request.timeoutMs,
      maximumLogBytes: request.maximumLogBytes,
      signal: request.signal,
    });
  }
  const bubblewrap = bubblewrapPath();
  if (!bubblewrap) {
    throw new DerivativeQuarantineError(
      "sandbox_unavailable",
      "The bubblewrap processor sandbox disappeared before launch.",
    );
  }
  const systemRoots = ["/usr", "/bin", "/lib", "/lib64"]
    .filter(existsSync)
    .flatMap((path) => ["--ro-bind", path, path]);
  const executableRoot = dirname(executable);
  const executableBinding = ["/usr", "/bin", "/lib", "/lib64"].some(
    (path) => executable === path || executable.startsWith(`${path}/`),
  )
    ? []
    : ["--ro-bind", executableRoot, executableRoot];
  const inputBindings = inputRoots.flatMap((path) => ["--ro-bind", path, path]);
  await revalidateExecutableIdentities(
    [request.executable, ...requestedAllowedExecutables],
    [executable, ...allowedExecutables],
    request.verifiedExecutableIdentities,
  );
  return runBoundedProcess({
    executable: bubblewrap,
    args: [
      "--die-with-parent",
      "--new-session",
      "--unshare-net",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      ...systemRoots,
      ...executableBinding,
      ...inputBindings,
      "--bind",
      outputDirectory,
      outputDirectory,
      "--chdir",
      outputDirectory,
      "--",
      executable,
      ...request.args,
    ],
    cwd: outputDirectory,
    env: sandboxEnvironment(request.env, outputDirectory),
    timeoutMs: request.timeoutMs,
    maximumLogBytes: request.maximumLogBytes,
    signal: request.signal,
  });
}

async function revalidateExecutableIdentities(
  requestedPaths: string[],
  canonicalPaths: string[],
  identities: ReadonlyMap<string, VerifiedExecutableIdentity> | undefined,
) {
  if (!identities) return;
  for (const [index, requestedPath] of requestedPaths.entries()) {
    const expected = identities.get(requestedPath);
    if (!expected || expected.canonicalPath !== canonicalPaths[index]) {
      throw new DerivativeQuarantineError(
        "tool_identity_changed",
        "A deployment-managed derivative executable changed before launch.",
      );
    }
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(expected.canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      const metadata = await handle.stat();
      if (
        !metadata.isFile() ||
        metadata.dev !== expected.device ||
        metadata.ino !== expected.inode ||
        metadata.size !== expected.sizeBytes ||
        metadata.mtimeMs !== expected.modifiedAtMs
      ) {
        throw new DerivativeQuarantineError(
          "tool_identity_changed",
          "A deployment-managed derivative executable changed before launch.",
        );
      }
    } catch (error) {
      if (error instanceof DerivativeQuarantineError) throw error;
      throw new DerivativeQuarantineError(
        "tool_identity_changed",
        "A deployment-managed derivative executable changed before launch.",
      );
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
}

export function macosProfile({
  executable,
  allowedExecutables,
  inputRoots,
  outputDirectory,
  readOnlyRoots,
}: {
  executable: string;
  allowedExecutables: string[];
  inputRoots: string[];
  outputDirectory: string;
  readOnlyRoots: string[];
}) {
  const inputRules = inputRoots.map((path) => `(subpath "${profileString(path)}")`).join(" ");
  const executableRules = [executable, ...allowedExecutables]
    .map((path) => `(literal "${profileString(path)}")`)
    .join(" ");
  const dependencyRules = readOnlyRoots
    .map((path) => `(subpath "${profileString(path)}")`)
    .join(" ");
  return `
    (version 1)
    (deny default)
    (allow process-exec ${executableRules})
    (allow file-map-executable
      ${executableRules}
      ${dependencyRules})
    (allow process-fork)
    (allow signal (target self))
    (allow sysctl-read)
    (allow mach-lookup
      (global-name "com.apple.FontObjectsServer")
      (global-name "com.apple.fonts")
      (global-name "com.apple.fonts.user")
      (global-name "com.apple.system.logger")
      (global-name "com.apple.system.opendirectoryd.libinfo"))
    (allow file-read-metadata)
    (allow file-read*
      (literal "/")
      ${executableRules}
      (subpath "/System")
      (subpath "/usr")
      (subpath "/Library/Apple/System")
      (subpath "/private/var/db")
      (subpath "/dev")
      (subpath "${profileString(outputDirectory)}")
      ${dependencyRules}
      ${inputRules})
    (allow file-write* (subpath "${profileString(outputDirectory)}"))
    (deny network*)
  `;
}

const execFileAsync = promisify(execFile);
const MAXIMUM_MACOS_DEPENDENCIES = 256;

/**
 * Derive the narrow, read-only dynamic-library closure for a deployment-owned
 * macOS tool. We deliberately do not grant `/opt/homebrew` (or another
 * package-manager root) wholesale: only package roots discovered from Mach-O
 * load commands and the configured executable's own package are admitted.
 */
async function macosToolRoots(executables: string[]) {
  const readOnly = new Set<string>();
  const packageRoots = new Set(executables.map(macosPackageRoot));
  const inspected = new Set<string>();
  const pending = [
    ...executables,
    ...(await Promise.all([...packageRoots].map(macosPackageModules))).flat(),
  ];
  while (pending.length && inspected.size < MAXIMUM_MACOS_DEPENDENCIES) {
    const candidate = pending.pop()!;
    if (inspected.has(candidate)) continue;
    inspected.add(candidate);
    const root = macosPackageRoot(candidate);
    readOnly.add(root);
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync("/usr/bin/otool", ["-L", candidate], {
        maxBuffer: 512 * 1024,
      }));
    } catch {
      // Scripts and non-Mach-O tools still retain their literal executable
      // permission; no uninspected dependency directory is granted.
      continue;
    }
    const rpaths = await macosRpaths(candidate);
    for (const dependency of macosDependencies(stdout)) {
      for (const path of macosDependencyPaths(dependency, candidate, rpaths)) {
        try {
          const resolved = await realpath(path);
          if (!inspected.has(resolved)) pending.push(resolved);
        } catch {
          // A missing optional dylib must not widen the sandbox. The executable
          // itself reports the failure through the bounded process result.
        }
      }
    }
  }
  return {
    readOnly: [...readOnly].sort(),
  };
}

function macosDependencies(otoolOutput: string) {
  return otoolOutput
    .split("\n")
    .slice(1)
    .map((line) => line.trim().match(/^(\S+) \(/)?.[1])
    .filter((path): path is string => Boolean(path));
}

async function macosRpaths(path: string) {
  try {
    const { stdout } = await execFileAsync("/usr/bin/otool", ["-l", path], {
      maxBuffer: 512 * 1024,
    });
    const lines = stdout.split("\n");
    const rpaths: string[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      if (!lines[index]!.includes("LC_RPATH")) continue;
      const line = lines.slice(index + 1, index + 5).find((value) => value.includes("path "));
      const value = line?.match(/\bpath\s+(\S+)\s+\(offset/)?.[1];
      if (value) rpaths.push(value);
    }
    return rpaths;
  } catch {
    return [];
  }
}

function macosDependencyPaths(dependency: string, loader: string, rpaths: string[]) {
  const expand = (value: string) =>
    resolve(
      value.replace("@loader_path", dirname(loader)).replace("@executable_path", dirname(loader)),
    );
  if (dependency.startsWith("/")) return [dependency];
  if (dependency.startsWith("@loader_path") || dependency.startsWith("@executable_path")) {
    return [expand(dependency)];
  }
  if (dependency.startsWith("@rpath/")) {
    return rpaths.map((rpath) => resolve(expand(rpath), dependency.slice("@rpath/".length)));
  }
  return [];
}

function macosPackageRoot(path: string) {
  const cellar = path.match(/^(\/opt\/homebrew\/Cellar\/[^/]+\/[^/]+)(?:\/|$)/);
  if (cellar) return cellar[1]!;
  const application = path.match(/^(.*\.app)(?:\/|$)/);
  if (application) return application[1]!;
  return dirname(path);
}

async function macosPackageModules(root: string): Promise<string[]> {
  const libRoot = join(root, "lib");
  const pending: Array<{ path: string; depth: number }> = [{ path: libRoot, depth: 0 }];
  const modules: string[] = [];
  while (pending.length && modules.length < MAXIMUM_MACOS_DEPENDENCIES) {
    const current = pending.pop()!;
    try {
      const entries = await readdir(current.path, { withFileTypes: true, encoding: "utf8" });
      for (const entry of entries) {
        const path = join(current.path, entry.name);
        if (entry.isFile() && (entry.name.endsWith(".so") || entry.name.endsWith(".dylib"))) {
          modules.push(path);
        } else if (entry.isDirectory() && current.depth < 4) {
          pending.push({ path, depth: current.depth + 1 });
        }
      }
    } catch {
      continue;
    }
  }
  return modules;
}

function sandboxEnvironment(env: Record<string, string> | undefined, outputDirectory: string) {
  // Keep runtime state, caches, and temporary files inside the only writable
  // directory. Request-provided values must not redirect a tool to a host path.
  return {
    ...env,
    HOME: outputDirectory,
    TMPDIR: outputDirectory,
    XDG_CACHE_HOME: outputDirectory,
  };
}

function profileString(value: string) {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function bubblewrapPath() {
  for (const path of ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"]) {
    if (existsSync(path)) return path;
  }
  return undefined;
}
