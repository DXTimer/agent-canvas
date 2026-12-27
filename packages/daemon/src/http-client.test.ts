import { afterEach, expect, test } from "bun:test";
import { fetchJson, RemoteHttpError } from "./http-client";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function respondWith(status: number, statusText: string, body: string) {
  globalThis.fetch = (async () =>
    new Response(body, { status, statusText })) as unknown as typeof fetch;
}

test("a daemon error envelope becomes the message instead of a bare status line", async () => {
  respondWith(500, "Internal Server Error", '{"error":"UNIQUE constraint failed: sessions.id"}');
  const error = (await fetchJson("http://host/api/sessions").catch(
    (caught) => caught,
  )) as RemoteHttpError;
  expect(error).toBeInstanceOf(RemoteHttpError);
  expect(error.message).toBe("500 Internal Server Error: UNIQUE constraint failed: sessions.id");
  expect(error.status).toBe(500);
});

test("status is carried separately so callers can classify without matching text", async () => {
  respondWith(404, "Not Found", '{"error":"Not found"}');
  const error = (await fetchJson("http://host/api/sessions/allocations").catch(
    (caught) => caught,
  )) as RemoteHttpError;
  expect(error.status).toBe(404);
});

test("an empty body degrades to exactly the old status line", async () => {
  respondWith(503, "Service Unavailable", "");
  const error = (await fetchJson("http://host/health").catch((caught) => caught)) as Error;
  expect(error.message).toBe("503 Service Unavailable");
});

test("a body too large to be a message is left out", async () => {
  respondWith(502, "Bad Gateway", `<html>${"x".repeat(600)}</html>`);
  const error = (await fetchJson("http://host/health").catch((caught) => caught)) as Error;
  expect(error.message).toBe("502 Bad Gateway");
});
