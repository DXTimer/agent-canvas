import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataActions } from "./actions";
import { createCaptureStore } from "./capture-store";
import { createContentStore } from "./content-store";
import {
  createNotionConnector,
  readBoundedBody,
  readBoundedJsonResponse,
  type NotionTransport,
} from "./notion";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

test("searches paginated Notion pages and captures refreshed Markdown plus attachments", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-notion-"));
  temporaryDirectories.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "canvas-1",
    "Canvas",
    "2026-07-17T00:00:00.000Z",
    "2026-07-17T00:00:00.000Z",
  );
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "host-main",
    now: () => "2026-07-17T00:00:00.000Z",
  });
  const actions = createExternalDataActions({
    db,
    contentStore,
    hostId: "host-main",
    now: () => "2026-07-17T00:00:00.000Z",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
  });
  const connection = actions.createConnection({ kind: "notion", label: "Product workspace" });
  actions.bindConnectionCredential(connection.id, "notion-secret-token");
  let revision = 1;
  const pageId = "12345678-90ab-cdef-1234-567890abcdef";
  const transport: NotionTransport = {
    retrievePage: async (token, requestedPageId) => {
      expect(token).toBe("notion-secret-token");
      expect(requestedPageId).toBe(pageId);
      return {
        id: pageId,
        url: `https://www.notion.so/${pageId.replaceAll("-", "")}`,
        last_edited_time: `2026-07-17T00:00:0${revision}.000Z`,
        properties: {
          Name: {
            type: "title",
            title: [{ plain_text: "Provider architecture" }],
          },
          Files: {
            type: "files",
            files: [
              {
                type: "file",
                file: {
                  url: "https://files.example.com/private.png?X-Amz-Signature=metadata-secret",
                },
              },
            ],
          },
        },
      };
    },
    retrieveMarkdown: async () => ({
      id: pageId,
      markdown: `# Provider architecture\n\nRevision ${revision}\n<image src="https://files.example.com/diagram.png?signature=secret"/>`,
      truncated: false,
      unknown_block_ids: [],
    }),
    search: async (_token, input) => {
      if (input.pageSize === 1) return { results: [], has_more: false };
      expect(input).toEqual({ query: "provider", cursor: "cursor-1", pageSize: 25 });
      return {
        results: [
          {
            id: pageId,
            url: "https://www.notion.so/page",
            last_edited_time: "2026-07-17T00:00:01.000Z",
            properties: {
              Name: { type: "title", title: [{ plain_text: "Provider architecture" }] },
            },
          },
        ],
        has_more: true,
        next_cursor: "cursor-2",
      };
    },
    downloadAttachment: async (url, maxBytes) => {
      expect(url).toContain("signature=secret");
      expect(maxBytes).toBeGreaterThan(3);
      return {
        bytes: new Uint8Array([1, 2, 3]),
        mediaType: "image/png",
        fileName: "diagram.png",
      };
    },
  };
  const connector = createNotionConnector({
    getConnection: actions.getConnection,
    resolveCredential: actions.resolveConnectionCredential,
    captureStore: createCaptureStore({
      db,
      contentStore,
      now: () => "2026-07-17T00:00:00.000Z",
    }),
    localHostId: "host-main",
    transport,
  });

  const search = await connector.search({
    connectionId: connection.id,
    query: "provider",
    cursor: "cursor-1",
    pageSize: 25,
  });
  expect(search).toMatchObject({ hasMore: true, nextCursor: "cursor-2" });
  expect(search.items[0]).toMatchObject({ externalId: pageId, title: "Provider architecture" });
  expect(await connector.validateConnection(connection.id)).toMatchObject({ ok: true });
  expect(
    db.prepare("SELECT state FROM source_items WHERE external_id = ?").get(pageId),
  ).toMatchObject({ state: "metadata_only" });

  const first = await connector.capturePage({
    connectionId: connection.id,
    pageId,
    includeAttachments: true,
    canvasId: "canvas-1",
  });
  revision = 2;
  const second = await connector.capturePage({
    connectionId: connection.id,
    pageId: pageId.replaceAll("-", ""),
    includeAttachments: true,
    canvasId: "canvas-1",
  });

  expect(first.item.id).toBe(second.item.id);
  expect(second.item.state).toBe("ready_on_main");
  expect(first.revision.id).not.toBe(second.revision.id);
  expect(second.revision.contentManifest).toHaveLength(3);
  expect(second.revision).toMatchObject({
    trustLevel: "untrusted_external",
    sensitivity: "internal",
  });
  expect(second.revision.metadata).toMatchObject({
    provider: "notion",
    attachmentsCaptured: 1,
    truncated: false,
  });
  expect(JSON.stringify(second.revision.metadata)).not.toContain("signature=secret");
  const markdownBlob = second.blobs.find((blob) => blob.mediaType === "text/markdown");
  expect(await readFile(contentStore.blobPath(markdownBlob!.sha256), "utf8")).toContain(
    "Revision 2",
  );
  const metadataBlob = second.revision.contentManifest.find(
    (entry) => entry.fileName === "page-metadata.json",
  );
  const persistedMetadata = await readFile(contentStore.blobPath(metadataBlob!.blobSha256), "utf8");
  expect(persistedMetadata).not.toContain("metadata-secret");
  expect(persistedMetadata).toContain("https://files.example.com/private.png");
  expect(
    (db.prepare("SELECT count(*) AS count FROM source_revisions").get() as { count: number }).count,
  ).toBe(2);
  expect(
    (
      db
        .prepare("SELECT count(*) AS count FROM presentations WHERE canvas_id = 'canvas-1'")
        .get() as {
        count: number;
      }
    ).count,
  ).toBe(1);
});

test("stops reading attachment streams as soon as the byte cap is exceeded", async () => {
  let cancelled = false;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4));
        controller.enqueue(new Uint8Array(4));
      },
      cancel() {
        cancelled = true;
      },
    }),
  );

  await expect(readBoundedBody(response, 6)).rejects.toThrow("exceeds 6 bytes");
  expect(cancelled).toBe(true);
});

test("stops reading Notion JSON before parsing an oversized response", async () => {
  let cancelled = false;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"results":['));
        controller.enqueue(new Uint8Array(128));
      },
      cancel() {
        cancelled = true;
      },
    }),
  );

  await expect(readBoundedJsonResponse(response, 32)).rejects.toThrow("exceeds 32 bytes");
  expect(cancelled).toBe(true);
});

test("records attachment failures without preserving signed query strings", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-notion-failure-"));
  temporaryDirectories.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "host-main",
    now: () => "2026-07-17T00:00:00.000Z",
  });
  const actions = createExternalDataActions({
    db,
    contentStore,
    hostId: "host-main",
    now: () => "2026-07-17T00:00:00.000Z",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
  });
  const connection = actions.createConnection({ kind: "notion", label: "Notion" });
  actions.bindConnectionCredential(connection.id, "token");
  const pageId = "12345678-90ab-cdef-1234-567890abcdef";
  const connector = createNotionConnector({
    getConnection: actions.getConnection,
    resolveCredential: actions.resolveConnectionCredential,
    captureStore: createCaptureStore({ db, contentStore, now: () => "2026-07-17T00:00:00.000Z" }),
    localHostId: "host-main",
    transport: {
      retrievePage: async () => ({ id: pageId, properties: {} }),
      retrieveMarkdown: async () => ({
        id: pageId,
        markdown: '<file src="https://files.example.com/report.pdf?signature=must-not-persist"/>',
        truncated: false,
        unknown_block_ids: [],
      }),
      search: async () => ({ results: [], has_more: false }),
      downloadAttachment: async () => {
        throw new Error("download denied");
      },
    },
  });

  const captured = await connector.capturePage({
    connectionId: connection.id,
    pageId,
    includeAttachments: true,
  });

  expect(captured.revision.metadata.attachmentsCaptured).toBe(0);
  expect(captured.revision.metadata.attachmentFailures).toEqual([
    { url: "https://files.example.com/report.pdf", error: "download denied" },
  ]);
  expect(JSON.stringify(captured.revision.metadata)).not.toContain("must-not-persist");
});
