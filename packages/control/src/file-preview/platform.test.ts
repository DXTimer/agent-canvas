import { afterEach, expect, test } from "bun:test";
import type { FilePreviewModel } from "./types";
import { filePreviewApi } from "./client";
import { createObjectUrlLease, ObjectUrlSlot } from "./object-url";
import { createFilePreviewRendererRegistry } from "./registry";
import {
  isResourceAddressedContentUrl,
  sourceDerivedResourceContentUrl,
  sourceRevisionResourceContentUrl,
} from "./resource-urls";
import { reduceFilePreviewContentState } from "./state";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("resource URL builders encode opaque ids and reject invalid identifiers", () => {
  expect(sourceRevisionResourceContentUrl("revision/resource")).toBe(
    "/api/source-revision-resources/revision%2Fresource/content",
  );
  expect(sourceDerivedResourceContentUrl("derived resource")).toBe(
    "/api/source-derived-resources/derived%20resource/content",
  );
  expect(isResourceAddressedContentUrl(sourceRevisionResourceContentUrl("resource-1"))).toBe(true);
  expect(isResourceAddressedContentUrl(`/api/content/blobs/${"a".repeat(64)}`)).toBe(false);
  expect(() => sourceRevisionResourceContentUrl(" ")).toThrow("valid resource id");
  expect(() => sourceRevisionResourceContentUrl("bad\u0000id")).toThrow("valid resource id");
});

test("renderer registry selects the highest-priority compatible React contract", () => {
  const genericImage = () => null;
  const svgImage = () => null;
  const registry = createFilePreviewRendererRegistry([
    { id: "generic-image", family: "image", component: genericImage },
    {
      id: "safe-svg",
      family: "image",
      component: svgImage,
      priority: 10,
      supports: (model) =>
        model.family === "image" && model.requiresSanitizedDerivative && Boolean(model.image),
    },
  ]);
  const base = {
    family: "image",
    fileName: "diagram.svg",
    mediaType: "image/svg+xml",
    sizeBytes: 10,
    requiresSanitizedDerivative: true,
    image: { id: "preview" },
    alt: "Preview of diagram.svg",
    download: {
      enabled: false,
      fileName: "diagram.svg",
      mediaType: "image/svg+xml",
      sizeBytes: 10,
      ariaLabel: "Download diagram.svg",
    },
    accessibility: {
      regionLabel: "image preview for diagram.svg",
      downloadLabel: "Download diagram.svg",
      regenerateLabel: "Regenerate preview for diagram.svg",
      statusLabel: "Preview status for diagram.svg",
    },
    enhancement: { phase: "ready", message: "Ready", canRegenerate: false },
  } as unknown as FilePreviewModel;

  expect(registry.resolve(base)?.id).toBe("safe-svg");
  expect(() =>
    createFilePreviewRendererRegistry([
      { id: "duplicate", family: "image", component: genericImage },
      { id: "duplicate", family: "unknown", component: genericImage },
    ]),
  ).toThrow("Duplicate preview renderer id");
});

test("object URL leases and slots revoke each URL exactly once", () => {
  const created: string[] = [];
  const revoked: string[] = [];
  const adapter = {
    createObjectURL() {
      const url = `blob:test-${created.length + 1}`;
      created.push(url);
      return url;
    },
    revokeObjectURL(url: string) {
      revoked.push(url);
    },
  };
  const first = createObjectUrlLease(new Blob(["first"]), adapter);
  first.revoke();
  first.revoke();

  const slot = new ObjectUrlSlot(adapter);
  expect(slot.replace(new Blob(["second"]))).toBe("blob:test-2");
  expect(slot.replace(new Blob(["third"]))).toBe("blob:test-3");
  slot.clear();
  slot.clear();

  expect(created).toEqual(["blob:test-1", "blob:test-2", "blob:test-3"]);
  expect(revoked).toEqual(["blob:test-1", "blob:test-2", "blob:test-3"]);
});

test("content state preserves a prior preview while regenerating and ignores stale completions", () => {
  const ready = { phase: "ready", value: "old preview" } as const;
  const regenerating = reduceFilePreviewContentState(ready, {
    type: "begin",
    requestId: "request-2",
    operation: "regenerate",
  });
  expect(regenerating).toEqual({
    phase: "regenerating",
    requestId: "request-2",
    previous: "old preview",
  });
  expect(
    reduceFilePreviewContentState(regenerating, {
      type: "resolved",
      requestId: "request-1",
      value: "stale preview",
    }),
  ).toEqual(regenerating);
  expect(
    reduceFilePreviewContentState(regenerating, {
      type: "rejected",
      requestId: "request-2",
      message: " parser\u0000 failed ",
      retryable: false,
    }),
  ).toEqual({
    phase: "error",
    message: "parser  failed",
    retryable: false,
    previous: "old preview",
  });
});

test("preview client requests and polls T4 derivations through encoded resource ids", async () => {
  const calls: Array<{ path: string; method: string; body?: unknown; cache?: RequestCache }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      path: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      cache: init?.cache,
    });
    return Response.json({
      derivation: {
        id: "derivation/1",
        sourceRevisionId: "revision/1",
        state: "completed",
      },
      resources: [],
    });
  }) as typeof fetch;

  await filePreviewApi.requestDerivation("revision/1", {
    processor: "bounded-text-preview",
    processorVersion: "1",
    durability: "cache",
  });
  await filePreviewApi.derivation("derivation/1");
  await filePreviewApi.contentView("revision/1");

  expect(calls).toEqual([
    {
      path: "/api/source-revisions/revision%2F1/derivations",
      method: "POST",
      body: {
        processor: "bounded-text-preview",
        processorVersion: "1",
        durability: "cache",
      },
      cache: undefined,
    },
    {
      path: "/api/source-derivations/derivation%2F1",
      method: "GET",
      body: undefined,
      cache: "no-store",
    },
    {
      path: "/api/source-revisions/revision%2F1/content",
      method: "GET",
      body: undefined,
      cache: "no-store",
    },
  ]);
});
