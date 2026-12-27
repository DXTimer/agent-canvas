import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { HostRecord, SessionPage, SessionRecord } from "@agent-canvas/shared";
import type { IncomingMessage, ServerResponse } from "node:http";
import { initializeDaemonDatabase } from "../db/schema";
import { insertSession, listSessionPage } from "./store";
import { fleetSessionPage, sessionPageSearchParams } from "./fleet-page";
import { handleSessionHttpRoute } from "./http-routes";

const record = (
  id: string,
  updatedAt = "2026-10-03T00:00:00Z",
  hostId = "local",
): SessionRecord => ({
  id,
  hostId,
  placement: { ownerHostId: hostId, epoch: 1 },
  contextId: "context",
  runtimeAdapter: "codex-cli",
  status: "stopped",
  title: id,
  prompt: "",
  createdAt: updatedAt,
  updatedAt,
});
const page = (sessions: SessionRecord[]): SessionPage => ({
  sessions,
  partial: false,
  failures: [],
});

test("SQLite lookup restores old records outside recent history and binds unusual IDs safely", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    for (let i = 0; i < 210; i++) insertSession(db, record(`recent-${i}`));
    insertSession(db, record("old,quoted'", "2026-01-01T00:00:00Z"));
    expect(listSessionPage(db, { limit: 200 }).sessions.some((s) => s.id === "old,quoted'")).toBe(
      false,
    );
    expect(
      listSessionPage(db, { sessionIds: ["old,quoted'", "missing"], limit: 6 }).sessions.map(
        (s) => s.id,
      ),
    ).toEqual(["old,quoted'"]);
    expect(() => listSessionPage(db, { sessionIds: [] })).toThrow("sessionIds");
    expect(
      listSessionPage(db, {
        sessionIds: Array.from({ length: 200 }, (_, i) => `recent-${i}`),
        limit: 200,
      }).sessions,
    ).toHaveLength(200);
    expect(() => listSessionPage(db, { sessionIds: Array(201).fill("old") })).toThrow("sessionIds");
  } finally {
    db.close();
  }
});

test("session-page HTTP boundary decodes JSON identity filters and rejects malformed or oversized input", async () => {
  let received: unknown;
  let body = "";
  const actions = {
    listSessionPage: (query: unknown) => {
      received = query;
      return page([]);
    },
  } as unknown as Parameters<typeof handleSessionHttpRoute>[0]["actions"];
  const request = { method: "GET" } as IncomingMessage;
  const response = {
    writeHead() {
      return this;
    },
    end(value: string) {
      body = value;
    },
  } as unknown as ServerResponse;
  const url = new URL("http://localhost/api/sessions/page?scope=local&limit=6");
  url.searchParams.set("sessionIds", JSON.stringify(["a,b", "c"]));
  await handleSessionHttpRoute({ request, response, actions, url });
  expect(received).toMatchObject({ sessionIds: ["a,b", "c"], limit: 6 });
  expect(JSON.parse(body).sessions).toEqual([]);
  for (const value of ["{broken", "[]", '[""]', "[1]", JSON.stringify(Array(201).fill("a"))]) {
    url.searchParams.set("sessionIds", value);
    await expect(handleSessionHttpRoute({ request, response, actions, url })).rejects.toThrow(
      "sessionIds",
    );
  }
});

test("signed remote page parameters preserve the bounded filter and fleet merge rejects unrequested rows", async () => {
  const query = { sessionIds: ["a,b", "remote"], limit: 6 };
  const params = sessionPageSearchParams(query);
  expect(JSON.parse(params.get("sessionIds")!)).toEqual(query.sessionIds);
  expect(params.get("scope")).toBe("local");
  const result = await fleetSessionPage({
    local: page([record("a,b"), record("unrelated")]),
    query,
    remoteHosts: [{ id: "remote-host" } as HostRecord],
    fetchRemotePage: async () =>
      page([record("remote", undefined, "remote-host"), record("other", undefined, "remote-host")]),
    markHostFetchFailed() {},
  });
  expect(result.sessions.map((s) => s.id).sort()).toEqual(["a,b", "remote"]);
  const partial = await fleetSessionPage({
    local: page([record("a,b")]),
    query,
    remoteHosts: [{ id: "offline" } as HostRecord],
    fetchRemotePage: async () => {
      throw Error("offline");
    },
    markHostFetchFailed() {},
  });
  expect(partial.partial).toBe(true);
  expect(partial.sessions.map((s) => s.id)).toEqual(["a,b"]);
});
