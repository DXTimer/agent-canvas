import { expect, test } from "bun:test";
import type { FilesystemContextRecord, HostRecord } from "@agent-canvas/shared";
import { fleetContextRecords } from "./fleet-records";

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

function context(id: string, hostId: string, label: string): FilesystemContextRecord {
  return {
    id,
    hostId,
    path: `/code/${id}`,
    type: "repo_main",
    label,
    createdAt: AT,
    lastUsedAt: AT,
  };
}

test("fleetContextRecords merges, deduplicates by id and sorts by label", async () => {
  const shared = context("shared", "host-a", "beta");
  const result = await fleetContextRecords({
    localContexts: [context("local", "host-local", "alpha"), shared],
    remoteHosts: [host("host-a"), host("host-b")],
    fetchRemoteContexts: async (target) =>
      target.id === "host-a" ? [shared] : [context("remote-b", "host-b", "gamma")],
    markHostFetchFailed: () => undefined,
  });

  expect(result.records.map((item) => item.id)).toEqual(["local", "shared", "remote-b"]);
  expect(result.partial).toBe(false);
  expect(result.failures).toEqual([]);
});

test("fleetContextRecords keeps reachable hosts and reports the unreachable one", async () => {
  const failed: string[] = [];
  const result = await fleetContextRecords({
    localContexts: [context("local", "host-local", "alpha")],
    remoteHosts: [host("host-a"), host("host-b")],
    fetchRemoteContexts: async (target) => {
      if (target.id === "host-a") throw new Error("asleep");
      return [context("remote-b", "host-b", "gamma")];
    },
    markHostFetchFailed: (target) => failed.push(target.id),
  });

  expect(result.records.map((item) => item.id)).toEqual(["local", "remote-b"]);
  expect(failed).toEqual(["host-a"]);
  expect(result.partial).toBe(true);
  expect(result.failures).toEqual([
    { hostId: "host-a", address: "http://host-a", message: "asleep" },
  ]);
});

test("fleetContextRecords orders failures by host order, not settle order", async () => {
  const result = await fleetContextRecords({
    localContexts: [],
    remoteHosts: [host("slow"), host("fast")],
    fetchRemoteContexts: async (target) => {
      if (target.id === "slow") {
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new Error("slow failure");
      }
      throw new Error("fast failure");
    },
    markHostFetchFailed: () => undefined,
  });

  expect(result.failures.map((failure) => failure.hostId)).toEqual(["slow", "fast"]);
});
