import { findCodexSessionFileById } from "./codex-session-discovery";
import type { DbClient } from "../db/worker/db-client";
import { runtimeJsonlPages } from "./runtime-jsonl-reader";
import type { JsonlCursorStore } from "./jsonl-cursor-store";

export function createCodexRolloutIngestor(options: {
  cursors: JsonlCursorStore;
  reader?: DbClient;
  codexHomeForSession?: (sessionId: string) => string | undefined;
  onEntry(sessionId: string, entry: Record<string, unknown>, sourceId: string): Promise<void>;
}) {
  const passes = new Map<string, Promise<void>>();
  const paths = new Map<string, string>();
  return async function ingest(sessionId: string, nativeId: string, codexHome?: string) {
    const prior = passes.get(sessionId);
    if (prior) await prior;
    const pass = (async () => {
      const home = codexHome ?? options.codexHomeForSession?.(sessionId);
      const identity = JSON.stringify([home ?? "", nativeId]);
      const path =
        paths.get(identity) ??
        (options.reader
          ? await options.reader.call("find_codex_rollout_path", { nativeId, codexHome: home })
          : findCodexSessionFileById(nativeId, home));
      if (!path) return;
      paths.set(identity, path);
      const key = `${sessionId}:${path}`;
      for await (const page of runtimeJsonlPages(options.reader, {
        path,
        cursor: options.cursors.get(key) ?? 0,
        sessionId,
      })) {
        for (const { entry, source } of page.records) {
          if (!entry) continue; // Malformed native records cannot acquire authority.
          await options.onEntry(sessionId, entry, `${key}:${source.inode}:${source.offset}`);
        }
        // Canonical commits precede the durable offset. Replays retain source IDs.
        if (page.result.linesRead) await options.cursors.persist(key, page.result.cursor);
      }
    })();
    passes.set(sessionId, pass);
    try {
      await pass;
    } finally {
      if (passes.get(sessionId) === pass) passes.delete(sessionId);
    }
  };
}
