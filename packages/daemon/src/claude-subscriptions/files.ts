import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";

export async function readObject(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Invalid Claude account data.");
    return value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    // Never propagate JSON parser messages: they may quote credential bytes.
    // eslint-disable-next-line preserve-caught-error -- A parser cause may contain OAuth credentials.
    throw new Error("Could not read Claude account data. The existing file was left intact.");
  }
}

export async function writeObject(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
    await chmod(path, 0o600);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Claude Code's proper-lockfile directory protocol; never steal a live lock.
 * See realiti4/claude-swap/src/claude_swap/claude_locks.py (MIT).
 * Stale holders use Claude's conservative 60-second credential timeout.
 */
export async function withDirectoryLock<T>(path: string, work: () => Promise<T>): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 9_000;
  for (;;) {
    try {
      await mkdir(path, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const held = await stat(path).catch(() => undefined);
      if (held && Date.now() - held.mtimeMs > 60_000) {
        // rmdir only removes an empty protocol lock, never arbitrary contents.
        const current = await stat(path).catch(() => undefined);
        if (current?.ino === held.ino && current.mtimeMs === held.mtimeMs)
          await rmdir(path).catch(() => {});
      }
      if (Date.now() >= deadline)
        throw new Error("Claude's credentials are locked by another operation. Retry shortly.", {
          cause: error,
        });
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  const identity = await stat(path);
  let lost = false;
  const heartbeat = setInterval(() => {
    void stat(path)
      .then(async (current) => {
        if (current.ino !== identity.ino) {
          lost = true;
          return;
        }
        const now = new Date();
        await utimes(path, now, now);
      })
      .catch(() => {
        lost = true;
      });
  }, 3_000);
  heartbeat.unref();
  try {
    const result = await work();
    if (lost)
      throw new Error("Claude credential lock was lost. Refresh account status before retrying.");
    return result;
  } finally {
    clearInterval(heartbeat);
    const current = await stat(path).catch(() => undefined);
    if (current?.ino === identity.ino) await rmdir(path);
  }
}
