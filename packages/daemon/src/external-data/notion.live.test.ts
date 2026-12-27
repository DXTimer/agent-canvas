import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataActions } from "./actions";
import { createCaptureStore } from "./capture-store";
import { createContentStore } from "./content-store";
import { createNotionConnector } from "./notion";

const liveTest =
  process.env.AGENT_CANVAS_NOTION_TOKEN && process.env.AGENT_CANVAS_NOTION_PAGE_ID
    ? test
    : test.skip;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

liveTest("captures a page through the actual Notion REST API", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-notion-live-"));
  temporaryDirectories.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "host-live",
    now: () => new Date().toISOString(),
  });
  const actions = createExternalDataActions({
    db,
    contentStore,
    hostId: "host-live",
    now: () => new Date().toISOString(),
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
  });
  const connection = actions.createConnection({ kind: "notion", label: "Live Notion" });
  actions.bindConnectionCredential(connection.id, process.env.AGENT_CANVAS_NOTION_TOKEN!);
  const connector = createNotionConnector({
    getConnection: actions.getConnection,
    resolveCredential: actions.resolveConnectionCredential,
    captureStore: createCaptureStore({ db, contentStore, now: () => new Date().toISOString() }),
    localHostId: "host-live",
  });

  const captured = await connector.capturePage({
    connectionId: connection.id,
    pageId: process.env.AGENT_CANVAS_NOTION_PAGE_ID!,
  });
  const markdownBlob = captured.blobs.find((blob) => blob.mediaType === "text/markdown");

  expect(markdownBlob).toBeDefined();
  expect((await readFile(contentStore.blobPath(markdownBlob!.sha256))).byteLength).toBeGreaterThan(
    0,
  );
  expect(captured.revision.metadata).toMatchObject({ provider: "notion" });
});
