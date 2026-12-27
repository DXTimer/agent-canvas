/** Lossless migration audit of a read-only source; all writes use a disposable database. */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { migrateConversationToolOutput } from "../packages/daemon/src/db/conversation-tool-output-migration";
import { conversationToolOutputPage } from "../packages/daemon/src/sessions/conversation-tool-output";

const sourcePath = process.argv[2];
if (!sourcePath) throw new Error("Provide the source SQLite path; it is opened read-only.");
const directory = await mkdtemp(join(tmpdir(), "canvas-tool-migration-"));
const source = new Database(sourcePath, { readonly: true });
const scratch = new Database(join(directory, "audit.sqlite"));
type Tool = Extract<RuntimeEvent, { type: "tool_call" }>;
type Row = {
  session_id: string;
  item_key: string;
  first_sequence: number;
  last_sequence: number;
  event_json: string;
};
function canonical(value: unknown): unknown {
  return Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, entry]) => [key, canonical(entry)]),
        )
      : value;
}
function digest(reconstruct: boolean) {
  const hash = createHash("sha256");
  let count = 0;
  for (const row of scratch
    .prepare("SELECT * FROM conversation_items ORDER BY session_id, item_key")
    .iterate() as Iterable<Row>) {
    const event = JSON.parse(row.event_json) as Tool;
    if (reconstruct && event.outputRef) {
      let text = "",
        afterChunk: number | undefined;
      do {
        const page = conversationToolOutputPage(scratch, {
          sessionId: row.session_id,
          outputId: event.outputRef.id,
          version: event.outputRef.version,
          afterChunk,
        })!;
        if (Buffer.byteLength(page.text) > 64 * 1024) throw new Error("Oversized output page");
        text += page.text;
        afterChunk = page.afterChunk;
      } while (afterChunk !== undefined);
      event.output = event.outputRef.format === "json" ? JSON.parse(text) : text;
    }
    const { outputRef: _reference, outputMode: _mode, ...visible } = event;
    hash.update(JSON.stringify(canonical({ ...row, event_json: visible })));
    count++;
  }
  return { count, sha256: hash.digest("hex") };
}
try {
  initializeDaemonDatabase(scratch);
  source.exec("PRAGMA busy_timeout=5000");
  const insert = scratch.prepare("INSERT INTO conversation_items VALUES(?,?,?,?,?)");
  source.transaction(() =>
    scratch
      .transaction(() => {
        for (const row of source
          .prepare(
            `SELECT * FROM conversation_items
      WHERE length(CAST(event_json AS BLOB)) > 16384
        AND json_extract(event_json, '$.type') = 'tool_call'
        AND json_extract(event_json, '$.outputRef') IS NULL`,
          )
          .iterate() as Iterable<Row>)
          insert.run(
            row.session_id,
            row.item_key,
            row.first_sequence,
            row.last_sequence,
            row.event_json,
          );
      })
      .immediate(),
  )();
  const before = digest(false);
  const started = performance.now();
  scratch.transaction(() => migrateConversationToolOutput(scratch)).immediate();
  const migrationMs = performance.now() - started;
  const after = digest(true);
  if (JSON.stringify(before) !== JSON.stringify(after))
    throw new Error("Migration changed retained tool evidence");
  const changes = (scratch.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
  scratch.transaction(() => migrateConversationToolOutput(scratch)).immediate();
  const idempotent =
    (scratch.prepare("SELECT total_changes() AS n").get() as { n: number }).n === changes;
  if (!idempotent) throw new Error("Repeated migration changed rows");
  const stats = scratch
    .prepare(
      `SELECT COUNT(*) AS chunks, SUM(length(CAST(content AS BLOB))) AS retainedBytes,
    MAX(length(CAST(content AS BLOB))) AS largestChunkBytes FROM conversation_tool_output_chunks`,
    )
    .get();
  console.log(
    JSON.stringify(
      {
        scope: "large unmigrated tool items copied from a read-only source; not full boot timing",
        before,
        after,
        migrationMs,
        idempotent,
        stats,
      },
      null,
      2,
    ),
  );
} finally {
  source.close();
  scratch.close();
  await rm(directory, { recursive: true, force: true });
}
