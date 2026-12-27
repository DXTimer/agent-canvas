import { expect, test } from "bun:test";
import type { HostRecord, LibrarySnapshotResponse } from "@agent-canvas/shared";
import { fleetLibrarySnapshot } from "./fleet-snapshot";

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

function snapshotFor(hostId: string): LibrarySnapshotResponse {
  return {
    machines: [{ id: hostId, status: "live" }],
    managedSkills: [],
    skills: [],
    mcps: [],
    setups: [],
    presets: [],
    plugins: [],
  };
}

test("fleetLibrarySnapshot merges every reachable machine", async () => {
  const result = await fleetLibrarySnapshot({
    localSnapshot: () => snapshotFor("host-local"),
    remoteHosts: [host("host-a"), host("host-b")],
    fetchRemoteSnapshot: async (target) => snapshotFor(target.id),
  });

  expect(result.machines).toEqual([
    { id: "host-local", status: "live" },
    { id: "host-a", status: "live" },
    { id: "host-b", status: "live" },
  ]);
  expect(result.partial).toBe(false);
  expect(result.failures).toEqual([]);
});

test("fleetLibrarySnapshot substitutes a synthetic offline machine for an unreachable host", async () => {
  // Nuance under test (risk row 5): an unreachable host still appears in the
  // machine list, marked offline, instead of silently disappearing.
  const result = await fleetLibrarySnapshot({
    localSnapshot: () => snapshotFor("host-local"),
    remoteHosts: [host("host-a"), host("host-b")],
    fetchRemoteSnapshot: async (target) => {
      if (target.id === "host-a") throw new Error("asleep");
      return snapshotFor(target.id);
    },
  });

  expect(result.machines).toEqual([
    { id: "host-local", status: "live" },
    { id: "host-a", status: "offline" },
    { id: "host-b", status: "live" },
  ]);
  expect(result.partial).toBe(true);
  expect(result.failures).toEqual([
    { hostId: "host-a", address: "http://host-a", message: "asleep" },
  ]);
});
