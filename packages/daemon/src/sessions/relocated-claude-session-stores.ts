import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionStore } from "@anthropic-ai/claude-agent-sdk";
import {
  PortableClaudeSessionStore,
  type PortableClaudeSessionStoreSnapshot,
} from "./claude-relocation-session-store";

type StoredClaudeSessionStore = {
  schemaVersion: 1;
  sessionId: string;
  snapshot: PortableClaudeSessionStoreSnapshot;
};

/**
 * Target-local transcript storage for an exact Claude relocation.
 *
 * This deliberately persists only the SDK SessionStore transcript snapshot.
 * Provider configuration, authentication, environment, and Claude's global
 * configuration directory are neither accepted by this API nor serialized.
 */
export function createRelocatedClaudeSessionStores(root: string) {
  const cache = new Map<string, PortableClaudeSessionStore>();
  const pathFor = (sessionId: string) =>
    join(root, `${createHash("sha256").update(sessionId).digest("hex")}.json`);

  const load = (sessionId: string): SessionStore | undefined => {
    const cached = cache.get(sessionId);
    if (cached) return cached;
    const path = pathFor(sessionId);
    if (!existsSync(path)) return undefined;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as StoredClaudeSessionStore;
    if (parsed.schemaVersion !== 1 || parsed.sessionId !== sessionId) {
      throw new Error("Relocated Claude SessionStore identity is invalid.");
    }
    const store = new PortableClaudeSessionStore(parsed.snapshot);
    cache.set(sessionId, store);
    return store;
  };

  const save = async (sessionId: string, sessionStore: SessionStore) => {
    if (!(sessionStore instanceof PortableClaudeSessionStore)) {
      throw new Error("Claude relocation requires a portable transcript-only SessionStore.");
    }
    const value: StoredClaudeSessionStore = {
      schemaVersion: 1,
      sessionId,
      snapshot: sessionStore.snapshot(),
    };
    await mkdir(root, { recursive: true, mode: 0o700 });
    const path = pathFor(sessionId);
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    await rename(temporary, path);
    cache.set(sessionId, sessionStore);
  };

  return { load, save };
}
