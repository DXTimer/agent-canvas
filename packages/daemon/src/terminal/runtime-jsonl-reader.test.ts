import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeDaemonDatabase } from "../db/schema";
import { latestMigrationId } from "../db/migrations";
import { createWorkerDbClient } from "../db/worker/db-client";
import {
  createClaudeTranscriptIngestor,
  claudeTranscriptStateKey,
} from "./claude-transcript-ingestion";
import { createMemoryJsonlCursorStore } from "./jsonl-cursor-store";
import { conversationHistory } from "../sessions/conversation-store";
import { runtimeJsonlPages } from "./runtime-jsonl-reader";

test("worker JSONL pages preserve Unicode/partial tails and failed admission leaves the source replayable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "canvas-jsonl-worker-"));
  const databasePath = join(directory, "db.sqlite");
  const path = join(directory, "transcript.jsonl");
  const db = new Database(databasePath, { create: true });
  initializeDaemonDatabase(db);
  const reader = createWorkerDbClient({
    databasePath,
    expectedMigrationId: latestMigrationId(),
    readonly: true,
  });
  const writer = createWorkerDbClient({ databasePath, expectedMigrationId: latestMigrationId() });
  try {
    await Promise.all([reader.ready, writer.ready]);
    const lines = Array.from(
      { length: 300 },
      (_, i) =>
        JSON.stringify({
          type: "assistant",
          uuid: `m${i}`,
          message: { content: [{ type: "text", text: `message ${i} 😀` }] },
        }) + "\n",
    );
    await writeFile(path, lines.join("") + '{"incomplete":');
    let count = 0;
    for await (const page of runtimeJsonlPages(reader.client, {
      sessionId: "s",
      path,
      cursor: 0,
    })) {
      expect(page.records.length).toBeLessThanOrEqual(128);
      count += page.records.length;
    }
    expect(count).toBe(300);
    const cursors = createMemoryJsonlCursorStore();
    let failed = false,
      warnings = 0;
    const ingestor = createClaudeTranscriptIngestor({
      reader: reader.client,
      transcriptSeen: new Map(),
      transcriptOffsets: cursors,
      eventAlreadyRecorded: () => false,
      recordUsageBatch: async () => {},
      recordEvent: () => {
        warnings++;
      },
      async onTranscriptEntry(sessionId, entry, sourceId) {
        if (entry.uuid === "m150" && !failed) {
          failed = true;
          throw new Error("admission interrupted");
        }
        await writer.client.call("append_runtime_event", {
          event: {
            sessionId,
            providerInstanceId: "p",
            providerKind: "claude-code",
            runtimeGenerationId: "g",
            timestamp: "now",
            eventId: sourceId,
            itemId: String(entry.uuid),
            type: "message_chunk",
            role: "assistant",
            text: String(entry.uuid),
            contentMode: "snapshot",
          },
        });
      },
    });
    await ingestor.ingestClaudeTranscript("s", path);
    expect(warnings).toBe(1);
    expect(cursors.get(claudeTranscriptStateKey("s", path))!.offset).toBe(
      Buffer.byteLength(lines.slice(0, 128).join("")),
    );
    await ingestor.ingestClaudeTranscript("s", path);
    expect(cursors.get(claudeTranscriptStateKey("s", path))!.offset).toBe(
      Buffer.byteLength(lines.join("")),
    );
    expect(conversationHistory(db, "s", undefined, 500).events).toHaveLength(300);
    expect(
      db.prepare("SELECT last_sequence FROM conversation_state WHERE session_id='s'").get(),
    ).toEqual({ last_sequence: 300 });
  } finally {
    await Promise.all([reader.client.close(), writer.client.close()]);
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
