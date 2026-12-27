import { describe, expect, test } from "bun:test";
import { createHttpFileImportClient, FileImportHttpError } from "./client";

describe("T2 file import HTTP client", () => {
  test("uses encoded T2 routes, exact half-open chunk conversion, and scoped capability headers", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = createHttpFileImportClient({
      actorId: "actor one",
      fetch: (async (input, init) => {
        calls.push({ url: String(input), init });
        return Response.json(
          String(input).endsWith("/content")
            ? {
                fileImportId: "import / one",
                fileId: "file ? one",
                state: "receiving",
                receivedBytes: 3,
                expectedSizeBytes: 8,
                receivedRanges: [{ start: 2, end: 5 }],
                complete: false,
                duplicateRange: false,
              }
            : { state: "completed" },
        );
      }) as typeof fetch,
    });
    const bytes = new Blob([Uint8Array.from([2, 3, 4])]);
    await client.uploadChunk({
      importId: "import / one",
      fileId: "file ? one",
      capability: "opaque-capability",
      bytes,
      start: 2,
      end: 5,
      totalBytes: 8,
    });

    expect(calls[0].url).toBe(
      "/api/file-imports/import%20%2F%20one/files/file%20%3F%20one/content",
    );
    const headers = new Headers(calls[0].init?.headers);
    expect(headers.get("content-range")).toBe("bytes 2-4/8");
    expect(headers.get("x-agent-canvas-actor-id")).toBe("actor one");
    expect(headers.get("x-agent-canvas-upload-capability")).toBe("opaque-capability");
    expect(calls[0].init?.body).toBe(bytes);
  });

  test("preserves bounded JSON protocol errors and rejects inconsistent chunks locally", async () => {
    const client = createHttpFileImportClient({
      fetch: (async () =>
        Response.json(
          { error: "Idempotency key conflict." },
          { status: 409 },
        )) as unknown as typeof fetch,
    });
    await expect(client.get("import")).rejects.toEqual(
      new FileImportHttpError(409, "Idempotency key conflict."),
    );
    await expect(
      client.uploadChunk({
        importId: "import",
        fileId: "file",
        capability: "cap",
        bytes: new Blob(["short"]),
        start: 0,
        end: 10,
        totalBytes: 10,
      }),
    ).rejects.toThrow("does not match");
  });

  test("persists pause through the daemon protocol", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const client = createHttpFileImportClient({
      fetch: (async (input, init) => {
        calls.push({ url: String(input), method: init?.method ?? "GET" });
        return Response.json({ id: "import/one", state: "paused" });
      }) as typeof fetch,
    });

    await client.pause("import/one");

    expect(calls).toEqual([{ url: "/api/file-imports/import%2Fone/pause", method: "POST" }]);
  });
});
