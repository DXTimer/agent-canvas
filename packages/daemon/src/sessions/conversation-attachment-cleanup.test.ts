import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, utimes, symlink, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateConversation } from "../db/conversation-migration";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { cleanupConversationAttachments } from "./conversation-attachment-cleanup";
import { saveConversationAttachment, getConversationAttachment } from "./conversation-store";

test("expiry removes old drafts and old orphan files while retaining session history and in-progress uploads", async () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE runtime_events(session_id TEXT, seq INTEGER, event_json TEXT)");
  migrateConversation(db);
  const dataDir = await mkdtemp(join(tmpdir(), "canvas-attachment-retention-"));
  const root = join(dataDir, "conversation-attachments", "uploads");
  await mkdir(root, { recursive: true });
  const now = Date.now();
  const old = new Date(now - 8 * 24 * 60 * 60 * 1000);
  try {
    for (const [id, scope, date] of [
      ["old-draft", "draft:old", old],
      ["recent-draft", "draft:recent", new Date(now)],
      ["session-file", "session", old],
    ] as const) {
      const path = join(root, id);
      await writeFile(path, id);
      await utimes(path, date, date);
      saveConversationAttachment(db, scope, {
        id,
        type: "resource",
        name: id,
        path,
        mimeType: "text/plain",
        sizeBytes: id.length,
      });
      db.prepare("UPDATE conversation_attachments SET created_at = ? WHERE attachment_id = ?").run(
        date.toISOString(),
        id,
      );
    }
    const orphan = join(root, "old-orphan"),
      writing = join(root, "writing");
    await writeFile(orphan, "orphan");
    await utimes(orphan, old, old);
    await writeFile(writing, "not committed yet");
    const outside = join(dataDir, "outside");
    await writeFile(outside, "keep");
    await symlink(outside, join(root, "symlink"));
    expect(
      await cleanupConversationAttachments(db, createLoopbackDbClient(db), dataDir, now),
    ).toEqual({ removed: 2 });
    expect(getConversationAttachment(db, "draft:old", "old-draft")).toBeUndefined();
    expect(getConversationAttachment(db, "draft:recent", "recent-draft")?.id).toBe("recent-draft");
    expect(getConversationAttachment(db, "session", "session-file")?.id).toBe("session-file");
    expect(await readFile(join(root, "session-file"), "utf8")).toBe("session-file");
    expect(await readFile(writing, "utf8")).toBe("not committed yet");
    expect(await readFile(outside, "utf8")).toBe("keep");
    expect(await stat(orphan).catch(() => undefined)).toBeUndefined();
  } finally {
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
