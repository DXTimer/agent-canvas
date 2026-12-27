import { expect, test } from "bun:test";
import { IMAGE_EDIT_DOCUMENT_MEDIA_TYPE } from "@agent-canvas/shared/image-edit";
import { createHttpImageEditClient } from "./client";

test("uses the staged image-edit routes and preserves signed range upload headers", async () => {
  const calls: Array<{ url: string; method: string; headers: Headers; body?: unknown }> = [];
  const request = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: init?.body,
    });
    return Response.json(
      String(input).endsWith("/document")
        ? { schemaVersion: 1 }
        : String(input).endsWith("/finalize")
          ? { imageEdit: {}, content: {}, outcome: {} }
          : String(input).includes("/files/")
            ? { complete: true }
            : String(input).endsWith("/api/image-edits")
              ? { imageEditId: "edit/one", fileImport: {}, uploads: [] }
              : { imageEdit: {}, contentUrl: "/document" },
      String(input).endsWith("/document")
        ? { headers: { "content-type": IMAGE_EDIT_DOCUMENT_MEDIA_TYPE } }
        : undefined,
    );
  }) as unknown as typeof fetch;
  const client = createHttpImageEditClient({ fetch: request, actorId: "editor" });
  await client.create({
    idempotencyKey: "key",
    sourceItemId: "source",
    expectedParentRevisionId: "parent",
    documentBaseRevisionId: "base",
    basePrimaryResourceId: "resource",
    rendered: { fileName: "edit.png", mediaType: "image/png", sizeBytes: 3 },
    editDocument: {
      fileName: "edit.json",
      mediaType: IMAGE_EDIT_DOCUMENT_MEDIA_TYPE,
      sizeBytes: 4,
    },
  });
  await client.uploadChunk({
    importId: "edit/one",
    fileId: "rendered ?",
    capability: "secret",
    bytes: new Blob([Uint8Array.from([1, 2, 3])]),
    start: 0,
    end: 3,
    totalBytes: 3,
  });
  await client.finalize("edit/one");
  await client.retry("edit/one");
  await client.getCurrent("source/one");
  await client.getExact("revision/one");
  await client.getDocument("revision/one");

  expect(calls.map((call) => [call.method, call.url])).toEqual([
    ["POST", "/api/image-edits"],
    ["PUT", "/api/image-edits/edit%2Fone/files/rendered%20%3F/content"],
    ["POST", "/api/image-edits/edit%2Fone/finalize"],
    ["POST", "/api/file-imports/edit%2Fone/retry"],
    ["GET", "/api/source-items/source%2Fone/image-edit"],
    ["GET", "/api/source-revisions/revision%2Fone/image-edit"],
    ["GET", "/api/source-revisions/revision%2Fone/image-edit/document"],
  ]);
  expect(calls[1]?.headers.get("content-range")).toBe("bytes 0-2/3");
  expect(calls[1]?.headers.get("x-agent-canvas-upload-capability")).toBe("secret");
  expect(calls.every((call) => call.headers.get("x-agent-canvas-actor-id") === "editor")).toBe(
    true,
  );
});

test("rejects malformed client upload ranges before sending bytes", async () => {
  let called = false;
  const client = createHttpImageEditClient({
    fetch: (async () => {
      called = true;
      return Response.json({});
    }) as unknown as typeof fetch,
  });
  await expect(
    client.uploadChunk({
      importId: "edit",
      fileId: "rendered",
      capability: "secret",
      bytes: new Blob([Uint8Array.from([1])]),
      start: 0,
      end: 2,
      totalBytes: 2,
    }),
  ).rejects.toBeInstanceOf(RangeError);
  expect(called).toBe(false);
});
