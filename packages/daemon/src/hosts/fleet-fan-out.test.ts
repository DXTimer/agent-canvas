import { describe, expect, mock, test } from "bun:test";
import type { HostRecord } from "@agent-canvas/shared";
import { fanOutToFleet, findOnFleet } from "./fleet-fan-out";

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

describe("fanOutToFleet", () => {
  test("returns one result per successful host, preserving remoteHosts order", async () => {
    const hosts = [host("a", "http://a"), host("b", "http://b"), host("c", "http://c")];

    const result = await fanOutToFleet({
      remoteHosts: hosts,
      fetch: async (h) => `value-${h.id}`,
    });

    expect(result.partial).toBe(false);
    expect(result.failures).toEqual([]);
    expect(result.results.map((entry) => [entry.host.id, entry.value])).toEqual([
      ["a", "value-a"],
      ["b", "value-b"],
      ["c", "value-c"],
    ]);
  });

  test("orders failures by remoteHosts index, not by settle order (deterministic)", async () => {
    const hosts = [host("slow", "http://slow"), host("fast", "http://fast")];

    const result = await fanOutToFleet<string>({
      remoteHosts: hosts,
      fetch: async (h) => {
        if (h.id === "slow") {
          // Rejects LAST despite being first in remoteHosts order.
          await new Promise((resolve) => setTimeout(resolve, 20));
          throw new Error("slow failure");
        }
        throw new Error("fast failure");
      },
    });

    expect(result.partial).toBe(true);
    // Deterministic remoteHosts order, not settle order (fast rejects first).
    expect(result.failures).toEqual([
      { hostId: "slow", address: "http://slow", message: "slow failure" },
      { hostId: "fast", address: "http://fast", message: "fast failure" },
    ]);
  });

  test("mixes successes and failures by index without throwing", async () => {
    const hosts = [host("a", "http://a"), host("b", "http://b"), host("c", "http://c")];

    const result = await fanOutToFleet<string>({
      remoteHosts: hosts,
      fetch: async (h) => {
        if (h.id === "b") throw new Error("connect ECONNREFUSED");
        return `ok-${h.id}`;
      },
    });

    expect(result.partial).toBe(true);
    expect(result.results.map((entry) => entry.host.id)).toEqual(["a", "c"]);
    expect(result.failures).toEqual([
      { hostId: "b", address: "http://b", message: "connect ECONNREFUSED" },
    ]);
  });

  test("calls onHostFailure for each failed host with the host and the raw error", async () => {
    const hosts = [host("a", "http://a"), host("b", "http://b")];
    const onHostFailure = mock((_host: HostRecord, _error: unknown) => undefined);
    const boom = new Error("boom");

    await fanOutToFleet<string>({
      remoteHosts: hosts,
      fetch: async (h) => {
        if (h.id === "b") throw boom;
        return "ok";
      },
      onHostFailure,
    });

    expect(onHostFailure).toHaveBeenCalledTimes(1);
    expect(onHostFailure.mock.calls[0]?.[0]?.id).toBe("b");
    expect(onHostFailure.mock.calls[0]?.[1]).toBe(boom);
  });

  test("never throws for per-host failures, even if every host fails", async () => {
    const hosts = [host("a", "http://a"), host("b", "http://b")];

    const result = await fanOutToFleet<string>({
      remoteHosts: hosts,
      fetch: async () => {
        throw new Error("unreachable");
      },
    });

    expect(result.partial).toBe(true);
    expect(result.results).toEqual([]);
    expect(result.failures).toHaveLength(2);
  });

  test("stringifies non-Error rejection reasons", async () => {
    const hosts = [host("a", "http://a")];

    const result = await fanOutToFleet<string>({
      remoteHosts: hosts,
      fetch: async () => {
        throw "raw string rejection";
      },
    });

    expect(result.failures).toEqual([
      { hostId: "a", address: "http://a", message: "raw string rejection" },
    ]);
  });

  test("empty remoteHosts produces an empty, non-partial result", async () => {
    const result = await fanOutToFleet<string>({
      remoteHosts: [],
      fetch: async () => "unreachable-call",
    });

    expect(result).toEqual({ results: [], partial: false, failures: [] });
  });
});

describe("findOnFleet", () => {
  test("probes hosts in order and returns the first non-null value", async () => {
    const hosts = [host("a", "http://a"), host("b", "http://b"), host("c", "http://c")];
    const probed: string[] = [];

    const result = await findOnFleet<string>({
      remoteHosts: hosts,
      probe: async (h) => {
        probed.push(h.id);
        if (h.id === "b") return "found-on-b";
        return null;
      },
    });

    expect(result).toBe("found-on-b");
    // Short-circuits: never probes "c" once "b" has resolved.
    expect(probed).toEqual(["a", "b"]);
  });

  test("returns null when every host returns null", async () => {
    const hosts = [host("a", "http://a"), host("b", "http://b")];

    const result = await findOnFleet<string>({
      remoteHosts: hosts,
      probe: async () => null,
    });

    expect(result).toBeNull();
  });

  test("continues past a failing host and reports it via onHostFailure", async () => {
    const hosts = [host("a", "http://a"), host("b", "http://b")];
    const onHostFailure = mock((_host: HostRecord, _error: unknown) => undefined);

    const result = await findOnFleet<string>({
      remoteHosts: hosts,
      probe: async (h) => {
        if (h.id === "a") throw new Error("connect ECONNREFUSED");
        return "found-on-b";
      },
      onHostFailure,
    });

    expect(result).toBe("found-on-b");
    expect(onHostFailure).toHaveBeenCalledTimes(1);
    expect(onHostFailure.mock.calls[0]?.[0]?.id).toBe("a");
  });
});
