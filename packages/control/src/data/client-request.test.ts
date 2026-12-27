import { afterEach, describe, expect, test } from "bun:test";
import { jsonRequest, jsonRequestStatus, routeRequest } from "./client-request";
import { API_ROUTES, SYSTEM_ROUTES } from "@agent-canvas/shared/api-routes";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("JSON reads opt into compact observation evidence while preserving existing query parameters", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (path: string) => {
    urls.push(path);
    return Response.json({});
  }) as unknown as typeof fetch;
  await routeRequest(SYSTEM_ROUTES.bootstrap, { sessionRead: true });
  await routeRequest(API_ROUTES.sessions.listSessionPage, { query: { cursor: "older/session", limit: 25 }, sessionRead: true });
  await jsonRequest("/api/example");
  expect(urls).toEqual([
    "/api/bootstrap?runtime_state=read",
    "/api/sessions/page?cursor=older%2Fsession&limit=25&runtime_state=read",
    "/api/example",
  ]);
});

describe("JSON client errors", () => {
  test("surfaces a daemon error envelope without rendering raw JSON", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "Update Agent Canvas on that host and retry." }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    await expect(jsonRequest("/api/integrations?hostId=old-host")).rejects.toThrow(
      "Update Agent Canvas on that host and retry.",
    );
  });

  test("retains status and text for non-JSON failures", async () => {
    globalThis.fetch = (async () =>
      new Response("upstream unavailable", {
        status: 502,
        statusText: "Bad Gateway",
      })) as unknown as typeof fetch;

    await expect(jsonRequest("/api/example")).rejects.toThrow(
      "502 Bad Gateway: upstream unavailable",
    );
  });

  test("preserves the HTTP status alongside the daemon's own error envelope", async () => {
    // The daemon reports a missing resource with its normal JSON envelope. The
    // message must stay the daemon's, and the status must survive so a caller
    // can tell "disappeared" from "refused" without re-requesting the path.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "Procedure run run-1 does not exist." }), {
        status: 404,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    let caught: unknown;
    try {
      await jsonRequest("/api/workflows/runs/run-1");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("Procedure run run-1 does not exist.");
    expect(jsonRequestStatus(caught)).toBe(404);
  });

  test("preserves a refused mutation's status distinctly from a missing resource", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "Start workflow procedure run is not permitted." }), {
        status: 403,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    let caught: unknown;
    try {
      await jsonRequest("/api/workflows/runs", { method: "POST", body: "{}" });
    } catch (error) {
      caught = error;
    }
    expect(jsonRequestStatus(caught)).toBe(403);
    expect((caught as Error).message).toMatch(/not permitted/u);
  });

  test("preserves the status for non-JSON failures too", async () => {
    globalThis.fetch = (async () =>
      new Response("upstream unavailable", {
        status: 502,
        statusText: "Bad Gateway",
      })) as unknown as typeof fetch;

    let caught: unknown;
    try {
      await jsonRequest("/api/example");
    } catch (error) {
      caught = error;
    }
    expect(jsonRequestStatus(caught)).toBe(502);
  });

  test("reports no status for a transport failure that never produced a response", async () => {
    globalThis.fetch = (async () => {
      throw new Error("Failed to fetch");
    }) as unknown as typeof fetch;

    let caught: unknown;
    try {
      await jsonRequest("/api/example");
    } catch (error) {
      caught = error;
    }
    // A dropped connection is not a status; callers must not read it as one.
    expect(jsonRequestStatus(caught)).toBeUndefined();
  });
});
