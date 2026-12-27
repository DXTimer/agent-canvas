import { afterAll, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataActions } from "./actions";
import { createBetterStackUptimeConnector } from "./better-stack-uptime";
import { createCaptureStore } from "./capture-store";
import { createContentStore } from "./content-store";

const enabled = process.env.AGENT_CANVAS_BETTER_STACK_UPTIME_LIVE === "1";
const token = process.env.AGENT_CANVAS_BETTER_STACK_UPTIME_TOKEN;
const teamName = process.env.AGENT_CANVAS_BETTER_STACK_UPTIME_TEAM_NAME;
let root: string | undefined;

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

test.skipIf(!enabled || !token || !teamName)(
  "lists and captures an actual team-scoped Better Stack Uptime page",
  async () => {
    root = await mkdtemp(join(tmpdir(), "agent-canvas-better-stack-uptime-live-"));
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const now = () => new Date().toISOString();
    const contentStore = createContentStore({
      db,
      rootDir: join(root!, "content"),
      locationId: "main",
      now,
    });
    const actions = createExternalDataActions({
      db,
      contentStore,
      hostId: "main",
      now,
      assertLocalWritable: () => undefined,
      assertLocalPathApproved: () => undefined,
    });
    const connection = actions.createConnection({
      kind: "better-stack",
      label: `${teamName} uptime live acceptance`,
      config: {
        accessMode: "uptime",
        apiBaseUrl: "https://uptime.betterstack.com",
        teamName,
      },
    });
    actions.bindConnectionCredential(connection.id, token!);
    const connector = createBetterStackUptimeConnector({
      getConnection: actions.getConnection,
      resolveCredential: actions.resolveConnectionCredential,
      captureStore: createCaptureStore({ db, contentStore, now }),
      localHostId: "main",
    });

    const listed = await connector.list({
      connectionId: connection.id,
      resource: "monitors",
      page: 1,
    });
    const captured = await connector.capture({
      connectionId: connection.id,
      resource: "monitors",
      page: 1,
      title: `${teamName} monitor inventory`,
    });
    const artifacts = await Promise.all(
      captured.revision.contentManifest.map((entry) =>
        readFile(contentStore.blobPath(entry.blobSha256), "utf8"),
      ),
    );

    expect(listed.page).toBe(1);
    expect(captured.revision.metadata).toMatchObject({
      provider: "better-stack",
      capability: "uptime",
      teamName,
      resource: "monitors",
    });
    expect(captured.revision.contentManifest).toHaveLength(2);
    expect(JSON.stringify([listed, captured, artifacts])).not.toContain(token!);
  },
  30_000,
);
