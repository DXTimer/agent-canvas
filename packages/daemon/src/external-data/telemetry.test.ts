import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataActions } from "./actions";
import { createCaptureStore } from "./capture-store";
import { createContentStore } from "./content-store";
import {
  assertReadOnlyTelemetryQuery,
  createTelemetryConnectors,
  readBoundedResponse,
} from "./telemetry";

const roots: string[] = [];
afterEach(async () =>
  Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))),
);

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-telemetry-"));
  roots.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "main",
    now: () => "2026-07-17T00:00:00.000Z",
  });
  const actions = createExternalDataActions({
    db,
    contentStore,
    hostId: "main",
    now: () => "2026-07-17T00:00:00.000Z",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
  });
  return {
    db,
    actions,
    captureStore: createCaptureStore({ db, contentStore, now: () => "2026-07-17T00:00:00.000Z" }),
  };
}

test("captures bounded PostHog and Better Stack snapshots without persisting queries", async () => {
  const { db, actions, captureStore } = await setup();
  const posthog = actions.createConnection({
    kind: "posthog",
    label: "PostHog",
    config: { baseUrl: "https://us.posthog.com", projectId: "42" },
  });
  const betterStack = actions.createConnection({
    kind: "better-stack",
    label: "Better Stack",
    config: { endpoint: "https://example-connect.betterstackdata.com", username: "u1" },
  });
  actions.bindConnectionCredential(posthog.id, "phx-secret");
  actions.bindConnectionCredential(betterStack.id, "better-secret");
  const calls: string[] = [];
  const connectors = createTelemetryConnectors({
    getConnection: actions.getConnection,
    resolveCredential: actions.resolveConnectionCredential,
    captureStore,
    localHostId: "main",
    runPostHog: async (_connection, credential, query, options) => {
      expect(credential).toBe("phx-secret");
      calls.push(query);
      if (query.includes("agent_canvas_health")) {
        expect(options.rowLimit).toBe(1);
        return { columns: ["value"], rows: [[1]] };
      }
      expect(options.rowLimit).toBe(3);
      return {
        columns: ["event", "count"],
        rows: [
          ["signup", 4],
          ["purchase", 2],
          ["extra", 1],
        ],
      };
    },
    runBetterStack: async (_connection, credential, query) => {
      expect(credential).toBe("better-secret");
      calls.push(query);
      if (query.includes("agent_canvas_health")) return { columns: ["value"], rows: [[1]] };
      return {
        columns: ["dt", "message"],
        rows: [
          ["2026-07-17", "=unsafe"],
          ["2026-07-16", "ok"],
        ],
      };
    },
  });
  const first = await connectors.capturePostHog({
    connectionId: posthog.id,
    title: "Events",
    query: "SELECT event, count() FROM events GROUP BY event",
    rowLimit: 2,
  });
  const second = await connectors.captureBetterStack({
    connectionId: betterStack.id,
    title: "Errors",
    query: "SELECT dt, raw FROM remote(t1_logs)",
    rowLimit: 10,
    timeRange: {
      from: "2026-07-16T00:00:00.000Z",
      to: "2026-07-17T00:00:00.000Z",
    },
  });
  expect(first.revision.metadata).toMatchObject({
    provider: "posthog",
    rowCount: 2,
    truncated: true,
  });
  expect(second.revision.metadata).toMatchObject({ provider: "better-stack", rowCount: 2 });
  expect(await connectors.validateConnection(posthog.id)).toMatchObject({ ok: true });
  expect(await connectors.validateConnection(betterStack.id)).toMatchObject({ ok: true });
  expect(JSON.stringify([first.revision.metadata, second.revision.metadata])).not.toContain(
    "phx-secret",
  );
  expect(db.prepare("SELECT count(*) AS count FROM source_revisions").get()).toMatchObject({
    count: 2,
  });
  await expect(
    connectors.captureBetterStack({
      connectionId: betterStack.id,
      title: "Missing window",
      query: "SELECT 1",
      timeRange: undefined as unknown as { from: string; to: string },
    }),
  ).rejects.toThrow("explicit time range");
  const providerResident = await connectors.captureBetterStack({
    connectionId: betterStack.id,
    title: "Provider resident logs",
    query: "SELECT dt, raw FROM remote(t1_logs)",
    copyMode: "source_only",
    timeRange: {
      from: "2026-07-16T00:00:00.000Z",
      to: "2026-07-17T00:00:00.000Z",
    },
  });
  expect(providerResident.item.state).toBe("source_available");
  expect(providerResident.revision.contentManifest).toEqual([]);
  expect(calls).toHaveLength(4);
});

test("rejects mutations and stops oversized provider streams", async () => {
  expect(() => assertReadOnlyTelemetryQuery("DELETE FROM events", "PostHog")).toThrow(
    "SELECT or WITH",
  );
  expect(() => assertReadOnlyTelemetryQuery("SELECT 1; SELECT 2", "PostHog")).toThrow(
    "exactly one",
  );
  expect(() =>
    assertReadOnlyTelemetryQuery("SELECT * INTO OUTFILE '/tmp/x' FROM events", "Better Stack"),
  ).toThrow("cannot mutate");
  let cancelled = false;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(5));
        controller.enqueue(new Uint8Array(5));
      },
      cancel() {
        cancelled = true;
      },
    }),
  );
  await expect(readBoundedResponse(response, 8)).rejects.toThrow("exceeds 8 bytes");
  expect(cancelled).toBe(true);
});
