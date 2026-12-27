import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ConversationAttachment } from "@agent-canvas/shared";
import type { SchemaDatabase } from "../db/migrations";
import type { DbClient } from "../db/worker/db-client";

/** Draft uploads expire after seven days; orphan files get a one-day write grace. */
export async function cleanupConversationAttachments(
  db: SchemaDatabase,
  client: DbClient,
  dataDir: string,
  time = Date.now(),
) {
  const root = join(dataDir, "conversation-attachments");
  await client.call("expire_conversation_draft_attachments", {
    before: new Date(time - 7 * 24 * 60 * 60 * 1000).toISOString(),
  });
  const references = new Set(
    (
      db.prepare("SELECT record_json FROM conversation_attachments").all() as {
        record_json: string;
      }[]
    ).map((row) => (JSON.parse(row.record_json) as ConversationAttachment).path),
  );
  const directories = await readdir(root, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  let removed = 0;
  for (const directory of directories) {
    if (!directory.isDirectory() || directory.isSymbolicLink()) continue;
    const path = join(root, directory.name);
    const files = await readdir(path, { withFileTypes: true });
    for (const file of files) {
      if (!file.isFile() || file.isSymbolicLink()) continue;
      const filename = join(path, file.name);
      if (references.has(filename)) continue;
      const details = await stat(filename);
      if (details.mtimeMs > time - 24 * 60 * 60 * 1000) continue;
      await rm(filename, { force: true });
      removed++;
    }
    // rm without recursion never removes a directory that gained a new upload.
    if ((await readdir(path)).length === 0)
      await import("node:fs/promises")
        .then(({ rmdir }) => rmdir(path))
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") throw error;
        });
  }
  return { removed };
}
