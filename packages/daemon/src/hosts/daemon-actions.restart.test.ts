import { describe, expect, test } from "bun:test";
import type { HostRecord } from "@agent-canvas/shared";
import { createHostDaemonActions } from "./daemon-actions";

function host(overrides: Partial<HostRecord> = {}): HostRecord {
  return {
    id: "remote-host",
    name: "Remote Mac",
    address: "http://remote.test:4127",
    daemonVersion: "test",
    capabilities: [],
    lastSeen: "2026-07-20T00:00:00.000Z",
    status: "online",
    reachableVia: "tailscale",
    ...overrides,
  };
}

function actions(hosts: HostRecord[]) {
  const fetches: Array<{ hostId: string; url: string; init?: RequestInit }> = [];
  let localRestarts = 0;
  const value = createHostDaemonActions({
    localHostId: "local-host",
    listHosts: () => hosts,
    fetchSignedJson: async <T>(
      target: HostRecord,
      url: string,
      _timeout?: number,
      init?: RequestInit,
    ) => {
      fetches.push({ hostId: target.id, url, init });
      return { accepted: true } as T;
    },
    assertHostWritable: () => {},
    pairWithHost: async () => host(),
    retryHost: async () => ({}),
    persistHost: () => {},
    deleteHostRecord: () => {},
    restartSelf: () => {
      localRestarts += 1;
    },
  });
  return { value, fetches, localRestarts: () => localRestarts };
}

describe("host daemon restart", () => {
  test("controller forwards a signed restart request to the selected remote daemon", async () => {
    const remote = host();
    const { value, fetches } = actions([remote]);

    await expect(value.restartHostDaemon(remote.id)).resolves.toEqual({
      accepted: true,
      hostId: remote.id,
    });
    expect(fetches).toEqual([
      {
        hostId: remote.id,
        url: "http://remote.test:4127/api/host/restart-daemon",
        init: { method: "POST" },
      },
    ]);
  });

  test("remote endpoint acknowledges before scheduling its own restart", () => {
    const { value, localRestarts } = actions([]);
    expect(value.restartLocalDaemon()).toEqual({ accepted: true, hostId: "local-host" });
    expect(localRestarts()).toBe(1);
  });

  test("controller refuses to restart its own local daemon through the remote action", async () => {
    const local = host({ id: "local-host", reachableVia: "local" });
    const { value } = actions([local]);
    await expect(value.restartHostDaemon(local.id)).rejects.toThrow(
      "The local daemon must be restarted by its process supervisor.",
    );
  });
});
