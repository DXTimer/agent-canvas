import type { ServerResponse } from "node:http";
import { describe, expect, test } from "bun:test";
import {
  handleWorkflowBrowserTargetCatalogHttpRoute,
  WORKFLOW_BROWSER_TARGET_CATALOG_PATH,
} from "./browser-target-catalog-http-route";
import { createBrowserTargetCatalog } from "./browser-target-catalog";

function responseCapture() {
  let status: number | undefined;
  let body = "";
  return {
    response: {
      writeHead: (value: number) => {
        status = value;
      },
      end: (value?: string) => {
        body = value ?? "";
      },
    } as unknown as ServerResponse,
    read: () => ({ status, body: JSON.parse(body) as unknown }),
  };
}

describe("workflow browser target catalog", () => {
  test("lists normalized configured identities without resolution-only provenance", async () => {
    const catalog = createBrowserTargetCatalog({
      registry: {
        configuredTargets: () => [
          { targetId: "beta", contextId: "missing", trackedHtmlPath: "ui/beta.html" },
          { targetId: "alpha", contextId: "available", trackedHtmlPath: "ui/alpha.html" },
        ],
      },
      contexts: {
        resolve: async ({ contextId }) => {
          if (contextId === "missing") throw new Error("not found");
          return {
            hostId: "local",
            contextId,
            contextRevisionId: "a".repeat(40),
            rootPath: "/workspace",
          };
        },
      },
    });
    const result = await catalog.list();
    expect(result).toEqual({
      version: 1,
      targets: [
        {
          version: 1,
          targetId: "beta",
          contextId: "missing",
          trackedHtmlPath: "ui/beta.html",
          availability: "context_unavailable",
        },
        {
          version: 1,
          targetId: "alpha",
          contextId: "available",
          trackedHtmlPath: "ui/alpha.html",
          availability: "context_available",
        },
      ],
    });
    expect(JSON.stringify(result)).not.toMatch(
      /sourceDigest|contextRevisionId|marker|https?:\/\//u,
    );
  });

  test("serves only an exact parameter-free GET route", async () => {
    const captured = responseCapture();
    const catalog = { list: async () => ({ version: 1 as const, targets: [] }) };
    expect(
      await handleWorkflowBrowserTargetCatalogHttpRoute({
        request: { method: "GET" } as never,
        response: captured.response,
        url: new URL(`http://127.0.0.1${WORKFLOW_BROWSER_TARGET_CATALOG_PATH}`),
        catalog,
      }),
    ).toBe(true);
    expect(captured.read()).toEqual({ status: 200, body: { version: 1, targets: [] } });
    await expect(
      handleWorkflowBrowserTargetCatalogHttpRoute({
        request: { method: "POST" } as never,
        response: responseCapture().response,
        url: new URL(`http://127.0.0.1${WORKFLOW_BROWSER_TARGET_CATALOG_PATH}`),
        catalog,
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      handleWorkflowBrowserTargetCatalogHttpRoute({
        request: { method: "GET" } as never,
        response: responseCapture().response,
        url: new URL(`http://127.0.0.1${WORKFLOW_BROWSER_TARGET_CATALOG_PATH}?revision=secret`),
        catalog,
      }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
