import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataActions } from "./actions";
import {
  createBetterStackUptimeConnector,
  createBetterStackUptimeTransport,
  normalizeBetterStackUptimeInput,
} from "./better-stack-uptime";
import { createCaptureStore } from "./capture-store";
import { createContentStore } from "./content-store";

const roots: string[] = [];
const originalFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-better-stack-uptime-"));
  roots.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const now = () => "2026-07-18T00:00:00.000Z";
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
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
  return {
    db,
    actions,
    captureStore: createCaptureStore({ db, contentStore, now }),
    contentStore,
  };
}

test("lists and captures team-bound Uptime resources without persisting the token", async () => {
  const { db, actions, captureStore, contentStore } = await setup();
  const connection = actions.createConnection({
    kind: "better-stack",
    label: "Product uptime",
    config: {
      accessMode: "uptime",
      apiBaseUrl: "https://uptime.betterstack.com",
      teamName: "Product",
    },
  });
  actions.bindConnectionCredential(connection.id, "uptime-secret-token");
  const calls: unknown[][] = [];
  const connector = createBetterStackUptimeConnector({
    getConnection: actions.getConnection,
    resolveCredential: actions.resolveConnectionCredential,
    captureStore,
    localHostId: "main",
    transport: {
      list: async (...args) => {
        calls.push(args);
        return {
          page: 1,
          items: [
            {
              id: "25",
              type: "incident",
              attributes: {
                name: "Checkout unavailable",
                cause: "Status 503",
                status: "Started",
                started_at: "2026-07-17T12:00:00.000Z",
                team_name: "Product",
              },
            },
          ],
        };
      },
    },
  });

  const listed = await connector.list({
    connectionId: connection.id,
    resource: "incidents",
    page: 1,
    from: "2026-07-01",
    to: "2026-07-18",
  });
  expect(listed).toMatchObject({
    page: 1,
    hasMore: false,
    items: [{ externalId: "incidents:25", title: "Checkout unavailable" }],
  });
  const captured = await connector.capture({
    connectionId: connection.id,
    resource: "incidents",
    from: "2026-07-01",
    to: "2026-07-18",
    title: "July incidents",
  });
  expect(captured.revision.metadata).toMatchObject({
    provider: "better-stack",
    capability: "uptime",
    teamName: "Product",
    resource: "incidents",
    itemCount: 1,
  });
  const representations = await Promise.all(
    captured.revision.contentManifest.map((entry) =>
      readFile(contentStore.blobPath(entry.blobSha256), "utf8"),
    ),
  );
  expect(JSON.stringify([listed, captured, representations])).not.toContain("uptime-secret-token");
  expect(calls[0]?.slice(0, 2)).toEqual(["uptime-secret-token", "Product"]);
  expect(await connector.validateConnection(connection.id)).toMatchObject({ ok: true });
  expect(db.prepare("SELECT count(*) AS count FROM source_revisions").get()).toEqual({ count: 1 });
});

test("official transport pins endpoint/team and strips provider payload secrets", async () => {
  const requested: URL[] = [];
  const requestOptions: RequestInit[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requested.push(new URL(input instanceof Request ? input.url : input));
    requestOptions.push(init ?? {});
    return Response.json({
      data: [
        {
          id: "7",
          type: "monitor",
          attributes: {
            pronounceable_name: "Checkout",
            url: "https://monitor-user:monitor-password@checkout.example/health?api_key=url-secret#private-fragment",
            monitor_type: "keyword",
            status: "up",
            team_name: "Product",
            request_headers: [{ name: "Authorization", value: "Bearer upstream-secret" }],
            request_body: "private-body",
            required_keyword: "private-keyword",
            environment_variables: { SECRET: "hidden" },
            updated_at: "2026-07-18T00:00:00.000Z",
          },
        },
      ],
      pagination: { next: "https://uptime.betterstack.com/api/v2/monitors?page=2" },
    });
  }) as typeof fetch;

  const result = await createBetterStackUptimeTransport().list("team-token", "Product", {
    resource: "monitors",
    page: 1,
  });

  expect(requested[0]?.origin).toBe("https://uptime.betterstack.com");
  expect(requested[0]?.searchParams.get("team_name")).toBe("Product");
  expect(requestOptions[0]).toMatchObject({
    redirect: "error",
    headers: { authorization: "Bearer team-token" },
  });
  expect(result).toMatchObject({ page: 1, nextPage: 2 });
  expect(JSON.stringify(result)).not.toMatch(
    /upstream-secret|private-body|private-keyword|environment_variables|request_headers|monitor-user|monitor-password|url-secret|private-fragment/,
  );
  expect(result.items[0]?.attributes.url).toBe("https://checkout.example/health");
  expect(requested[0]?.toString()).not.toContain("team-token");
});

test("rejects cross-team data, unsafe pagination, and unbounded incident captures", async () => {
  expect(() => normalizeBetterStackUptimeInput({ resource: "incidents", page: 1 }, true)).toThrow(
    "explicit from/to",
  );
  expect(() =>
    normalizeBetterStackUptimeInput(
      { resource: "incidents", from: "2026-01-01", to: "2026-03-01" },
      true,
    ),
  ).toThrow("at most 31 days");

  globalThis.fetch = (async () =>
    Response.json({
      data: [
        {
          id: "7",
          type: "monitor",
          attributes: { pronounceable_name: "Other", team_name: "Another team" },
        },
      ],
      pagination: { next: null },
    })) as unknown as typeof fetch;
  await expect(
    createBetterStackUptimeTransport().list("team-token", "Product", {
      resource: "monitors",
    }),
  ).rejects.toThrow("outside the configured team");

  globalThis.fetch = (async () =>
    Response.json({
      data: [],
      pagination: { next: "https://attacker.example/api/v2/monitors?page=2" },
    })) as unknown as typeof fetch;
  await expect(
    createBetterStackUptimeTransport().list("team-token", "Product", {
      resource: "monitors",
    }),
  ).rejects.toThrow("escaped the official endpoint");
});
