import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type {
  AgentCanvasBackupBundle,
  ExportBackupRequest,
  HostRecord,
  ImportBackupResponse,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createBackupActions } from "./actions";
import { createFleetBackupActions } from "./fleet-actions";

const AT = "2026-07-15T08:00:00.000Z";

function localActions(hostId: string) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  return createBackupActions({
    db,
    localHostId: hostId,
    daemonVersion: "test",
    now: () => AT,
    assertLocalWritable: () => undefined,
  });
}

function host(id: string, address: string, local = false): HostRecord {
  return {
    id,
    name: id,
    address,
    daemonVersion: "test",
    capabilities: [],
    lastSeen: AT,
    status: "online",
    reachableVia: local ? "local" : "tailscale",
    pairing: local
      ? undefined
      : {
          state: "paired",
          lastSeen: AT,
          address,
          readOnly: false,
        },
  };
}

function strictPairedRemoteHosts(hosts: HostRecord[], localHostId: string) {
  const calls: Array<{ includeErrored?: boolean } | undefined> = [];
  const fn = (options?: { includeErrored?: boolean }) => {
    calls.push(options);
    return hosts.filter(
      (candidate) => candidate.id !== localHostId && candidate.pairing?.state === "paired",
    );
  };
  return { fn, calls };
}

describe("fleet backup coordination", () => {
  test("returns the local bundle and explicit failures when a paired host is unavailable", async () => {
    const local = localActions("host-a");
    const hosts = [host("host-a", "http://127.0.0.1:1", true), host("host-b", "http://b")];
    const paired = strictPairedRemoteHosts(hosts, "host-a");
    const actions = createFleetBackupActions({
      localHostId: "host-a",
      localBackupActions: local,
      listHosts: () => hosts,
      pairedRemoteHosts: paired.fn,
      fetchSignedJson: async () => {
        throw new Error("connect ECONNREFUSED");
      },
      assertHostWritable: () => undefined,
      now: () => AT,
    });

    const result = await actions.exportBackup({ scope: "fleet" });

    expect(result.format).toBe("agent-canvas-fleet-backup");
    if (result.format !== "agent-canvas-fleet-backup") throw new Error("Expected fleet bundle.");
    expect(result.complete).toBe(false);
    expect(result.hosts.map((entry) => entry.hostId)).toEqual(["host-a"]);
    expect(result.failures).toEqual([
      { hostId: "host-b", hostName: "host-b", error: "connect ECONNREFUSED" },
    ]);
    // Risk row 6: backup exports are a WRITE — must keep the strict, errored-hosts-excluded
    // predicate rather than silently including a host mid-recovery.
    expect(paired.calls).toEqual([{ includeErrored: false }]);
  });

  test("routes each host bundle to its matching destination", async () => {
    const local = localActions("host-a");
    const remote = localActions("host-b");
    const remoteBundle = remote.exportBackup();
    const calls: Array<{ hostId: string; url: string; request?: RequestInit }> = [];
    const hosts = [host("host-a", "http://127.0.0.1:1", true), host("host-b", "http://b")];
    const paired = strictPairedRemoteHosts(hosts, "host-a");
    const actions = createFleetBackupActions({
      localHostId: "host-a",
      localBackupActions: local,
      listHosts: () => hosts,
      pairedRemoteHosts: paired.fn,
      fetchSignedJson: async <T>(
        destination: HostRecord,
        url: string,
        _timeout?: number,
        request?: RequestInit,
      ) => {
        calls.push({ hostId: destination.id, url, request });
        if (url.endsWith("/export")) return remoteBundle as T;
        return remote.importBackup(JSON.parse(String(request?.body))) as T;
      },
      assertHostWritable: () => undefined,
      now: () => AT,
    });

    const exported = await actions.exportBackup({ scope: "fleet" });
    if (exported.format !== "agent-canvas-fleet-backup") throw new Error("Expected fleet bundle.");
    const imported = await actions.importBackup({ bundle: exported, mode: "merge" });

    expect(exported.complete).toBe(true);
    expect(exported.hosts.map((entry) => entry.hostId)).toEqual(["host-a", "host-b"]);
    expect("scope" in imported && imported.scope).toBe("fleet");
    if (!("scope" in imported)) throw new Error("Expected fleet import result.");
    expect(imported.complete).toBe(true);
    expect(imported.hosts.map((entry) => entry.hostId)).toEqual(["host-a", "host-b"]);
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => [call.hostId, call.url])).toEqual([
      ["host-b", "http://b/api/backups/export"],
      ["host-b", "http://b/api/backups/import"],
    ]);
    expect(JSON.parse(String(calls[0]?.request?.body))).toEqual({
      scope: "local",
    } satisfies ExportBackupRequest);
    expect(
      (JSON.parse(String(calls[1]?.request?.body)) as { bundle: AgentCanvasBackupBundle }).bundle
        .source.hostId,
    ).toBe("host-b");
    expect((imported.hosts[1]?.result as ImportBackupResponse).ok).toBe(true);
  });
});
