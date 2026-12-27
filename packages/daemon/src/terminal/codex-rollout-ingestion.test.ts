import { expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodexRolloutIngestor } from "./codex-rollout-ingestion";
import { createMemoryJsonlCursorStore } from "./jsonl-cursor-store";

test("rollout discovery and its cache stay scoped to each session's Codex home", async () => {
  const root = mkdtempSync(join(tmpdir(), "codex-rollout-homes-"));
  const nativeId = "01a10682-07ed-74e2-9393-9b93b43df17d";
  const homes = [join(root, "first"), join(root, "second")];
  const reports: { sessionId: string; text: string; sourceId: string }[] = [];
  const cursors = createMemoryJsonlCursorStore();
  try {
    for (const [index, home] of homes.entries()) {
      const directory = join(home, "sessions", "2026", "10", "05");
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        join(directory, "rollout.jsonl"),
        [
          { type: "session_meta", payload: { id: nativeId, cwd: root } },
          { type: "event_msg", payload: { text: `HOME_${index}` } },
        ]
          .map((entry) => JSON.stringify(entry) + "\n")
          .join(""),
      );
    }
    const overlay = join(root, "overlay");
    mkdirSync(overlay);
    symlinkSync(join(homes[1]!, "sessions"), join(overlay, "sessions"));
    const ingest = createCodexRolloutIngestor({
      cursors,
      // A reattached PTY has no runtimeFiles home; the daemon restores it from its overlay.
      codexHomeForSession: () => overlay,
      async onEntry(sessionId, entry, sourceId) {
        if (entry.type === "event_msg")
          reports.push({ sessionId, text: (entry.payload as { text: string }).text, sourceId });
      },
    });
    await ingest("first-worker", nativeId, homes[0]);
    await ingest("recovered-worker", nativeId);
    expect(reports.map(({ sessionId, text }) => ({ sessionId, text }))).toEqual([
      { sessionId: "first-worker", text: "HOME_0" },
      { sessionId: "recovered-worker", text: "HOME_1" },
    ]);
    expect(reports[0]!.sourceId).toContain(homes[0]!);
    expect(reports[1]!.sourceId).toContain(overlay);
    await ingest("first-worker", nativeId, homes[0]);
    await ingest("recovered-worker", nativeId);
    expect(reports).toHaveLength(2);
    appendFileSync(
      join(overlay, "sessions", "2026", "10", "05", "rollout.jsonl"),
      JSON.stringify({ type: "event_msg", payload: { text: "APPENDED" } }) + "\n",
    );
    await ingest("recovered-worker", nativeId);
    expect(reports.at(-1)).toMatchObject({ sessionId: "recovered-worker", text: "APPENDED" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
