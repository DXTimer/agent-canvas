import { readFile } from "node:fs/promises";
import type {
  SearchCapturedSourceResult,
  SearchCapturedSourcesRequest,
} from "@agent-canvas/shared";
import type { DbClient } from "../db/worker/db-client";
import type { ExternalDataDatabase } from "./database";
import { sourceItemFromRow, sourceRevisionFromRow } from "./records";
import type { ReturnTypeOfContentStore } from "./types";

const MAX_INDEXED_BYTES_PER_REVISION = 4 * 1024 * 1024;

export function createSourceSearch({
  db,
  client,
  contentStore,
}: {
  db: ExternalDataDatabase;
  /** Index maintenance writes here; the reads below stay on `db`. */
  client: DbClient;
  contentStore: ReturnTypeOfContentStore;
}) {
  const indexRevision = async (itemId: string, revisionId: string) => {
    const itemRow = db.prepare("SELECT * FROM source_items WHERE id = ?").get(itemId) as
      | Record<string, unknown>
      | undefined;
    const revisionRow = db
      .prepare("SELECT * FROM source_revisions WHERE id = ?")
      .get(revisionId) as Record<string, unknown> | undefined;
    if (!itemRow || !revisionRow) return;
    const item = sourceItemFromRow(itemRow);
    const revision = sourceRevisionFromRow(revisionRow);
    const body: string[] = [];
    let indexedBytes = 0;
    for (const entry of revision.contentManifest) {
      if (!isTextual(entry.mediaType) || indexedBytes >= MAX_INDEXED_BYTES_PER_REVISION) continue;
      if (!(await contentStore.verify(entry.blobSha256))) continue;
      const remaining = MAX_INDEXED_BYTES_PER_REVISION - indexedBytes;
      const bytes = await readFile(contentStore.blobPath(entry.blobSha256));
      const selected = bytes.subarray(0, remaining);
      body.push(new TextDecoder("utf-8", { fatal: false }).decode(selected));
      indexedBytes += selected.byteLength;
    }
    const metadata = searchableMetadata(revision.metadata);
    // The delete and insert travel together; the operation holds the
    // transaction the call site used to open by hand.
    await client.call("replace_source_search_entry", {
      itemId,
      revisionId,
      title: item.title,
      body: body.join("\n\n"),
      metadata,
    });
  };

  const rebuild = async () => {
    const rows = db
      .prepare(
        "SELECT id, current_revision_id FROM source_items WHERE current_revision_id IS NOT NULL",
      )
      .all() as Array<{ id: string; current_revision_id: string }>;
    for (const row of rows) await indexRevision(row.id, row.current_revision_id);
    return { indexed: rows.length };
  };

  const search = (request: SearchCapturedSourcesRequest): SearchCapturedSourceResult[] => {
    const match = ftsMatch(request.query);
    const limit = request.limit ?? 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("Source search limit must be between 1 and 100.");
    }
    const rows = db
      .prepare(
        `
        SELECT source_search.source_item_id AS search_item_id,
          source_search.source_revision_id AS search_revision_id,
          snippet(source_search, 3, '<mark>', '</mark>', '…', 24) AS search_snippet,
          bm25(source_search, 6.0, 2.0, 1.0) AS search_rank
        FROM source_search
        JOIN source_items si ON si.id = source_search.source_item_id
        WHERE source_search MATCH ?
          AND si.state != 'deleted'
          AND (? IS NULL OR si.connection_id = ?)
        ORDER BY search_rank ASC
        LIMIT ?
      `,
      )
      .all(match, request.connectionId ?? null, request.connectionId ?? null, limit) as Array<
      Record<string, unknown>
    >;
    return rows.map((row) => {
      const item = db
        .prepare("SELECT * FROM source_items WHERE id = ?")
        .get(row.search_item_id) as Record<string, unknown>;
      const revision = db
        .prepare("SELECT * FROM source_revisions WHERE id = ?")
        .get(row.search_revision_id) as Record<string, unknown>;
      return {
        item: sourceItemFromRow(item),
        revision: sourceRevisionFromRow(revision),
        snippet: String(row.search_snippet ?? ""),
        rank: Number(row.search_rank ?? 0),
      };
    });
  };

  return { indexRevision, rebuild, search };
}

function isTextual(mediaType: string) {
  return (
    mediaType.startsWith("text/") ||
    mediaType === "application/json" ||
    mediaType === "application/x-ndjson" ||
    mediaType.endsWith("+json")
  );
}

function searchableMetadata(value: Record<string, unknown>) {
  return Object.entries(value)
    .filter(([, child]) => typeof child === "string" || typeof child === "number")
    .map(([key, child]) => `${key}: ${String(child).slice(0, 2_000)}`)
    .join("\n")
    .slice(0, 64 * 1024);
}

function ftsMatch(input: string) {
  const tokens = input
    .trim()
    .normalize("NFKC")
    .match(/[\p{L}\p{N}_-]+/gu)
    ?.slice(0, 20);
  if (!tokens?.length) throw new Error("Source search query is required.");
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" AND ");
}
