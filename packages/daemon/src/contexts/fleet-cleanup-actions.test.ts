import { describe, expect, test } from "bun:test";
import type {
  FilesystemContextRecord,
  HostRecord,
  WorkspaceCleanupResponse,
} from "@agent-canvas/shared";
import { createFleetContextCleanupActions } from "./fleet-cleanup-actions";

const context = (id: string, hostId: string) =>
  ({ id, hostId, path: `/tmp/${id}` }) as FilesystemContextRecord;
const remote = {
  id: "remote-host",
  address: "http://remote.example:4127",
} as HostRecord;
const response = (contextId: string): WorkspaceCleanupResponse => ({
  contextId,
  path: `/tmp/${contextId}`,
  removed: true,
  hooks: [],
});

describe("fleet context cleanup routing", () => {
  test("cleans local contexts without a remote request", async () => {
    const localCalls: string[] = [];
    const actions = createFleetContextCleanupActions({
      localHostId: "local-host",
      listLocalContexts: () => [context("local-context", "local-host")],
      fleetContexts: async () => ({ records: [] }),
      listHosts: () => [remote],
      cleanupLocalContext: async (contextId) => {
        localCalls.push(contextId);
        return response(contextId);
      },
      fetchSignedJson: async () => {
        throw new Error("unexpected remote request");
      },
    });

    expect(await actions.cleanupContext("local-context")).toEqual(response("local-context"));
    expect(localCalls).toEqual(["local-context"]);
  });

  test("forwards remote cleanup through the signed mutation boundary", async () => {
    let request: { host?: HostRecord; url?: string; init?: RequestInit } = {};
    const actions = createFleetContextCleanupActions({
      localHostId: "local-host",
      listLocalContexts: () => [],
      fleetContexts: async () => ({ records: [context("remote/context", remote.id)] }),
      listHosts: () => [remote],
      cleanupLocalContext: async () => response("local"),
      fetchSignedJson: async <T>(
        host: HostRecord,
        url: string,
        _timeout?: number,
        init?: RequestInit,
      ) => {
        request = { host, url, init };
        return response("remote/context") as T;
      },
    });

    expect(await actions.cleanupContext("remote/context")).toEqual(response("remote/context"));
    expect(request).toEqual({
      host: remote,
      url: "http://remote.example:4127/api/contexts/remote%2Fcontext/cleanup",
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    });
  });

  test("routes a durable cleanup to its recorded host without rediscovering the context", async () => {
    let request: { url?: string; init?: RequestInit } = {};
    const actions = createFleetContextCleanupActions({
      localHostId: "local-host",
      listLocalContexts: () => [],
      fleetContexts: async () => {
        throw new Error("offline context discovery must not run");
      },
      listHosts: () => [remote],
      cleanupLocalContext: async () => response("local"),
      fetchSignedJson: async <T>(
        _host: HostRecord,
        url: string,
        _timeout?: number,
        init?: RequestInit,
      ) => {
        request = { url, init };
        return response("offline-context") as T;
      },
    });

    await actions.cleanupContext("offline-context", {
      targetHostId: remote.id,
      ownerSessionId: "session-1",
      cleanupIntent: "discarded",
      discardChanges: true,
    });
    expect(request.url).toContain("offline-context/cleanup");
    expect(JSON.parse(String(request.init?.body))).toEqual({
      ownerSessionId: "session-1",
      cleanupIntent: "discarded",
      discardChanges: true,
    });
  });

  test("rejects an unknown fleet context", async () => {
    const actions = createFleetContextCleanupActions({
      localHostId: "local-host",
      listLocalContexts: () => [],
      fleetContexts: async () => ({ records: [] }),
      listHosts: () => [remote],
      cleanupLocalContext: async () => response("local"),
      fetchSignedJson: async <T>() => response("remote") as T,
    });

    await expect(actions.cleanupContext("missing")).rejects.toThrow("Unknown context: missing");
  });
});
