import { expect, test } from "bun:test";
import { FileImportHttpError } from "../file-import/client";
import type { ImageEditClient } from "./client";
import {
  detectAnimatedImage,
  loadManagedImageEdit,
  normalizeManagedImageSourceUrl,
  parseRasterHeaderDimensions,
} from "./load";

const origin = "https://canvas.example";

const target = {
  presentationId: "presentation-1",
  title: "Photo",
  sourceItemId: "source-1",
  parentRevisionId: "parent-revision",
  currentRevisionId: "parent-revision",
  revisionPolicy: "follow_current" as const,
  primaryResourceId: "parent-resource",
  primaryUrl: "/api/source-revision-resources/parent-resource/content",
  fileName: "photo.png",
  mediaType: "image/png",
  saveMode: "update_source" as const,
};

test("loads an unedited source from its exact primary resource", async () => {
  const requested: string[] = [];
  const loaded = await loadManagedImageEdit({
    client: {
      getExact: async () => {
        throw new FileImportHttpError(404, "No edit");
      },
    } as unknown as ImageEditClient,
    request: (async (url: string | URL | Request) => {
      requested.push(String(url));
      return new Response(new Blob(["source"], { type: "image/png" }), {
        headers: { "content-type": "image/png" },
      });
    }) as unknown as typeof fetch,
    decode: async () => ({ width: 100, height: 80 }),
    origin,
    target,
  });

  expect(requested).toEqual([`${origin}${target.primaryUrl}`]);
  expect(loaded.initialDocument).toBeNull();
  expect(loaded.source).toMatchObject({
    sourceRevisionId: "parent-revision",
    resourceId: "parent-resource",
    sourceUrl: `${origin}${target.primaryUrl}`,
    width: 100,
    height: 80,
  });
});

test("rehydrates an edited revision against its historical base resource", async () => {
  const requested: string[] = [];
  const document = {
    schemaVersion: 1 as const,
    editorVersion: "test-1",
    base: {
      sourceRevisionId: "historical-revision",
      resourceId: "historical-resource",
      transform: {
        x: 0,
        y: 0,
        width: 100,
        height: 80,
        rotation: 0,
        flipX: false,
        flipY: false,
        crop: null,
      },
    },
    canvas: { width: 100, height: 80 },
    shapes: [],
  };
  const loaded = await loadManagedImageEdit({
    client: {
      getExact: async () => ({
        imageEdit: {
          documentBaseRevisionId: "historical-revision",
          baseResourceId: "historical-resource",
        },
      }),
      getDocument: async () => document,
    } as unknown as ImageEditClient,
    request: (async (url: string | URL | Request) => {
      requested.push(String(url));
      return new Response(new Blob(["base"], { type: "image/png" }), {
        headers: { "content-type": "image/png" },
      });
    }) as unknown as typeof fetch,
    decode: async () => ({ width: 100, height: 80 }),
    origin,
    target,
  });

  expect(requested).toEqual([
    `${origin}/api/source-revision-resources/historical-resource/content`,
  ]);
  expect(loaded.initialDocument).toEqual(document);
  expect(loaded.source).toMatchObject({
    sourceRevisionId: "historical-revision",
    resourceId: "historical-resource",
    sourceUrl: `${origin}/api/source-revision-resources/historical-resource/content`,
  });
});

test("normalizes relative same-origin resource URLs and rejects external render sources", () => {
  expect(normalizeManagedImageSourceUrl("/api/image/content?revision=exact", origin)).toBe(
    `${origin}/api/image/content?revision=exact`,
  );
  expect(() => normalizeManagedImageSourceUrl("https://cdn.example/image.png", origin)).toThrow(
    "same-origin HTTP(S)",
  );
  expect(() => normalizeManagedImageSourceUrl("data:image/png;base64,AA==", origin)).toThrow(
    "same-origin HTTP(S)",
  );
});

test("detects APNG, animated WebP, and AVIF image sequences from bounded bytes", async () => {
  expect(await detectAnimatedImage(new Blob(["header-acTL-data"]), "image/png")).toBe(true);
  const webp = new Uint8Array(21);
  webp.set(new TextEncoder().encode("RIFF"), 0);
  webp.set(new TextEncoder().encode("WEBP"), 8);
  webp.set(new TextEncoder().encode("VP8X"), 12);
  webp[20] = 0x02;
  expect(await detectAnimatedImage(new Blob([webp]), "image/webp")).toBe(true);
  expect(await detectAnimatedImage(new Blob(["ftypavis"]), "image/avif")).toBe(true);
  expect(await detectAnimatedImage(new Blob(["ftypavif"]), "image/avif")).toBe(false);
});

test("rejects declared source bytes before materializing an oversized response", async () => {
  let materialized = false;
  const response = new Response(new Blob(["small"], { type: "image/png" }), {
    headers: { "content-length": String(100 * 1024 * 1024 + 1), "content-type": "image/png" },
  });
  Object.defineProperty(response, "blob", {
    value: async () => {
      materialized = true;
      return new Blob();
    },
  });
  await expect(
    loadManagedImageEdit({
      client: missingEditClient(),
      request: (async () => response) as unknown as typeof fetch,
      decode: async () => ({ width: 1, height: 1 }),
      target,
    }),
  ).rejects.toThrow("100 MB");
  expect(materialized).toBe(false);
});

test("rejects bounded PNG header geometry before blob materialization or decode", async () => {
  const png = new Uint8Array(24);
  png.set([137, 80, 78, 71, 13, 10, 26, 10]);
  png.set(new TextEncoder().encode("IHDR"), 12);
  const view = new DataView(png.buffer);
  view.setUint32(16, 20_000, false);
  view.setUint32(20, 20_000, false);
  let materialized = false;
  let decoded = false;
  const response = new Response(png, { headers: { "content-type": "image/png" } });
  Object.defineProperty(response, "blob", {
    value: async () => {
      materialized = true;
      return new Blob([png], { type: "image/png" });
    },
  });
  await expect(
    loadManagedImageEdit({
      client: missingEditClient(),
      request: (async () => response) as unknown as typeof fetch,
      decode: async () => {
        decoded = true;
        return { width: 20_000, height: 20_000 };
      },
      target,
    }),
  ).rejects.toThrow("dimensions exceed");
  expect({ materialized, decoded }).toEqual({ materialized: false, decoded: false });
});

test("retains post-decode dimension enforcement when a bounded header is unavailable", async () => {
  await expect(
    loadManagedImageEdit({
      client: missingEditClient(),
      request: (async () =>
        new Response(new Blob(["not-a-header"], { type: "image/png" }), {
          headers: { "content-type": "image/png" },
        })) as unknown as typeof fetch,
      decode: async () => ({ width: 16_384, height: 16_384 }),
      target,
    }),
  ).rejects.toThrow("dimensions exceed");
});

test("parses bounded WebP and AVIF geometry headers", () => {
  const webp = new Uint8Array(30);
  webp.set(new TextEncoder().encode("RIFF"), 0);
  webp.set(new TextEncoder().encode("WEBP"), 8);
  webp.set(new TextEncoder().encode("VP8X"), 12);
  webp.set([0xff, 0x03, 0x00], 24); // 1024 - 1
  webp.set([0xff, 0x01, 0x00], 27); // 512 - 1
  expect(parseRasterHeaderDimensions(webp, "image/webp")).toEqual({ width: 1024, height: 512 });

  const avif = new Uint8Array(24);
  avif.set(new TextEncoder().encode("ispe"), 4);
  const avifView = new DataView(avif.buffer);
  avifView.setUint32(12, 640, false);
  avifView.setUint32(16, 480, false);
  expect(parseRasterHeaderDimensions(avif, "image/avif")).toEqual({ width: 640, height: 480 });
});

function missingEditClient() {
  return {
    getExact: async () => {
      throw new FileImportHttpError(404, "No edit");
    },
  } as unknown as ImageEditClient;
}
