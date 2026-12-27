import { expect, test } from "bun:test";
import type { AttentionItemRecord, HostRecord } from "@agent-canvas/shared";
import { fleetAttentionRecords } from "./fleet-records";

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

function item(
  id: string,
  hostId: string,
  severity: AttentionItemRecord["severity"],
  state: AttentionItemRecord["state"] = "open",
): AttentionItemRecord {
  return {
    id,
    hostId,
    type: "question",
    severity,
    title: id,
    createdAt: AT,
    state,
  };
}

test("fleetAttentionRecords merges, deduplicates and keeps the severity-ranked inbox order", async () => {
  const shared = item("shared", "host-a", "normal");
  const result = await fleetAttentionRecords({
    localAttention: [item("local", "host-local", "high"), shared],
    remoteHosts: [host("host-a"), host("host-b")],
    fetchRemoteAttention: async (target) =>
      target.id === "host-a" ? [shared] : [item("remote-b", "host-b", "critical")],
    markHostFetchFailed: () => undefined,
  });

  expect(result.records.map((entry) => entry.id)).toEqual(["remote-b", "local", "shared"]);
  expect(result.partial).toBe(false);
  expect(result.failures).toEqual([]);
});

test("fleetAttentionRecords drops resolved items exactly as the inbox sort does", async () => {
  const result = await fleetAttentionRecords({
    localAttention: [item("local-resolved", "host-local", "high", "resolved")],
    remoteHosts: [host("host-a")],
    fetchRemoteAttention: async () => [item("remote-open", "host-a", "normal")],
    markHostFetchFailed: () => undefined,
  });

  expect(result.records.map((entry) => entry.id)).toEqual(["remote-open"]);
});

test("fleetAttentionRecords keeps local items when a paired host is unreachable", async () => {
  const failed: string[] = [];
  const result = await fleetAttentionRecords({
    localAttention: [item("local", "host-local", "high")],
    remoteHosts: [host("host-a")],
    fetchRemoteAttention: async () => {
      throw new Error("asleep");
    },
    markHostFetchFailed: (target) => failed.push(target.id),
  });

  expect(result.records.map((entry) => entry.id)).toEqual(["local"]);
  expect(failed).toEqual(["host-a"]);
  expect(result.partial).toBe(true);
  expect(result.failures).toEqual([
    { hostId: "host-a", address: "http://host-a", message: "asleep" },
  ]);
});
