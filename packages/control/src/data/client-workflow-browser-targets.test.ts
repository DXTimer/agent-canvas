import { afterEach, describe, expect, test } from "bun:test";
import { workflowBrowserTargetsApi } from "./client-workflow-browser-targets";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("workflow browser target catalog client", () => {
  test("uses only the parameter-free catalog GET and bypasses browser caching", async () => {
    const calls: Array<{
      input: string;
      method?: string;
      cache?: RequestCache;
      body?: BodyInit | null;
    }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        input: String(input),
        method: init?.method,
        cache: init?.cache,
        body: init?.body,
      });
      return Response.json({
        version: 1,
        targets: [
          {
            version: 1,
            targetId: "review-page",
            contextId: "context-1",
            trackedHtmlPath: "evidence/review.html",
            availability: "context_available",
          },
        ],
      });
    }) as typeof fetch;

    const result = await workflowBrowserTargetsApi.list();

    expect(calls).toEqual([
      {
        input: "/api/workflow-browser-targets",
        method: "GET",
        cache: "no-store",
        body: undefined,
      },
    ]);
    expect(result.targets[0]).toMatchObject({
      targetId: "review-page",
      trackedHtmlPath: "evidence/review.html",
    });
  });
});
