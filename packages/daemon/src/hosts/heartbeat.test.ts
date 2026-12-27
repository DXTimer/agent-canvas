import { describe, expect, test } from "bun:test";
import type { HostRecord } from "@agent-canvas/shared";
import { HOST_OFFLINE_MS } from "@agent-canvas/shared";
import { hostAfterFailedHeartbeat, hostAfterSuccessfulHeartbeat } from "./heartbeat";

const CONTACT = "2026-08-21T08:00:00.000Z";
const CONTACT_MS = Date.parse(CONTACT);
const at = (offsetMs: number) => new Date(CONTACT_MS + offsetMs).toISOString();

function pairedHost(overrides: Partial<HostRecord> = {}): HostRecord {
  return {
    id: "remote",
    name: "Remote",
    address: "http://remote.test",
    daemonVersion: "test",
    capabilities: [],
    lastSeen: CONTACT,
    status: "online",
    reachableVia: "tailscale",
    pairing: { state: "paired", lastSeen: CONTACT, address: "http://remote.test" },
    ...overrides,
  };
}

describe("hostAfterFailedHeartbeat — the single decision for 'contact failed'", () => {
  test("holds a paired host online inside the offline window", () => {
    const held = hostAfterFailedHeartbeat(pairedHost(), at(1_000), undefined, HOST_OFFLINE_MS);

    expect(held.status).toBe("online");
    expect(held.pairing?.state).toBe("paired");
  });

  test("never advances lastSeen on failure, so a flapping host still ages out", () => {
    let host = pairedHost();
    // Ten consecutive failures, one per second. If a failure refreshed lastSeen
    // the host would be pinned online forever.
    for (let second = 1; second <= 10; second += 1) {
      host = hostAfterFailedHeartbeat(host, at(second * 1_000), undefined, HOST_OFFLINE_MS);
      expect(host.pairing?.lastSeen).toBe(CONTACT);
    }
    expect(host.status).toBe("online");

    const past = hostAfterFailedHeartbeat(
      host,
      at(HOST_OFFLINE_MS + 1),
      undefined,
      HOST_OFFLINE_MS,
    );
    expect(past.status).toBe("offline");
  });

  test("the boundary is inclusive: exactly HOST_OFFLINE_MS is offline", () => {
    const boundary = hostAfterFailedHeartbeat(
      pairedHost(),
      at(HOST_OFFLINE_MS),
      undefined,
      HOST_OFFLINE_MS,
    );
    expect(boundary.status).toBe("offline");
    expect(boundary.pairing?.state).toBe("error");

    const justInside = hostAfterFailedHeartbeat(
      pairedHost(),
      at(HOST_OFFLINE_MS - 1),
      undefined,
      HOST_OFFLINE_MS,
    );
    expect(justInside.status).toBe("online");
  });

  test("a host that was not paired gets no grace regardless of age", () => {
    const errored = pairedHost({
      status: "offline",
      pairing: { state: "error", lastSeen: CONTACT, address: "http://remote.test" },
    });

    const result = hostAfterFailedHeartbeat(errored, at(1_000), undefined, HOST_OFFLINE_MS);
    expect(result.status).toBe("offline");
    expect(result.pairing?.state).toBe("error");
  });

  test("an unparseable lastSeen is treated as out of contact, not as infinite grace", () => {
    const broken = pairedHost({
      lastSeen: "not-a-date",
      pairing: { state: "paired", lastSeen: "not-a-date", address: "http://remote.test" },
    });

    expect(hostAfterFailedHeartbeat(broken, at(1_000), undefined, HOST_OFFLINE_MS).status).toBe(
      "offline",
    );
  });

  test("carries trust metadata across both outcomes", () => {
    const trust = {
      hostId: "remote",
      updatedAt: CONTACT,
      publicKey: "trust-key",
      pairedAt: "2026-08-01T00:00:00.000Z",
      approvedRoots: ["/trust/root"],
      allowedRuntimeAdapters: ["claude-code" as const],
      terminalPermission: true,
      readOnly: false,
      allowedSourceSensitivities: ["public" as const],
    };

    for (const timestamp of [at(1_000), at(HOST_OFFLINE_MS + 1)]) {
      const result = hostAfterFailedHeartbeat(pairedHost(), timestamp, trust, HOST_OFFLINE_MS);
      expect(result.pairing).toMatchObject({
        publicKey: "trust-key",
        pairedAt: "2026-08-01T00:00:00.000Z",
        approvedRoots: ["/trust/root"],
        allowedRuntimeAdapters: ["claude-code"],
        terminalPermission: true,
        readOnly: false,
        allowedSourceSensitivities: ["public"],
      });
    }
  });
});

describe("hostAfterSuccessfulHeartbeat", () => {
  test("restores an errored host and advances lastSeen", () => {
    const errored = pairedHost({
      status: "offline",
      pairing: { state: "error", lastSeen: CONTACT, address: "http://remote.test" },
    });
    const remote = pairedHost({ daemonVersion: "2.0.0" });

    const restored = hostAfterSuccessfulHeartbeat(errored, remote, at(60_000), undefined);

    expect(restored.status).toBe("online");
    expect(restored.pairing?.state).toBe("paired");
    expect(restored.pairing?.lastSeen).toBe(at(60_000));
    expect(restored.daemonVersion).toBe("2.0.0");
  });
});
