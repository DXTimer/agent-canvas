import { execFile, execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { join } from "node:path";

const commandFallbacks: Record<string, string[]> = {
  bun: [join(homedir(), ".bun/bin/bun"), "/opt/homebrew/bin/bun", "/usr/local/bin/bun"],
  mise: [join(homedir(), ".local/bin/mise"), "/opt/homebrew/bin/mise", "/usr/local/bin/mise"],
  codex: [
    "/Applications/Codex.app/Contents/Resources/codex",
    join(homedir(), ".local/bin/codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
  ],
  claude: [
    join(homedir(), ".local/bin/claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ],
  rtk: [
    join(homedir(), ".local/bin/rtk"),
    join(homedir(), ".cargo/bin/rtk"),
    "/opt/homebrew/bin/rtk",
    "/usr/local/bin/rtk",
  ],
  rmux: [join(homedir(), ".local/bin/rmux"), "/opt/homebrew/bin/rmux", "/usr/local/bin/rmux"],
  wt: [join(homedir(), ".local/bin/wt"), "/opt/homebrew/bin/wt", "/usr/local/bin/wt"],
  penv: [join(homedir(), ".local/bin/penv"), "/opt/homebrew/bin/penv", "/usr/local/bin/penv"],
  overmind: ["/opt/homebrew/bin/overmind", "/usr/local/bin/overmind"],
};

type MiseShimResolverDeps = {
  realpath(path: string): string;
  resolve(misePath: string, command: string): string;
  exists(path: string): boolean;
};

/**
 * Resolve a mise shim while the daemon still owns its normal startup HOME.
 * Session Library isolation replaces HOME before provider spawn; executing the
 * shim there can make mise reject an otherwise trusted host config before the
 * real provider binary starts.
 */
export function resolveMiseShimPath(
  command: string,
  discoveredPath: string,
  dependencies: Partial<MiseShimResolverDeps> = {},
) {
  if (!/(?:^|[\\/])mise[\\/]shims[\\/]/u.test(discoveredPath)) return discoveredPath;
  const realpath = dependencies.realpath ?? realpathSync;
  const exists = dependencies.exists ?? existsSync;
  const resolve =
    dependencies.resolve ??
    ((misePath: string, managedCommand: string) =>
      execFileSync(misePath, ["which", managedCommand], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim());
  try {
    const candidate = resolve(realpath(discoveredPath), command).split("\n")[0]?.trim() ?? "";
    if (candidate.startsWith("/") && candidate !== discoveredPath && exists(candidate)) {
      return candidate;
    }
  } catch {
    // Preserve the discovered shim when mise cannot resolve its managed tool.
  }
  return discoveredPath;
}

const commandResolvers = new Map<string, () => string>();
export function registerCommandResolver(command: string, resolver: () => string) {
  commandResolvers.set(command, resolver);
}
export function commandPath(command: string) {
  const resolver = commandResolvers.get(command);
  return resolver ? resolver() : discoverCommandPath(command);
}
/** Discovery bypasses selected runtimes; never recursively consult the registry. */
export function discoverCommandPath(command: string) {
  if (!/^[a-zA-Z0-9._-]+$/.test(command)) return "";
  try {
    const path = execFileSync("/usr/bin/env", ["sh", "-lc", `command -v ${command}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (path) return resolveMiseShimPath(command, path);
  } catch {
    // Fall through to well-known app and package-manager locations.
  }
  return (commandFallbacks[command] ?? []).find((path) => existsSync(path)) ?? "";
}

export function commandExists(command: string) {
  return Boolean(commandPath(command));
}

export function commandVersion(command: string, args = ["--version"]) {
  const path = commandPath(command);
  if (!path) return undefined;
  try {
    return execFileSync(path, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .trim()
      .split("\n")[0];
  } catch {
    return undefined;
  }
}

const execFileAsync = promisify(execFile);
const COMMAND_TIMEOUT_MS = 5000;
async function existsAsync(path: string) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Background discovery uses bounded asynchronous processes and never blocks live requests. */
export async function commandPathAsync(command: string): Promise<string> {
  const resolver = commandResolvers.get(command);
  if (resolver) return resolver();
  return discoverCommandPathAsync(command);
}

export async function discoverCommandPathAsync(command: string): Promise<string> {
  if (!/^[a-zA-Z0-9._-]+$/.test(command)) return "";
  let discovered = "";
  try {
    discovered =
      (
        await execFileAsync("/usr/bin/env", ["sh", "-lc", `command -v ${command}`], {
          encoding: "utf8",
          timeout: COMMAND_TIMEOUT_MS,
          killSignal: "SIGKILL",
          maxBuffer: 256 * 1024,
        })
      ).stdout
        .trim()
        .split("\n")[0] ?? "";
  } catch {
    /* Continue with the same application and package-manager fallbacks. */
  }
  if (discovered) {
    if (/(?:^|[\\/])mise[\\/]shims[\\/]/u.test(discovered)) {
      try {
        const candidate =
          (
            await execFileAsync(await realpath(discovered), ["which", command], {
              encoding: "utf8",
              timeout: COMMAND_TIMEOUT_MS,
              killSignal: "SIGKILL",
              maxBuffer: 256 * 1024,
            })
          ).stdout
            .trim()
            .split("\n")[0] ?? "";
        if (candidate.startsWith("/") && candidate !== discovered && (await existsAsync(candidate)))
          return candidate;
      } catch {
        /* Preserve an unresolved shim, matching synchronous startup discovery. */
      }
    }
    return discovered;
  }
  for (const path of commandFallbacks[command] ?? []) if (await existsAsync(path)) return path;
  return "";
}

export async function commandVersionAsync(
  command: string,
  args = ["--version"],
  options: { path?: string; timeoutMs?: number } = {},
): Promise<string | undefined> {
  const path = options.path ?? (await commandPathAsync(command));
  if (!path) return undefined;
  try {
    return (
      await execFileAsync(path, args, {
        encoding: "utf8",
        timeout: options.timeoutMs ?? COMMAND_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: 256 * 1024,
      })
    ).stdout
      .trim()
      .split("\n")[0];
  } catch {
    return undefined;
  }
}
