import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { dlopen } from "bun:ffi";

export async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (process.getuid && info.uid !== process.getuid())
  ) {
    throw new Error("Secret state directory must be owned by the current user and not a symlink.");
  }
  await chmod(path, 0o700);
}

export async function readPrivateJson<T>(path: string): Promise<T | undefined> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await file.stat();
    if (
      !info.isFile() ||
      (info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid()) ||
      info.size > 2 * 1024 * 1024
    ) {
      throw new Error("Secret state file must be owner-only, regular, and within the size limit.");
    }
    return JSON.parse(await file.readFile("utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (error instanceof SyntaxError)
      throw new Error("Secret state file contains invalid JSON.", { cause: error });
    throw error;
  } finally {
    await file?.close();
  }
}

export async function writePrivateJson(path: string, value: unknown) {
  await privateDirectory(dirname(path));
  try {
    const existing = await lstat(path);
    if (
      !existing.isFile() ||
      existing.isSymbolicLink() ||
      (process.getuid && existing.uid !== process.getuid())
    ) {
      throw new Error("Refusing to replace non-owned secret state.");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(value));
    await file.sync();
    await file.close();
    await rename(temporary, path);
  } finally {
    await file.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
  }
}

export function processAlive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

let lockLibrary: ReturnType<typeof openLockLibrary> | undefined;
function openLockLibrary() {
  if (process.platform !== "darwin" && process.platform !== "linux")
    throw new Error("The Infisical host runtime supports macOS and Linux hosts.");
  return dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: ["i32", "i32"], returns: "i32" },
  });
}

/** OS-owned cross-process lock: released on crash without stale-lock deletion races. */
export async function withPrivateLock<T>(
  directory: string,
  name: string,
  work: () => Promise<T>,
): Promise<T> {
  if (!/^[a-zA-Z0-9._-]+$/.test(name) || name === "." || name === "..")
    throw new Error("Invalid secret state lock name.");
  await privateDirectory(directory);
  const file = await open(
    join(directory, `${name}.lock`),
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      (info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid())
    )
      throw new Error("Secret state lock must be an owner-only regular file.");
    const library = (lockLibrary ??= openLockLibrary());
    const deadline = Date.now() + 30_000;
    while (library.symbols.flock(file.fd, 2 | 4) !== 0) {
      // LOCK_EX | LOCK_NB
      if (Date.now() >= deadline) throw new Error("Timed out waiting for the host secret runtime.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return await work();
  } finally {
    // Do not unlink lock files: contenders must continue locking the same inode.
    await file.close();
  }
}
