import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataActions } from "./actions";
import { createCaptureStore } from "./capture-store";
import { createContentStore } from "./content-store";
import { createLinearConnector } from "./linear";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const linearCredential = process.env.AGENT_CANVAS_LINEAR_TOKEN;

test.skipIf(!linearCredential)(
  "validates and discovers against the actual Linear GraphQL API",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-canvas-linear-live-"));
    try {
      const db = new Database(":memory:");
      initializeDaemonDatabase(db);
      const now = () => new Date().toISOString();
      const contentStore = createContentStore({
        db,
        rootDir: join(root, "content"),
        locationId: "live-host",
        now,
      });
      const actions = createExternalDataActions({
        db,
        contentStore,
        hostId: "live-host",
        now,
        assertLocalWritable: () => undefined,
        assertLocalPathApproved: () => undefined,
      });
      const connection = actions.createConnection({
        kind: "linear",
        label: "Live Linear",
        config: { authMode: process.env.AGENT_CANVAS_LINEAR_AUTH_MODE ?? "api_key" },
      });
      actions.bindConnectionCredential(connection.id, linearCredential!);
      const connector = createLinearConnector({
        getConnection: actions.getConnection,
        resolveCredential: actions.resolveConnectionCredential,
        captureStore: createCaptureStore({ db, contentStore, now }),
        localHostId: "live-host",
      });
      expect(await connector.validateConnection(connection.id)).toMatchObject({ ok: true });
      const result = await connector.search({ connectionId: connection.id, pageSize: 1 });
      expect(result.items.length).toBeLessThanOrEqual(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
