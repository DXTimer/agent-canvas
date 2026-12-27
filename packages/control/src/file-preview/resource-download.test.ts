import { expect, test } from "bun:test";
import { fetchResourceDownload } from "./resource-download";

const origin = "http://localhost:4201";
const href = "/api/source-revision-resources/file-id/content";

test("fetches resource bytes within the approved page before initiating a download", async () => {
  const controller = new AbortController();
  let request: unknown;
  const blob = await fetchResourceDownload(href, origin, {
    signal: controller.signal,
    fetch: (async (url, init) => {
      request = { url, init };
      return new Response("a file", {
        headers: { "content-length": "6", "content-type": "text/html" },
      });
    }) as typeof fetch,
  });
  expect(request).toEqual({
    url: origin + href,
    init: { credentials: "same-origin", redirect: "error", signal: controller.signal },
  });
  expect(await blob.text()).toBe("a file");
  expect(blob.type).toBe("application/octet-stream");
});

test("never converts error responses, partial content or truncated bodies into files", async () => {
  for (const response of [
    Response.json({ error: "Content blobs require an approved browser origin." }, { status: 403 }),
    new Response("partial", { status: 206 }),
    new Response("truncated", { headers: { "content-length": "100" } }),
  ]) {
    await expect(
      fetchResourceDownload(href, origin, {
        fetch: (async () => response) as unknown as typeof fetch,
      }),
    ).rejects.toThrow();
  }
});

test("rejects foreign origins and non-resource URLs without fetching", async () => {
  for (const value of [
    "https://example.com" + href,
    "/api/secrets",
    href + "?url=other",
    href + "#fragment",
    "http://user:password@localhost:4201" + href,
  ]) {
    let called = false;
    await expect(
      fetchResourceDownload(value, origin, {
        fetch: (async () => {
          called = true;
          return new Response();
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow("resource in this workspace");
    expect(called).toBe(false);
  }
});
