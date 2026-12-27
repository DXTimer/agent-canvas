import { afterEach, expect, test } from "bun:test";
import { externalDataApi } from "./client-external-data";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("maps provider write requests and revocation without a direct issuance client", async () => {
  const calls: Array<{ path: string; method: string; body?: unknown }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    calls.push({
      path,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    if (path === "/api/provider-write-grant-requests" && init?.method === "POST") {
      return Response.json({ id: "request-1", state: "awaiting_user" });
    }
    if (path.endsWith("/revoke")) {
      return Response.json({ id: "grant-1", state: "revoked" });
    }
    return Response.json([]);
  }) as unknown as typeof fetch;

  await externalDataApi.writeGrantRequests();
  await externalDataApi.requestWriteGrant({
    connectionId: "connection-1",
    capability: "page.update",
    resourceScope: "page:roadmap",
    expiresAt: "2026-07-18T03:00:00.000Z",
  });
  await externalDataApi.writeGrants();
  await externalDataApi.revokeWriteGrant("grant-1");

  expect(calls).toEqual([
    { path: "/api/provider-write-grant-requests", method: "GET", body: undefined },
    {
      path: "/api/provider-write-grant-requests",
      method: "POST",
      body: {
        connectionId: "connection-1",
        capability: "page.update",
        resourceScope: "page:roadmap",
        expiresAt: "2026-07-18T03:00:00.000Z",
      },
    },
    { path: "/api/provider-write-grants", method: "GET", body: undefined },
    {
      path: "/api/provider-write-grants/grant-1/revoke",
      method: "POST",
      body: undefined,
    },
  ]);
  expect(externalDataApi).not.toHaveProperty("createWriteGrant");
});

test("refreshes a captured source with explicit revision policy", async () => {
  const calls: Array<{ path: string; method: string; body?: unknown }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      path: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return Response.json({ item: { id: "source/1" }, revision: { id: "revision-2" }, blobs: [] });
  }) as unknown as typeof fetch;

  await externalDataApi.refreshSource("source/1", {
    sensitivity: "restricted",
    includeAttachments: true,
  });

  expect(calls).toEqual([
    {
      path: "/api/data-sources/source%2F1/refresh",
      method: "POST",
      body: { sensitivity: "restricted", includeAttachments: true },
    },
  ]);
});

test("sends a local source display name across the capture boundary", async () => {
  const calls: Array<{ path: string; method: string; body?: unknown }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      path: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return Response.json({ item: { id: "source-1" }, revision: { id: "revision-1" }, blobs: [] });
  }) as unknown as typeof fetch;

  await externalDataApi.captureFile({
    connectionId: "connection-1",
    path: "/approved/roadmap.md",
    title: "Product roadmap",
    mode: "managed_copy",
  });

  expect(calls).toEqual([
    {
      path: "/api/data-sources/capture-file",
      method: "POST",
      body: {
        connectionId: "connection-1",
        path: "/approved/roadmap.md",
        title: "Product roadmap",
        mode: "managed_copy",
      },
    },
  ]);
});

test("maps source trash, restore, purge, and origin requests", async () => {
  const calls: Array<{ path: string; method: string; body?: unknown }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      path: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return Response.json([]);
  }) as unknown as typeof fetch;

  await externalDataApi.sources();
  await externalDataApi.sources("connection/1");
  await externalDataApi.deletePreview("source/1");
  await externalDataApi.softDelete("source/1");
  await externalDataApi.restorePreview("source/1");
  await externalDataApi.restore("source/1", ["presentation/1"]);
  await externalDataApi.purgePreview("source/1");
  await externalDataApi.purge("source/1");
  await externalDataApi.origins("source/1");
  await externalDataApi.relinkOrigin("source/1", {
    kind: "filesystem_path",
    hostId: "host-1",
    locatorRef: "opaque-locator",
    displayHint: "roadmap.pdf",
    filesystemIdentity: {},
    fingerprint: {},
  });

  expect(calls).toEqual([
    { path: "/api/data-sources?includeDeleted=true", method: "GET", body: undefined },
    {
      path: "/api/data-sources?includeDeleted=true&connectionId=connection%2F1",
      method: "GET",
      body: undefined,
    },
    {
      path: "/api/source-items/source%2F1/delete-preview",
      method: "GET",
      body: undefined,
    },
    {
      path: "/api/source-items/source%2F1/soft-delete",
      method: "POST",
      body: undefined,
    },
    {
      path: "/api/source-items/source%2F1/restore-preview",
      method: "GET",
      body: undefined,
    },
    {
      path: "/api/source-items/source%2F1/restore",
      method: "POST",
      body: { presentationIds: ["presentation/1"] },
    },
    {
      path: "/api/source-items/source%2F1/purge-preview",
      method: "GET",
      body: undefined,
    },
    {
      path: "/api/source-items/source%2F1/purge",
      method: "DELETE",
      body: undefined,
    },
    {
      path: "/api/source-items/source%2F1/origins",
      method: "GET",
      body: undefined,
    },
    {
      path: "/api/source-items/source%2F1/origins",
      method: "POST",
      body: {
        kind: "filesystem_path",
        hostId: "host-1",
        locatorRef: "opaque-locator",
        displayHint: "roadmap.pdf",
        filesystemIdentity: {},
        fingerprint: {},
      },
    },
  ]);
});
