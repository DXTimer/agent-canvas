import { expect, test } from "bun:test";
import type {
  HostRecord,
  NormalizedEventRecord,
  SessionRecord,
  SessionUsageRecord,
} from "@agent-canvas/shared";
import { fleetEventRecords, fleetSessionRecords, fleetUsageRecords } from "./fleet-records";

const AT = "2026-08-21T08:00:00.000Z";

function host(id: string): HostRecord {
  const address = `http://${id}`;
  return {
    id,
    name: id,
    address,
    daemonVersion: "test",
    capabilities: [],
    lastSeen: AT,
    status: "online",
    reachableVia: "tailscale",
    pairing: { state: "paired", lastSeen: AT, address, readOnly: false },
  };
}

function session(
  id: string,
  hostId: string,
  createdAt: string,
  placement?: SessionRecord["placement"],
): SessionRecord {
  return {
    id,
    hostId,
    placement,
    contextId: `context-${hostId}`,
    runtimeAdapter: "claude-code",
    status: "running",
    title: id,
    prompt: "",
    createdAt,
    updatedAt: createdAt,
  };
}

function event(id: string, timestamp: string): NormalizedEventRecord {
  return {
    id,
    sessionId: "session-1",
    type: "progress",
    level: "info",
    timestamp,
    summary: id,
  };
}

function usage(id: string, timestamp: string): SessionUsageRecord {
  return {
    id,
    sessionId: "session-1",
    hostId: "host-a",
    runtimeAdapter: "claude-code",
    source: "claude-code-result",
    scope: "turn",
    timestamp,
    inputTokens: 1,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 1,
    reasoningOutputTokens: 0,
    totalTokens: 2,
  };
}

// --- fleetSessionRecords ------------------------------------------------

test("fleetSessionRecords merges remote sessions and sorts them newest-first", async () => {
  const local = [session("local-1", "host-local", "2026-08-21T00:00:00.000Z")];
  const remoteA = session("remote-a", "host-a", "2026-08-22T00:00:00.000Z");
  const remoteB = session("remote-b", "host-b", "2026-08-20T00:00:00.000Z");

  const result = await fleetSessionRecords({
    localSessions: local,
    remoteHosts: [host("host-a"), host("host-b")],
    fetchSignedJson: (async (target: HostRecord) =>
      target.id === "host-a" ? [remoteA] : [remoteB]) as never,
    markHostFetchFailed: () => undefined,
  });

  expect(result.records.map((item) => item.id)).toEqual(["remote-a", "local-1", "remote-b"]);
  expect(result.partial).toBe(false);
  expect(result.failures).toEqual([]);
});

test("fleetSessionRecords drops remote sessions that the reporting host does not own", async () => {
  // Nuance under test (risk row 5): the per-host ownership filter is
  // `session.hostId === host.id && placement.ownerHostId === host.id`.
  const foreignHostId = session("foreign-host-id", "host-b", "2026-08-22T00:00:00.000Z");
  const foreignOwner = session("foreign-owner", "host-a", "2026-08-22T00:00:00.000Z", {
    ownerHostId: "host-b",
    epoch: 3,
  });
  const conflicted = session("conflicted", "host-a", "2026-08-22T00:00:00.000Z", {
    ownerHostId: "host-a",
    epoch: 3,
    conflictingOwnerHostIds: ["host-b"],
  });
  const owned = session("owned", "host-a", "2026-08-19T00:00:00.000Z", {
    ownerHostId: "host-a",
    epoch: 1,
  });

  const result = await fleetSessionRecords({
    localSessions: [],
    remoteHosts: [host("host-a")],
    fetchSignedJson: (async () => [foreignHostId, foreignOwner, conflicted, owned]) as never,
    markHostFetchFailed: () => undefined,
  });

  expect(result.records.map((item) => item.id)).toEqual(["owned"]);
});

test("fleetSessionRecords keeps reachable hosts when one host fails", async () => {
  const failed: string[] = [];
  const remoteB = session("remote-b", "host-b", "2026-08-20T00:00:00.000Z");

  const result = await fleetSessionRecords({
    localSessions: [session("local-1", "host-local", "2026-08-21T00:00:00.000Z")],
    remoteHosts: [host("host-a"), host("host-b")],
    fetchSignedJson: (async (target: HostRecord) => {
      if (target.id === "host-a") throw new Error("asleep");
      return [remoteB];
    }) as never,
    markHostFetchFailed: (target) => failed.push(target.id),
  });

  expect(result.records.map((item) => item.id)).toEqual(["local-1", "remote-b"]);
  expect(failed).toEqual(["host-a"]);
  expect(result.partial).toBe(true);
  expect(result.failures).toEqual([
    { hostId: "host-a", address: "http://host-a", message: "asleep" },
  ]);
});

test("fleetSessionRecords requests the local scope of every remote host", async () => {
  const urls: string[] = [];
  await fleetSessionRecords({
    localSessions: [],
    remoteHosts: [host("host-a")],
    fetchSignedJson: (async (_target: HostRecord, url: string) => {
      urls.push(url);
      return [];
    }) as never,
    markHostFetchFailed: () => undefined,
  });
  expect(urls).toEqual(["http://host-a/api/sessions?scope=local"]);
});

// --- fleetEventRecords --------------------------------------------------

test("fleetEventRecords deduplicates by id and sorts oldest-first", async () => {
  const shared = event("shared", "2026-08-21T00:00:00.000Z");
  const result = await fleetEventRecords({
    localEvents: [shared, event("local", "2026-08-22T00:00:00.000Z")],
    remoteHosts: [host("host-a")],
    fetchSignedJson: (async () => [shared, event("remote", "2026-08-20T00:00:00.000Z")]) as never,
    markHostFetchFailed: () => undefined,
  });

  expect(result.records.map((item) => item.id)).toEqual(["remote", "shared", "local"]);
  expect(result.partial).toBe(false);
});

test("fleetEventRecords forwards the sessionId filter and reports failures", async () => {
  const urls: string[] = [];
  const failed: string[] = [];
  const result = await fleetEventRecords({
    localEvents: [event("local", "2026-08-22T00:00:00.000Z")],
    sessionId: "session-1",
    remoteHosts: [host("host-a")],
    fetchSignedJson: (async (_target: HostRecord, url: string) => {
      urls.push(url);
      throw new Error("offline");
    }) as never,
    markHostFetchFailed: (target) => failed.push(target.id),
  });

  expect(urls).toEqual(["http://host-a/api/events?scope=local&sessionId=session-1"]);
  expect(result.records.map((item) => item.id)).toEqual(["local"]);
  expect(failed).toEqual(["host-a"]);
  expect(result.failures).toEqual([
    { hostId: "host-a", address: "http://host-a", message: "offline" },
  ]);
});

// --- fleetUsageRecords --------------------------------------------------

test("fleetUsageRecords deduplicates by id, sorts oldest-first and forwards the query", async () => {
  const urls: string[] = [];
  const shared = usage("shared", "2026-08-21T00:00:00.000Z");
  const result = await fleetUsageRecords({
    localUsage: [shared],
    query: { sessionId: "session-1", adapter: "claude-code", from: "2026-08-01T00:00:00.000Z" },
    remoteHosts: [host("host-a")],
    fetchSignedJson: (async (_target: HostRecord, url: string) => {
      urls.push(url);
      return [shared, usage("remote", "2026-08-20T00:00:00.000Z")];
    }) as never,
    markHostFetchFailed: () => undefined,
  });

  expect(urls).toEqual([
    "http://host-a/api/usage?scope=local&sessionId=session-1&adapter=claude-code&from=2026-08-01T00%3A00%3A00.000Z",
  ]);
  expect(result.records.map((item) => item.id)).toEqual(["remote", "shared"]);
  expect(result.partial).toBe(false);
});

test("fleetUsageRecords keeps local usage when a host is unreachable", async () => {
  const failed: string[] = [];
  const result = await fleetUsageRecords({
    localUsage: [usage("local", "2026-08-21T00:00:00.000Z")],
    remoteHosts: [host("host-a"), host("host-b")],
    fetchSignedJson: (async (target: HostRecord) => {
      if (target.id === "host-b") throw new Error("timeout");
      return [];
    }) as never,
    markHostFetchFailed: (target) => failed.push(target.id),
  });

  expect(result.records.map((item) => item.id)).toEqual(["local"]);
  expect(failed).toEqual(["host-b"]);
  expect(result.failures).toEqual([
    { hostId: "host-b", address: "http://host-b", message: "timeout" },
  ]);
});
