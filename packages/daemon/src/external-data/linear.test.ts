import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataActions } from "./actions";
import { createCaptureStore } from "./capture-store";
import { createContentStore } from "./content-store";
import { createLinearConnector, type LinearTransport } from "./linear";

test("discovers paginated Linear issues and captures immutable issue and attachment provenance", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-linear-"));
  try {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
      "canvas-1",
      "Canvas",
      "2026-07-17T00:00:00.000Z",
      "2026-07-17T00:00:00.000Z",
    );
    let tick = 0;
    const now = () => `2026-07-17T00:00:${String(tick++).padStart(2, "0")}.000Z`;
    const contentStore = createContentStore({
      db,
      rootDir: join(root, "content"),
      locationId: "main-host",
      now,
    });
    const actions = createExternalDataActions({
      db,
      contentStore,
      hostId: "main-host",
      now,
      assertLocalWritable: () => undefined,
      assertLocalPathApproved: () => undefined,
    });
    const connection = actions.createConnection({ kind: "linear", label: "Linear" });
    actions.bindConnectionCredential(connection.id, "linear-secret");
    let revision = 1;
    const transport: LinearTransport = {
      discoverIssues: async (credential, request) => {
        expect(credential).toBe("linear-secret");
        expect(request).toMatchObject({ query: "canvas", pageSize: 25 });
        return {
          nodes: [
            {
              id: "issue-1",
              identifier: "CAN-1",
              title: "Canvas context",
              url: "https://linear.app/acme/issue/CAN-1?token=removed",
              updatedAt: "2026-07-17T00:00:00.000Z",
            },
          ],
          pageInfo: { hasNextPage: true, endCursor: "next" },
        };
      },
      retrieveIssue: async () => ({
        id: "issue-1",
        identifier: "CAN-1",
        title: "Canvas context",
        description: `Revision ${revision}`,
        url: "https://linear.app/acme/issue/CAN-1?secret=removed",
        createdAt: "2026-07-16T00:00:00.000Z",
        updatedAt: `2026-07-17T00:00:0${revision}.000Z`,
        priority: 2,
        team: { id: "team-1", key: "CAN", name: "Canvas" },
        state: { id: "state-1", name: "In Progress", type: "started" },
        labels: { nodes: [{ id: "label-1", name: "integration" }] },
        attachments: {
          nodes: [
            {
              id: "attachment-1",
              title: "Trace",
              url: "https://example.com/trace?signature=removed",
              updatedAt: "2026-07-17T00:00:00.000Z",
            },
          ],
        },
      }),
      viewer: async () => ({ id: "viewer-1" }),
    };
    const captureStore = createCaptureStore({ db, contentStore, now });
    const connector = createLinearConnector({
      getConnection: actions.getConnection,
      resolveCredential: actions.resolveConnectionCredential,
      captureStore,
      localHostId: "main-host",
      transport,
    });

    const discovered = await connector.search({
      connectionId: connection.id,
      query: "canvas",
      pageSize: 25,
    });
    expect(discovered).toMatchObject({ hasMore: true, nextCursor: "next" });
    expect(actions.getSourceItem(discovered.items[0].externalId)).toBeUndefined();
    expect(actions.listSourceItems(connection.id)[0].state).toBe("metadata_only");

    const first = await connector.captureIssue({
      connectionId: connection.id,
      issueId: "issue-1",
      canvasId: "canvas-1",
    });
    revision = 2;
    const second = await connector.captureIssue({
      connectionId: connection.id,
      issueId: "issue-1",
      canvasId: "canvas-1",
    });
    expect(first.item.id).toBe(second.item.id);
    expect(first.revision.id).not.toBe(second.revision.id);
    expect(second.item.title).toBe("CAN-1 Canvas context");
    expect(second.revision.metadata).toMatchObject({
      provider: "linear",
      attachmentCount: 1,
    });
    const attachments = actions
      .listSourceItems(connection.id)
      .filter((item) => item.kind === "linear-attachment");
    expect(attachments).toHaveLength(1);
    expect(attachments[0].externalUrl).toBe("https://example.com/trace");
    expect(await connector.validateConnection(connection.id)).toMatchObject({ ok: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
