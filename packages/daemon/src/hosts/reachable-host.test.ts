import { expect, test } from "bun:test";
import type { HostRecord } from "@agent-canvas/shared";
import { controllerReachableHost } from "./reachable-host";

const cachedRemote: HostRecord = {
  id: "remote",
  name: "Remote",
  address: "http://stale-address:4127",
  daemonVersion: "1.0.0",
  capabilities: [],
  lastSeen: "2026-07-31T08:00:00.000Z",
  status: "offline",
  reachableVia: "tailscale",
  pairing: {
    state: "paired",
    lastSeen: "2026-07-31T08:00:00.000Z",
    address: "http://stale-address:4127",
  },
};

test("controller reachability overrides stale cached heartbeat fields", () => {
  const registered: HostRecord = {
    ...cachedRemote,
    address: "http://current-address:4127",
    lastSeen: "2026-07-31T12:00:00.000Z",
    status: "online",
    pairing: {
      ...cachedRemote.pairing!,
      lastSeen: "2026-07-31T12:00:00.000Z",
      address: "http://current-address:4127",
    },
  };

  expect(controllerReachableHost(cachedRemote, registered)).toMatchObject({
    address: registered.address,
    status: "online",
    lastSeen: registered.lastSeen,
    pairing: {
      state: "paired",
      lastSeen: registered.pairing!.lastSeen,
      address: registered.address,
    },
  });
});
