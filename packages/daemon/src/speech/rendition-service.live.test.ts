import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeDaemonDatabase } from "../db/schema";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { createRenditionService } from "./rendition-service";
import { createSpeechStore } from "./store";

test.skipIf(process.env.AGENT_CANVAS_LIVE_SPEECH_RENDITION !== "1")(
  "real Claude SDK speech rendition is persisted and reused",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-canvas-speech-live-"));
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const store = createSpeechStore({ db, client: createLoopbackDbClient(db) });
    const service = createRenditionService({
      store,
      sessionCwd: () => cwd,
      sessionTimeline: () => [{ role: "user", text: "Did the validation pass?" }],
      model: "haiku",
    });
    const input = {
      sessionId: "speech-live",
      text: "Validation passed: 17 tests. The restart now retains the selected model. Would you like to review the change?",
    };
    try {
      const first = await service.create(input);
      expect(first.cached).toBe(false);
      expect(first.rendition.spokenText).toMatch(/17|seventeen/iu);
      expect(first.rendition.spokenText).toMatch(/restart|restarting/iu);
      expect(first.rendition.spokenText).toMatch(/review/iu);
      expect(first.rendition.spokenText).not.toMatch(/[*`#]/u);
      expect(store.getRendition(first.rendition.id)?.spokenText).toBe(first.rendition.spokenText);
      const second = await service.create(input);
      expect(second.cached).toBe(true);
      expect(second.rendition.id).toBe(first.rendition.id);
      console.info(
        "[speech live] actual Claude SDK; model=haiku; persisted rendition and cache reuse",
      );
    } finally {
      db.close();
      await rm(cwd, { recursive: true, force: true });
    }
  },
  100_000,
);
