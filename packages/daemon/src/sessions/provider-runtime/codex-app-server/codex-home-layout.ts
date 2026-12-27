import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  readFileSync,
  openSync,
  closeSync,
  realpathSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, isAbsolute } from "node:path";

const SHARED_DIRECTORIES = [
  "sessions",
  "archived_sessions",
  "sqlite",
  "shell_snapshots",
  "worktrees",
  "skills",
  "plugins",
  "cache",
  "logs",
  "mcp-oauth-locks",
];
const PRIVATE = new Set(["auth.json", "models_cache.json"]);
const LOCAL = new Set(["log", "memories", "tmp"]);
function expanded(path: string) {
  return path === "~"
    ? homedir()
    : path.startsWith("~/")
      ? join(homedir(), path.slice(2))
      : resolve(path);
}
function canonical(path: string) {
  let ancestor = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(ancestor), ...missing);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      missing.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
}
function info(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
export type CodexHomeLayout = {
  sharedHomePath: string;
  effectiveHomePath: string;
  continuationKey: string;
  sqliteHomePath: string;
  shadow: boolean;
};
export function codexHomeLayout(
  config: Record<string, unknown>,
  ambient: NodeJS.ProcessEnv = process.env,
): CodexHomeLayout {
  const env = providerEnvironment(config);
  const configured =
    typeof config.homePath === "string"
      ? config.homePath
      : typeof config.codexHome === "string"
        ? config.codexHome
        : (env.CODEX_HOME ?? ambient.CODEX_HOME);
  const sharedHomePath = canonical(expanded(configured?.trim() || join(homedir(), ".codex")));
  const shadowPath = typeof config.shadowHomePath === "string" ? config.shadowHomePath.trim() : "";
  const effectiveHomePath = shadowPath ? canonical(expanded(shadowPath)) : sharedHomePath;
  if (shadowPath && sharedHomePath === effectiveHomePath)
    throw new Error("The Codex shadow home must differ from its shared home.");
  let configuredSqliteHome = env.CODEX_SQLITE_HOME;
  if (configuredSqliteHome && !isAbsolute(configuredSqliteHome))
    throw new Error(
      "Provider CODEX_SQLITE_HOME must be absolute so native storage does not change with workspace.",
    );
  if (!configuredSqliteHome) {
    const settingsPath = join(effectiveHomePath, "config.toml");
    const fallbackSettingsPath = join(sharedHomePath, "config.toml");
    const settings = info(settingsPath) ? settingsPath : fallbackSettingsPath;
    if (info(settings)) {
      const configDocument = Bun.TOML.parse(readFileSync(settings, "utf8")) as Record<
        string,
        unknown
      >;
      if (typeof configDocument.sqlite_home === "string") {
        // Shared config remains relative to its real source before and after a
        // shadow link is installed. A pre-existing shadow-local DB is pinned
        // rather than silently redirected to a different (possibly empty) store.
        configuredSqliteHome = resolve(dirname(canonical(settings)), configDocument.sqlite_home);
        if (shadowPath && !isAbsolute(configDocument.sqlite_home)) {
          const legacyShadowStore = resolve(effectiveHomePath, configDocument.sqlite_home);
          if (
            info(legacyShadowStore)?.isDirectory() &&
            readdirSync(legacyShadowStore).some((entry) =>
              /^[A-Za-z][A-Za-z0-9_]*\.sqlite(?:-wal|-shm|-journal)?$/.test(entry),
            )
          )
            configuredSqliteHome = legacyShadowStore;
        }
      }
    }
  }
  const sqliteHomePath = configuredSqliteHome
    ? canonical(expanded(configuredSqliteHome))
    : sharedHomePath;
  return {
    sharedHomePath,
    effectiveHomePath,
    sqliteHomePath,
    continuationKey: `codex:home:${sharedHomePath}${sqliteHomePath === sharedHomePath ? "" : `:sqlite:${sqliteHomePath}`}`,
    shadow: !!shadowPath,
  };
}
export function providerEnvironment(config: Record<string, unknown>): Record<string, string> {
  const value = config.env;
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Provider environment must be a map of string values.");
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof entry !== "string" || entry.includes("\0"))
      throw new Error("Provider environment contains an invalid entry.");
    result[key] = entry;
  }
  return result;
}
function link(target: string, path: string) {
  const current = info(path);
  if (current?.isSymbolicLink() && resolve(dirname(path), readlinkSync(path)) === target) return;
  if (current && !current.isSymbolicLink())
    throw new Error(`Codex home entry already exists and is not a link: ${path}`);
  const temporary = `${path}.canvas-${crypto.randomUUID()}`;
  try {
    symlinkSync(target, temporary);
    renameSync(temporary, path);
  } finally {
    if (info(temporary)) unlinkSync(temporary);
  }
}
export function prepareCodexHome(
  config: Record<string, unknown>,
  ambient: NodeJS.ProcessEnv = process.env,
): CodexHomeLayout {
  const layout = codexHomeLayout(config, ambient);
  if (!layout.shadow) return layout;
  const { sharedHomePath: shared, effectiveHomePath: shadow } = layout;
  mkdirSync(shared, { recursive: true, mode: 0o700 });
  mkdirSync(shadow, { recursive: true, mode: 0o700 });
  if (info(join(shadow, "auth.json"))?.isSymbolicLink())
    throw new Error("Codex shadow auth.json must be a private file, not a symlink.");
  const entries = new Set([
    ...SHARED_DIRECTORIES,
    ...readdirSync(shared).filter((entry) => !PRIVATE.has(entry) && !LOCAL.has(entry)),
  ]);
  // Check every conflict before replacing links. Never replace user session data.
  for (const entry of entries) {
    const path = join(shadow, entry),
      current = info(path);
    if (current && !current.isSymbolicLink()) {
      if (current.isDirectory() && canonical(path) === layout.sqliteHomePath) continue;
      if (entry === "mcp-oauth-locks" && current.isDirectory() && readdirSync(path).length === 0)
        continue;
      throw new Error(
        `Codex shadow home contains a conflicting ${entry}. Use a fresh shadow directory.`,
      );
    }
  }
  for (const entry of SHARED_DIRECTORIES)
    mkdirSync(join(shared, entry), { recursive: true, mode: 0o700 });
  const modelCache = join(shadow, "models_cache.json");
  if (info(modelCache)?.isSymbolicLink()) unlinkSync(modelCache);
  for (const entry of entries) {
    const path = join(shadow, entry);
    if (
      info(path)?.isDirectory() &&
      !info(path)?.isSymbolicLink() &&
      canonical(path) === layout.sqliteHomePath
    )
      continue;
    if (entry === "mcp-oauth-locks" && info(path)?.isDirectory()) rmdirSync(path);
    link(join(shared, entry), path);
  }
  return {
    ...layout,
    sharedHomePath: canonical(shared),
    effectiveHomePath: canonical(shadow),
    continuationKey: layout.continuationKey,
  };
}

/** Keep native transcripts/indexes beyond the lifetime of a Canvas MCP overlay. */
export function linkCodexSessionState(overlayHome: string, sourceHome: string): void {
  mkdirSync(sourceHome, { recursive: true, mode: 0o700 });
  for (const directory of SHARED_DIRECTORIES) {
    mkdirSync(join(sourceHome, directory), { recursive: true, mode: 0o700 });
    const overlayDirectory = join(overlayHome, directory);
    // Older overlays owned their actual transcript directories. Never replace
    // those files with an empty shared directory or discard their native paths.
    const existing = info(overlayDirectory);
    if (existing && !existing.isSymbolicLink()) {
      if (!existing.isDirectory())
        throw new Error(`Codex native state directory is not a directory: ${overlayDirectory}`);
      continue;
    }
    link(join(sourceHome, directory), overlayDirectory);
  }
  // SQLite storage is configured as a directory, never individual DB/WAL links.
  // Preserve a legacy local index; replacing it could discard native entries.
  const index = join(overlayHome, "session_index.jsonl");
  if (!info(index) || info(index)?.isSymbolicLink()) {
    const sourceIndex = join(sourceHome, "session_index.jsonl");
    closeSync(openSync(sourceIndex, "a", 0o600));
    link(sourceIndex, index);
  }
}
