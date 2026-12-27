import { expect, test } from "bun:test";
import type { FilesystemContextRecord, HostRecord, SessionRecord } from "@agent-canvas/shared";
import { createSessionLibraryOverlayAmendActions } from "./library-overlay-amend-actions";

const context: FilesystemContextRecord = {
  id: "ctx-1",
  hostId: "host-1",
  path: "/repo",
  type: "repo_main",
  label: "repo",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastUsedAt: "2026-01-01T00:00:00.000Z",
};

function harness(
  overrides: Partial<SessionRecord> = {},
  deps: Partial<Parameters<typeof createSessionLibraryOverlayAmendActions>[0]> = {},
) {
  const session: SessionRecord = {
    id: "session-1",
    hostId: "host-1",
    contextId: "ctx-1",
    runtimeAdapter: "claude-code",
    status: "running",
    title: "Test",
    prompt: "do work",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
  const calls = {
    materialized: 0,
    persisted: [] as (SessionRecord["launchOptions"] | undefined)[],
    restarts: 0,
    events: [] as { summary: string; body?: string; level?: string }[],
  };
  let restartSucceeds = true;
  const update = createSessionLibraryOverlayAmendActions({
    getSession: (id) => (id === session.id ? session : undefined),
    remoteHostForSession: async () => null,
    fetchSignedJson: async () => {
      throw new Error("Unexpected remote request");
    },
    assertHostWritable: () => {},
    assertLocalWritable: () => {},
    assertSessionInputAllowed: () => {},
    prepareLibraryAssets: async () => {},
    listContexts: () => [context],
    resolveLibraryOverlay: (overlay) => overlay,
    materializeLibraryOverlay: () => {
      calls.materialized += 1;
    },
    persistLaunchOptions: (record) => {
      calls.persisted.push(structuredClone(record.launchOptions));
    },
    recordEvent: async (_id, _kind, summary, options) => {
      calls.events.push({ summary, body: options?.body, level: options?.level });
    },
    restartInPlace: async () => {
      calls.restarts += 1;
      return restartSucceeds;
    },
    now: () => "2026-01-02T00:00:00.000Z",
    ...deps,
  });
  return {
    session,
    calls,
    update,
    failRestart: () => {
      restartSucceeds = false;
    },
  };
}

test("an amendment persists and materializes the new asset set", async () => {
  const { update, session, calls } = harness();
  const result = await update("session-1", { items: [{ kind: "mcp", assetId: "linear" }] });

  expect(session.launchOptions?.libraryOverlay?.items).toEqual([
    { kind: "mcp", assetId: "linear" },
  ]);
  expect(calls.persisted.at(-1)?.libraryOverlay?.items).toHaveLength(1);
  expect(calls.materialized).toBe(1);
  expect(result.restarted).toBe(false);
});

test("items is the complete set, so an amendment can remove an asset", async () => {
  const { update, session } = harness({
    launchOptions: {
      libraryOverlay: {
        items: [
          { kind: "mcp", assetId: "linear" },
          { kind: "mcp", assetId: "posthog" },
        ],
      },
    },
  });
  await update("session-1", { items: [{ kind: "mcp", assetId: "posthog" }] });
  expect(session.launchOptions?.libraryOverlay?.items).toEqual([
    { kind: "mcp", assetId: "posthog" },
  ]);
});

test("an empty amendment clears the overlay rather than persisting an unusable one", async () => {
  const { update, session, calls } = harness({
    launchOptions: { libraryOverlay: { items: [{ kind: "mcp", assetId: "linear" }] } },
  });
  await update("session-1", { items: [] });
  expect(session.launchOptions?.libraryOverlay).toBeUndefined();
  // Still materialized: that is what tears the old overlay tree off disk.
  expect(calls.materialized).toBe(1);
});

test("an amendment preserves unrelated launch options", async () => {
  const { update, session } = harness({
    launchOptions: { runtimeMode: "full-access", claudeChrome: true },
  });
  await update("session-1", { items: [{ kind: "mcp", assetId: "linear" }] });
  expect(session.launchOptions?.runtimeMode).toBe("full-access");
  expect(session.launchOptions?.claudeChrome).toBe(true);
});

test("apply:restart relaunches a live session and says so", async () => {
  const { update, calls } = harness();
  const result = await update("session-1", {
    items: [{ kind: "mcp", assetId: "linear" }],
    apply: "restart",
  });
  expect(calls.restarts).toBe(1);
  expect(result.restarted).toBe(true);
  expect(calls.events.at(-1)?.body).toContain("relaunched");
});

test("the default apply never touches a running process", async () => {
  const { update, calls } = harness();
  const result = await update("session-1", { items: [{ kind: "mcp", assetId: "linear" }] });
  expect(calls.restarts).toBe(0);
  expect(result.restarted).toBe(false);
});

test("apply:restart on a session with no live process only persists", async () => {
  const { update, calls } = harness({ status: "finished" });
  const result = await update("session-1", {
    items: [{ kind: "mcp", assetId: "linear" }],
    apply: "restart",
  });
  expect(calls.restarts).toBe(0);
  expect(result.restarted).toBe(false);
  expect(calls.events.at(-1)?.body).toContain("next time this session starts");
});

test("a transport that cannot relaunch reports the amendment as deferred", async () => {
  const { update, calls, failRestart } = harness();
  failRestart();
  const result = await update("session-1", {
    items: [{ kind: "mcp", assetId: "linear" }],
    apply: "restart",
  });
  expect(result.restarted).toBe(false);
  expect(calls.events.at(-1)?.level).toBe("warning");
});

test("an unknown session is rejected", async () => {
  const { update } = harness();
  await expect(update("nope", { items: [] })).rejects.toThrow("Unknown session");
});

test("a malformed amendment is rejected before anything is written", async () => {
  const { update, calls } = harness();
  await expect(update("session-1", { items: undefined as never })).rejects.toThrow(
    "full item list",
  );
  expect(calls.persisted).toHaveLength(0);
  expect(calls.materialized).toBe(0);
});

test("a remote amendment prepares assets on the owner before forwarding the full request", async () => {
  const remote = { id: "remote-host", address: "http://remote.test" } as HostRecord;
  const order: string[] = [];
  const request = {
    items: [{ kind: "mcp" as const, assetId: "posthog" }],
    apply: "restart" as const,
  };
  const { update, calls } = harness(
    {},
    {
      remoteHostForSession: async () => remote,
      assertHostWritable: (host) => {
        expect(host).toBe(remote);
        order.push("writable");
      },
      prepareLibraryAssets: async (items, hostId) => {
        expect(items).toEqual(request.items);
        expect(hostId).toBe(remote.id);
        order.push("prepared");
      },
      fetchSignedJson: async <T>(
        host: HostRecord,
        url: string,
        _timeout?: number,
        init?: RequestInit,
      ) => {
        expect(host).toBe(remote);
        expect(url).toBe("http://remote.test/api/sessions/remote%2Fsession/library-overlay");
        expect(init?.method).toBe("POST");
        expect(JSON.parse(init?.body as string)).toEqual(request);
        order.push("forwarded");
        return { session: { id: "remote/session" }, restarted: true } as T;
      },
    },
  );
  expect((await update("remote/session", request)).restarted).toBe(true);
  expect(order).toEqual(["writable", "prepared", "forwarded"]);
  expect(calls.materialized).toBe(0);
  expect(calls.persisted).toHaveLength(0);
  expect(calls.restarts).toBe(0);
});

test("asset preparation failure never forwards a remote amendment", async () => {
  const { update } = harness(
    {},
    {
      remoteHostForSession: async () =>
        ({ id: "remote", address: "http://remote.test" }) as HostRecord,
      prepareLibraryAssets: async () => {
        throw new Error("MCP definition is unavailable");
      },
    },
  );
  await expect(
    update("remote", { items: [{ kind: "mcp", assetId: "missing" }], apply: "restart" }),
  ).rejects.toThrow("MCP definition is unavailable");
});

test("failed materialization does not persist an unusable amendment", async () => {
  const launchOptions = {
    libraryOverlay: { items: [{ kind: "mcp" as const, assetId: "previous" }] },
  };
  const { update, calls, session } = harness(
    { launchOptions },
    {
      materializeLibraryOverlay: async () => {
        throw new Error("Missing MCP credentials");
      },
    },
  );
  await expect(
    update("session-1", { items: [{ kind: "mcp", assetId: "private" }] }),
  ).rejects.toThrow("Missing MCP credentials");
  expect(calls.persisted).toHaveLength(0);
  expect(calls.restarts).toBe(0);
  expect(session.launchOptions).toEqual(launchOptions);
});

test("a validated overlay amendment repairs the persisted configuration diagnostic", async () => {
  const { update, session, calls } = harness({
    launchOptions: { libraryOverlayError: "Persisted Library asset is invalid." },
  });
  await update("session-1", { items: [{ kind: "skill", assetId: "review" }] });
  expect(session.launchOptions?.libraryOverlayError).toBeUndefined();
  expect(calls.persisted.at(-1)?.libraryOverlay?.items).toEqual([
    { kind: "skill", assetId: "review" },
  ]);
});
