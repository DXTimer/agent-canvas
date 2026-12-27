import { randomUUID } from "node:crypto";
import { mkdir, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { SessionKey, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";

export type PortableClaudeSessionStoreSnapshot = {
  schemaVersion: 1;
  records: Array<{
    key: SessionKey;
    entries: SessionStoreEntry[];
    mtime: number;
  }>;
};

function keyString(key: SessionKey): string {
  return `${key.projectKey}\u0000${key.sessionId}\u0000${key.subpath ?? ""}`;
}

function cloneEntries(entries: SessionStoreEntry[]): SessionStoreEntry[] {
  return JSON.parse(JSON.stringify(entries)) as SessionStoreEntry[];
}

function assertEntries(entries: SessionStoreEntry[]): void {
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || typeof entry.type !== "string") {
      throw new Error("Claude relocation transcript contains a corrupt SessionStore entry.");
    }
  }
}

/**
 * JSON-safe implementation of Claude Agent SDK's alpha SessionStore contract.
 * It stores transcript entries only: no settings, credentials, environment,
 * process state, or host-global Claude configuration is represented here.
 */
export class PortableClaudeSessionStore implements SessionStore {
  private readonly records = new Map<
    string,
    { key: SessionKey; entries: SessionStoreEntry[]; mtime: number }
  >();

  constructor(snapshot?: PortableClaudeSessionStoreSnapshot) {
    if (!snapshot) return;
    if (snapshot.schemaVersion !== 1 || !Array.isArray(snapshot.records)) {
      throw new Error("Unsupported Claude relocation SessionStore version.");
    }
    for (const record of snapshot.records) {
      assertEntries(record.entries);
      this.records.set(keyString(record.key), {
        key: { ...record.key },
        entries: cloneEntries(record.entries),
        mtime: record.mtime,
      });
    }
  }

  async append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
    assertEntries(entries);
    const id = keyString(key);
    const current = this.records.get(id) ?? { key: { ...key }, entries: [], mtime: 0 };
    const seen = new Set(
      current.entries.flatMap((entry) => (typeof entry.uuid === "string" ? [entry.uuid] : [])),
    );
    for (const entry of cloneEntries(entries)) {
      if (typeof entry.uuid === "string" && seen.has(entry.uuid)) continue;
      if (typeof entry.uuid === "string") seen.add(entry.uuid);
      current.entries.push(entry);
    }
    current.mtime = Date.now();
    this.records.set(id, current);
  }

  async load(key: SessionKey): Promise<SessionStoreEntry[] | null> {
    const exact = this.records.get(keyString(key));
    if (exact) return cloneEntries(exact.entries);
    // Relocation commonly changes cwd/projectKey. A checkpoint contains one
    // session, so the native session id + subpath are the portable identity.
    const alias = Array.from(this.records.values()).find(
      (record) =>
        record.key.sessionId === key.sessionId &&
        (record.key.subpath ?? "") === (key.subpath ?? ""),
    );
    return alias ? cloneEntries(alias.entries) : null;
  }

  async listSessions(_projectKey: string): Promise<Array<{ sessionId: string; mtime: number }>> {
    return Array.from(this.records.values())
      .filter((record) => !record.key.subpath)
      .map((record) => ({ sessionId: record.key.sessionId, mtime: record.mtime }));
  }

  async delete(key: SessionKey): Promise<void> {
    this.records.delete(keyString(key));
  }

  async listSubkeys(key: { projectKey: string; sessionId: string }): Promise<string[]> {
    return Array.from(
      new Set(
        Array.from(this.records.values()).flatMap((record) =>
          record.key.sessionId === key.sessionId && record.key.subpath ? [record.key.subpath] : [],
        ),
      ),
    );
  }

  snapshot(): PortableClaudeSessionStoreSnapshot {
    return {
      schemaVersion: 1,
      records: Array.from(this.records.values(), (record) => ({
        key: { ...record.key },
        entries: cloneEntries(record.entries),
        mtime: record.mtime,
      })),
    };
  }

  hasMainTranscript(sessionId: string): boolean {
    return Array.from(this.records.values()).some(
      (record) =>
        record.key.sessionId === sessionId && !record.key.subpath && record.entries.length > 0,
    );
  }
}

export function claudeConfigDirectory(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
}

export async function claudeProjectKey(cwd: string): Promise<string> {
  const absolute = resolve(cwd);
  let canonical = absolute;
  try {
    canonical = await realpath(absolute);
  } catch {
    // Claude Code also falls back to the resolved path when realpath fails.
  }
  return canonical.replace(/[^a-zA-Z0-9]/gu, "-");
}

/**
 * Materialize a portable SDK SessionStore as Claude Code's native JSONL tree.
 * This is the adapter boundary required by the PTY transport: `claude --resume`
 * reads only CLAUDE_CONFIG_DIR/projects/<projectKey>, not the SDK store object.
 */
export async function materializeClaudePtySession(input: {
  store: SessionStore;
  sessionId: string;
  cwd: string;
  configDir?: string;
}): Promise<{ transcriptPath: string; recordCount: number }> {
  const projectKey = await claudeProjectKey(input.cwd);
  const mainKey = { projectKey, sessionId: input.sessionId };
  const entries = await input.store.load(mainKey);
  if (!entries?.length) {
    throw new Error("Claude PTY import has no main transcript entries.");
  }
  const projectDirectory = join(input.configDir ?? claudeConfigDirectory(), "projects", projectKey);
  await mkdir(projectDirectory, { recursive: true, mode: 0o700 });
  const transcriptPath = join(projectDirectory, `${input.sessionId}.jsonl`);
  await atomicWriteJsonLines(transcriptPath, entries);

  const subkeys = (await input.store.listSubkeys?.(mainKey)) ?? [];
  for (const subpath of subkeys) {
    assertSafeSubpath(subpath);
    const subEntries = await input.store.load({ ...mainKey, subpath });
    if (!subEntries?.length) continue;
    const destination = join(projectDirectory, input.sessionId, `${subpath}.jsonl`);
    await mkdir(resolve(destination, ".."), { recursive: true, mode: 0o700 });
    await atomicWriteJsonLines(destination, subEntries);
  }
  return { transcriptPath, recordCount: entries.length };
}

function assertSafeSubpath(subpath: string): void {
  const segments = subpath.split(/[\\/]/u);
  if (
    !subpath ||
    isAbsolute(subpath) ||
    segments.some((segment) => !segment || segment === "." || segment === "..") ||
    subpath.includes(`..${sep}`)
  ) {
    throw new Error("Claude PTY import contains an unsafe subagent path.");
  }
}

async function atomicWriteJsonLines(path: string, entries: SessionStoreEntry[]): Promise<void> {
  assertEntries(entries);
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, {
    mode: 0o600,
  });
  await rename(temporaryPath, path);
}
