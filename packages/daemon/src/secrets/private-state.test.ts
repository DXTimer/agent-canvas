import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPrivateJson, withPrivateLock, writePrivateJson } from "./private-state";

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "ac-private-state-test-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("private Infisical state", () => {
  test("uses owner-only atomic files and redacts malformed JSON errors", async () => {
    const root = await fixture();
    const file = join(root, "state.json");
    await writePrivateJson(file, { synthetic: "canary" });
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readPrivateJson<{ synthetic: string }>(file)).toEqual({ synthetic: "canary" });
    await writeFile(file, '{"secret":"never-echo-invalid-value');
    await expect(readPrivateJson(file)).rejects.toThrow("Secret state file contains invalid JSON.");
    await chmod(file, 0o644);
    await expect(readPrivateJson(file)).rejects.toThrow("owner-only");
  });

  test("refuses symlink reads and replacement", async () => {
    const root = await fixture();
    const target = join(root, "target.json");
    const link = join(root, "link.json");
    await writePrivateJson(target, { untouched: true });
    await symlink(target, link);
    await expect(readPrivateJson(link)).rejects.toThrow();
    await expect(writePrivateJson(link, { untouched: false })).rejects.toThrow();
    expect(await readPrivateJson<{ untouched: boolean }>(target)).toEqual({ untouched: true });
  });

  test("coordinates independent processes on one lock inode", async () => {
    const root = await fixture();
    const counter = join(root, "counter.json");
    await writePrivateJson(counter, { count: 0 });
    const modulePath = import.meta.path.replace(/private-state\.test\.ts$/, "private-state.ts");
    const code = `import { withPrivateLock, readPrivateJson, writePrivateJson } from ${JSON.stringify(modulePath)}; await withPrivateLock(process.argv[1], 'shared', async () => { const file = process.argv[1] + '/counter.json'; const state = await readPrivateJson(file); await Bun.sleep(10); await writePrivateJson(file, { count: state.count + 1 }); });`;
    const statuses = await Promise.all(
      Array.from({ length: 12 }, () => {
        const child = spawn(process.execPath, ["-e", code, root], { stdio: "ignore" });
        return new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", resolve);
        });
      }),
    );
    expect(statuses.every((status) => status === 0)).toBe(true);
    expect(await readPrivateJson<{ count: number }>(counter)).toEqual({ count: 12 });
    const before = (await stat(join(root, "shared.lock"))).ino;
    await withPrivateLock(root, "shared", async () => {});
    expect((await stat(join(root, "shared.lock"))).ino).toBe(before);
  });

  test("releases an OS lock when its owner dies without deleting the lock file", async () => {
    const root = await fixture();
    const modulePath = import.meta.path.replace(/private-state\.test\.ts$/, "private-state.ts");
    const code = `import { withPrivateLock } from ${JSON.stringify(modulePath)}; await withPrivateLock(process.argv[1], 'crash', async () => { console.log('locked'); await Bun.sleep(60000); });`;
    const child = spawn(process.execPath, ["-e", code, root], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.stdout!.once("data", () => resolve());
        child.once("exit", () => reject(new Error("Lock holder exited early.")));
      });
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
      await withPrivateLock(root, "crash", async () => {
        await writePrivateJson(join(root, "recovered.json"), { recovered: true });
      });
      expect(await readFile(join(root, "recovered.json"), "utf8")).toContain("true");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    }
  });
});
