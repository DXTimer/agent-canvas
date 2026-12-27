import { describe, expect, test } from "bun:test";
import type { HostRecord } from "@agent-canvas/shared";
import type { TrustRecord } from "../auth/trust";
import { createFleetAccess } from "./fleet-access";

const AT = "2026-08-21T08:00:00.000Z";
const LOCAL_HOST_ID = "host-local";

/** A complete trust record; these tests only care that one exists. */
function trustRecord(hostId: string, overrides: Partial<TrustRecord> = {}): TrustRecord {
  return {
    hostId,
    updatedAt: AT,
    publicKey: "pk",
    pairedAt: "2026-08-01T00:00:00.000Z",
    approvedRoots: [],
    allowedRuntimeAdapters: ["claude-code"],
    terminalPermission: true,
    readOnly: false,
    allowedSourceSensitivities: ["public"],
    ...overrides,
  };
}

function host(overrides: Partial<HostRecord> & { id: string }): HostRecord {
  return {
    name: overrides.id,
    address: `http://${overrides.id}`,
    daemonVersion: "test",
    capabilities: [],
    lastSeen: AT,
    status: "online",
    reachableVia: "tailscale",
    ...overrides,
  };
}

describe("createFleetAccess — pairedRemoteHosts predicate matrix", () => {
  test("includes paired hosts", () => {
    const paired = host({
      id: "paired",
      pairing: { state: "paired", lastSeen: AT, address: "http://paired", publicKey: "pk" },
    });
    const access = createFleetAccess({
      localHostId: LOCAL_HOST_ID,
      listHosts: () => [paired],
      getTrustRecord: () => undefined,
      persistHost: () => undefined,
    });

    expect(access.pairedRemoteHosts().map((h) => h.id)).toEqual(["paired"]);
  });

  test("excludes the local host even if marked paired", () => {
    const self = host({
      id: LOCAL_HOST_ID,
      pairing: { state: "paired", lastSeen: AT, address: "http://self", publicKey: "pk" },
    });
    const access = createFleetAccess({
      localHostId: LOCAL_HOST_ID,
      listHosts: () => [self],
      getTrustRecord: () => undefined,
      persistHost: () => undefined,
    });

    expect(access.pairedRemoteHosts()).toEqual([]);
  });

  test("excludes unpaired hosts", () => {
    const unpaired = host({
      id: "unpaired",
      pairing: { state: "unpaired", lastSeen: AT, address: "http://unpaired" },
    });
    const access = createFleetAccess({
      localHostId: LOCAL_HOST_ID,
      listHosts: () => [unpaired],
      getTrustRecord: () => undefined,
      persistHost: () => undefined,
    });

    expect(access.pairedRemoteHosts()).toEqual([]);
  });

  test("excludes a host with no pairing field at all", () => {
    const bare = host({ id: "bare" });
    const access = createFleetAccess({
      localHostId: LOCAL_HOST_ID,
      listHosts: () => [bare],
      getTrustRecord: () => undefined,
      persistHost: () => undefined,
    });

    expect(access.pairedRemoteHosts()).toEqual([]);
  });

  test("default (inclusive) predicate retries an errored host with pairedAt", () => {
    const erroredWithPairedAt = host({
      id: "errored-paired-at",
      pairing: { state: "error", lastSeen: AT, address: "http://errored-paired-at", pairedAt: AT },
    });
    const access = createFleetAccess({
      localHostId: LOCAL_HOST_ID,
      listHosts: () => [erroredWithPairedAt],
      getTrustRecord: () => undefined,
      persistHost: () => undefined,
    });

    expect(access.pairedRemoteHosts().map((h) => h.id)).toEqual(["errored-paired-at"]);
  });

  test("default (inclusive) predicate retries an errored host with a trust record but no pairedAt", () => {
    const erroredWithTrust = host({
      id: "errored-trust",
      pairing: { state: "error", lastSeen: AT, address: "http://errored-trust" },
    });
    const access = createFleetAccess({
      localHostId: LOCAL_HOST_ID,
      listHosts: () => [erroredWithTrust],
      getTrustRecord: (hostId) => (hostId === "errored-trust" ? trustRecord(hostId) : undefined),
      persistHost: () => undefined,
    });

    expect(access.pairedRemoteHosts().map((h) => h.id)).toEqual(["errored-trust"]);
  });

  test("default (inclusive) predicate excludes an errored host with neither pairedAt nor trust", () => {
    const erroredBare = host({
      id: "errored-bare",
      pairing: { state: "error", lastSeen: AT, address: "http://errored-bare" },
    });
    const access = createFleetAccess({
      localHostId: LOCAL_HOST_ID,
      listHosts: () => [erroredBare],
      getTrustRecord: () => undefined,
      persistHost: () => undefined,
    });

    expect(access.pairedRemoteHosts()).toEqual([]);
  });

  test("{ includeErrored: false } excludes an errored host even with pairedAt and trust", () => {
    const erroredWithPairedAt = host({
      id: "errored-paired-at",
      pairing: { state: "error", lastSeen: AT, address: "http://errored-paired-at", pairedAt: AT },
    });
    const access = createFleetAccess({
      localHostId: LOCAL_HOST_ID,
      listHosts: () => [erroredWithPairedAt],
      getTrustRecord: () => trustRecord("errored-paired-at"),
      persistHost: () => undefined,
    });

    expect(access.pairedRemoteHosts({ includeErrored: false })).toEqual([]);
  });

  test("{ includeErrored: false } still includes strictly-paired hosts", () => {
    const paired = host({
      id: "paired",
      pairing: { state: "paired", lastSeen: AT, address: "http://paired", publicKey: "pk" },
    });
    const access = createFleetAccess({
      localHostId: LOCAL_HOST_ID,
      listHosts: () => [paired],
      getTrustRecord: () => undefined,
      persistHost: () => undefined,
    });

    expect(access.pairedRemoteHosts({ includeErrored: false }).map((h) => h.id)).toEqual([
      "paired",
    ]);
  });

  test("mixed fleet: paired vs errored-with-trust vs unpaired resolves independently per predicate", () => {
    const paired = host({
      id: "paired",
      pairing: { state: "paired", lastSeen: AT, address: "http://paired", publicKey: "pk" },
    });
    const erroredWithTrust = host({
      id: "errored-trust",
      pairing: { state: "error", lastSeen: AT, address: "http://errored-trust" },
    });
    const unpaired = host({
      id: "unpaired",
      pairing: { state: "unpaired", lastSeen: AT, address: "http://unpaired" },
    });
    const access = createFleetAccess({
      localHostId: LOCAL_HOST_ID,
      listHosts: () => [paired, erroredWithTrust, unpaired],
      getTrustRecord: (hostId) => (hostId === "errored-trust" ? trustRecord(hostId) : undefined),
      persistHost: () => undefined,
    });

    expect(access.pairedRemoteHosts().map((h) => h.id)).toEqual(["paired", "errored-trust"]);
    expect(access.pairedRemoteHosts({ includeErrored: false }).map((h) => h.id)).toEqual([
      "paired",
    ]);
  });
});

describe("createFleetAccess — markHostFetchFailed", () => {
  // A failure is graced against the last SUCCESSFUL contact (`pairing.lastSeen`),
  // so every case here pins `now` rather than leaning on the wall clock.
  const CONTACT = "2026-08-21T08:00:00.000Z";
  const WITHIN_GRACE = "2026-08-21T08:00:10.000Z"; // +10s, inside HOST_OFFLINE_MS
  const PAST_GRACE = "2026-08-21T08:00:31.000Z"; // +31s, outside it

  function trust(overrides: Partial<TrustRecord> = {}): TrustRecord {
    return trustRecord("target", {
      updatedAt: CONTACT,
      publicKey: "trust-public-key",
      approvedRoots: ["/trust/root"],
      allowedSourceSensitivities: ["public", "internal"],
      ...overrides,
    });
  }

  function pairedTarget(): HostRecord {
    return host({
      id: "target",
      status: "online",
      lastSeen: CONTACT,
      pairing: { state: "paired", lastSeen: CONTACT, address: "http://target" },
    });
  }

  function run(
    target: HostRecord,
    at: string,
    getTrustRecord: () => TrustRecord | undefined,
    stored: HostRecord[] = [target],
  ) {
    let persisted: HostRecord | undefined;
    createFleetAccess({
      localHostId: LOCAL_HOST_ID,
      listHosts: () => stored,
      getTrustRecord,
      persistHost: (h) => {
        persisted = h;
      },
      now: () => at,
    }).markHostFetchFailed(target);
    return persisted;
  }

  test("keeps a recently-seen host online — one failed fan-out is not an outage", () => {
    const persisted = run(pairedTarget(), WITHIN_GRACE, () => trust());

    // This is the flap that rendered every session on a healthy tailscale host
    // as DOWN, ahead of NEEDS INPUT in the bucket order.
    expect(persisted?.status).toBe("online");
    expect(persisted?.pairing?.state).toBe("paired");
    // The grace window is measured from the last SUCCESS, which must not be
    // advanced by a failure — otherwise the host never ages out.
    expect(persisted?.pairing?.lastSeen).toBe(CONTACT);
  });

  test("preserves trust metadata while holding a host inside the grace window", () => {
    const persisted = run(pairedTarget(), WITHIN_GRACE, () => trust());

    expect(persisted?.pairing).toMatchObject({
      publicKey: "trust-public-key",
      pairedAt: "2026-08-01T00:00:00.000Z",
      approvedRoots: ["/trust/root"],
      allowedRuntimeAdapters: ["claude-code"],
      terminalPermission: true,
      readOnly: false,
    });
  });

  test("demotes to offline/error once contact is genuinely stale", () => {
    const persisted = run(pairedTarget(), PAST_GRACE, () => trust());

    expect(persisted?.status).toBe("offline");
    expect(persisted?.pairing).toMatchObject({
      state: "error",
      lastSeen: CONTACT,
      address: "http://target",
      publicKey: "trust-public-key",
      pairedAt: "2026-08-01T00:00:00.000Z",
      approvedRoots: ["/trust/root"],
      allowedRuntimeAdapters: ["claude-code"],
      terminalPermission: true,
      readOnly: false,
    });
    // Every other host field is preserved untouched.
    expect(persisted?.id).toBe("target");
    expect(persisted?.name).toBe("target");
    expect(persisted?.address).toBe("http://target");
  });

  test("a host already in error gets no grace — only a success can restore it", () => {
    const errored = host({
      id: "target",
      status: "offline",
      lastSeen: CONTACT,
      pairing: { state: "error", lastSeen: CONTACT, address: "http://target" },
    });

    const persisted = run(errored, WITHIN_GRACE, () => trust());

    expect(persisted?.status).toBe("offline");
    expect(persisted?.pairing?.state).toBe("error");
  });

  test("grades against the stored record, not a stale copy the caller is holding", () => {
    // Callers hold a host captured before a fan-out — and long-lived ones, like
    // an event-stream bridge, hold it for the life of a connection. The grace
    // window is measured from `pairing.lastSeen`, so grading a stale copy
    // reports a healthy host as out of contact purely because the copy is old.
    const stale = pairedTarget();
    const fresh = host({
      id: "target",
      status: "online",
      lastSeen: WITHIN_GRACE,
      pairing: { state: "paired", lastSeen: WITHIN_GRACE, address: "http://target" },
    });

    const persisted = run(stale, PAST_GRACE, () => trust(), [fresh]);

    expect(persisted?.status).toBe("online");
    expect(persisted?.pairing?.state).toBe("paired");
    expect(persisted?.pairing?.lastSeen).toBe(WITHIN_GRACE);
  });

  test("falls back to the host's own pairing metadata when there is no trust record", () => {
    const target = host({
      id: "target",
      lastSeen: CONTACT,
      pairing: {
        state: "paired",
        lastSeen: CONTACT,
        address: "http://target",
        publicKey: "host-public-key",
        pairedAt: "2026-08-01T00:00:00.000Z",
        readOnly: true,
      },
    });

    const persisted = run(target, PAST_GRACE, () => undefined);

    expect(persisted?.pairing).toMatchObject({
      state: "error",
      publicKey: "host-public-key",
      pairedAt: "2026-08-01T00:00:00.000Z",
      readOnly: true,
    });
  });

  test("falls back to the host's own lastSeen when pairing has none", () => {
    const target = host({ id: "target", lastSeen: "2026-08-19T00:00:00.000Z", pairing: undefined });

    const persisted = run(target, PAST_GRACE, () => undefined);

    expect(persisted?.pairing?.lastSeen).toBe("2026-08-19T00:00:00.000Z");
    expect(persisted?.pairing?.address).toBe(target.address);
  });

  test("trust-record fields take precedence over the host's own pairing fields", () => {
    const target = host({
      id: "target",
      lastSeen: CONTACT,
      pairing: {
        state: "paired",
        lastSeen: CONTACT,
        address: "http://target",
        publicKey: "stale-host-key",
        readOnly: false,
      },
    });

    const persisted = run(target, PAST_GRACE, () =>
      trust({ publicKey: "fresh-trust-key", readOnly: true }),
    );

    expect(persisted?.pairing?.publicKey).toBe("fresh-trust-key");
    expect(persisted?.pairing?.readOnly).toBe(true);
  });
});
