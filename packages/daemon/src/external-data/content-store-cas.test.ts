import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createContentStore } from "./content-store";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("content-addressed store installation", () => {
  test("concurrent identical writes publish once without replacing the winner", async () => {
    const { store, db } = await harness();
    const bytes = Buffer.alloc(512 * 1024, 0x4f);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => store.putBytesWithOutcome(bytes, "application/octet-stream")),
    );
    expect(results.filter((result) => result.outcome === "created")).toHaveLength(1);
    expect(results.filter((result) => result.outcome === "reused")).toHaveLength(7);
    const sha = sha256(bytes);
    expect(await readFile(store.blobPath(sha))).toEqual(bytes);
    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM content_blobs").get() as { count: number }).count,
    ).toBe(1);
  });

  test("rejects a same-size corrupted target instead of accepting SHA-shaped placement", async () => {
    const { store } = await harness();
    const original = Buffer.from("abc");
    const installed = await store.putBytes(original, "text/plain");
    const target = store.blobPath(installed.sha256);
    await chmod(target, 0o600);
    await writeFile(target, Buffer.from("xyz"));
    await expect(store.putBytesWithOutcome(original, "text/plain")).rejects.toThrow(
      "failed verification",
    );
    expect(await readFile(target)).toEqual(Buffer.from("xyz"));
  });

  test("never follows a symlink placed at a digest path", async () => {
    const { store, root } = await harness();
    const bytes = Buffer.from("symlink target bytes");
    const sha = sha256(bytes);
    const outside = join(root, "outside");
    await writeFile(outside, bytes);
    const target = store.blobPath(sha);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await symlink(outside, target);
    expect(await store.has(sha)).toBe(false);
    await expect(store.putBytesWithOutcome(bytes, "text/plain")).rejects.toThrow(
      "collision or corruption",
    );
    expect(await readFile(outside)).toEqual(bytes);
  });

  test("refuses a symlink as an import source", async () => {
    const { store, root } = await harness();
    const outside = join(root, "outside-source");
    const source = join(root, "staged-source");
    await writeFile(outside, Buffer.from("not a staged file"));
    await symlink(outside, source);

    await expect(store.putFileWithOutcome(source, "text/plain")).rejects.toThrow("regular file");
  });

  test("ingests from the pinned descriptor when its pathname is replaced", async () => {
    const { store, root } = await harness();
    const original = Buffer.from("verified derivative bytes");
    const replacement = Buffer.from("swapped path bytes");
    const source = join(root, "opened-output");
    const moved = join(root, "opened-output-original");
    await writeFile(source, original);
    const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      await rename(source, moved);
      await writeFile(source, replacement);
      const installed = await store.putOpenedFileWithOutcome(handle, "text/plain");

      expect(installed.blob.sha256).toBe(sha256(original));
      expect(await readFile(store.blobPath(installed.blob.sha256))).toEqual(original);
    } finally {
      await handle.close();
    }
  });

  test("publishes verified private staging with a hard link and no full-size copy", async () => {
    const { store, root } = await harness();
    const bytes = Buffer.alloc(2 * 1024 * 1024, 0x5a);
    const source = join(root, "private-upload.part");
    await writeFile(source, bytes, { mode: 0o600 });

    const installed = await store.installPrivateFileWithOutcome({
      sourcePath: source,
      mediaType: "application/octet-stream",
      expectedSha256: sha256(bytes),
      expectedSizeBytes: bytes.byteLength,
    });
    const [sourceStat, targetStat] = await Promise.all([
      stat(source),
      stat(store.blobPath(installed.blob.sha256)),
    ]);

    expect(installed.outcome).toBe("created");
    expect(sourceStat.ino).toBe(targetStat.ino);
    expect(targetStat.nlink).toBe(2);
    expect(await readFile(store.blobPath(installed.blob.sha256))).toEqual(bytes);
  });
});

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-cas-"));
  temporaryDirectories.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  return {
    root,
    db,
    store: createContentStore({
      db,
      rootDir: join(root, "content"),
      locationId: "main-test",
      now: () => "2026-07-29T12:00:00.000Z",
    }),
  };
}

function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}
