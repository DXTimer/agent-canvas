import { Database } from "bun:sqlite";
import { describe, expect, mock, test } from "bun:test";
import type { HostRecord, SessionRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createSessionSearchActions } from "./search-actions";
import { insertSession } from "./store";

const AT = "2026-08-21T08:00:00.000Z";

function host(id: string, address: string): HostRecord {
  return {
    id,
    name: id,
    address,
    daemonVersion: "test",
    capabilities: [],
    lastSeen: AT,
    status: "online",
    reachableVia: "tailscale",
    pairing: {
      state: "paired",
      lastSeen: AT,
      address,
      readOnly: false,
    },
  };
}

function session(
  overrides: Partial<SessionRecord> & { id: string; hostId: string },
): SessionRecord {
  return {
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "finished",
    title: "OAuth review",
    prompt: "Inspect the provider",
    createdAt: "2026-08-06T00:00:00.000Z",
    updatedAt: "2026-08-06T00:00:00.000Z",
    ...overrides,
  } satisfies SessionRecord;
}

function setup() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  return db;
}

describe("createSessionSearchActions", () => {
  test("merges local and multiple remote hosts' results", async () => {
    const db = setup();
    insertSession(
      db,
      session({ id: "local-1", hostId: "local", updatedAt: "2026-08-06T00:03:00.000Z" }),
    );
    const hostA = host("a", "http://a");
    const hostB = host("b", "http://b");

    const fetchSignedJson = mock(async (target: HostRecord) => {
      if (target.id === "a") {
        return {
          sessions: [
            session({ id: "remote-a-1", hostId: "a", updatedAt: "2026-08-06T00:02:00.000Z" }),
          ],
          matches: [
            { sessionId: "remote-a-1", hostId: "a", field: "title" as const, snippet: "OAuth" },
          ],
          partial: false,
          failures: [],
        };
      }
      throw new Error("connect ECONNREFUSED");
    });
    const markHostFetchFailed = mock((_h: HostRecord) => undefined);

    const { searchSessions } = createSessionSearchActions({
      db,
      localHostId: "local",
      pairedRemoteHosts: () => [hostA, hostB],
      fetchSignedJson: fetchSignedJson as never,
      markHostFetchFailed,
    });

    const result = await searchSessions({ query: "oauth" });

    expect(result.sessions.map((s) => s.id).sort()).toEqual(["local-1", "remote-a-1"]);
    expect(result.matches.some((m) => m.sessionId === "remote-a-1")).toBe(true);
    expect(result.partial).toBe(true);
    expect(result.failures).toEqual([
      { hostId: "b", address: "http://b", message: "connect ECONNREFUSED" },
    ]);
    expect(markHostFetchFailed).toHaveBeenCalledTimes(1);
    expect(markHostFetchFailed.mock.calls[0]?.[0]?.id).toBe("b");
  });

  test("dedupes sessions reported by more than one host by placement, and sorts stably by recency", async () => {
    const db = setup();
    insertSession(
      db,
      session({ id: "dup-1", hostId: "local", updatedAt: "2026-08-06T00:01:00.000Z" }),
    );
    insertSession(
      db,
      session({ id: "newer", hostId: "local", updatedAt: "2026-08-06T00:05:00.000Z" }),
    );
    const hostA = host("a", "http://a");

    const fetchSignedJson = mock(async () => ({
      // Same session id reported again from a remote host with a stale, non-authoritative
      // placement claim (owner is still "local") — reconcileSessionPlacements must collapse
      // this to a single entry rather than duplicating it.
      sessions: [
        session({
          id: "dup-1",
          hostId: "a",
          placement: { ownerHostId: "local", epoch: 0 },
          updatedAt: "2026-08-06T00:01:00.000Z",
        }),
        session({ id: "older", hostId: "a", updatedAt: "2026-08-06T00:00:00.000Z" }),
      ],
      matches: [],
      partial: false,
      failures: [],
    }));

    const { searchSessions } = createSessionSearchActions({
      db,
      localHostId: "local",
      pairedRemoteHosts: () => [hostA],
      fetchSignedJson: fetchSignedJson as never,
      markHostFetchFailed: () => undefined,
    });

    const result = await searchSessions({ query: "oauth" });

    // "dup-1" appears once even though both the local db and host "a" reported it.
    expect(result.sessions.filter((s) => s.id === "dup-1")).toHaveLength(1);
    // Stable recency ordering across merged hosts: newest first.
    expect(result.sessions.map((s) => s.id)).toEqual(["newer", "dup-1", "older"]);
    expect(result.partial).toBe(false);
    expect(result.failures).toEqual([]);
  });

  test("localOnly short-circuits before any fleet fan-out", async () => {
    const db = setup();
    insertSession(db, session({ id: "local-1", hostId: "local" }));
    const fetchSignedJson = mock(async () => {
      throw new Error("should not be called");
    });

    const { searchSessions } = createSessionSearchActions({
      db,
      localHostId: "local",
      pairedRemoteHosts: () => [host("a", "http://a")],
      fetchSignedJson: fetchSignedJson as never,
      markHostFetchFailed: () => undefined,
    });

    const result = await searchSessions({ query: "oauth", localOnly: true });

    expect(result.sessions.map((s) => s.id)).toEqual(["local-1"]);
    expect(fetchSignedJson).not.toHaveBeenCalled();
  });

  test("scoping to a single hostId only fans out to that host", async () => {
    const db = setup();
    const hostA = host("a", "http://a");
    const hostB = host("b", "http://b");
    const calledHosts: string[] = [];

    const fetchSignedJson = mock(async (target: HostRecord) => {
      calledHosts.push(target.id);
      return {
        sessions: [session({ id: `remote-${target.id}`, hostId: target.id })],
        matches: [],
        partial: false,
        failures: [],
      };
    });

    const { searchSessions } = createSessionSearchActions({
      db,
      localHostId: "local",
      pairedRemoteHosts: () => [hostA, hostB],
      fetchSignedJson: fetchSignedJson as never,
      markHostFetchFailed: () => undefined,
    });

    const result = await searchSessions({ query: "oauth", hostId: "a" });

    expect(calledHosts).toEqual(["a"]);
    expect(result.sessions.map((s) => s.id)).toEqual(["remote-a"]);
  });
});
