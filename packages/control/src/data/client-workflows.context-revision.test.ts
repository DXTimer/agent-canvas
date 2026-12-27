import { afterEach, describe, expect, test } from "bun:test";
import { workflowApi } from "./client-workflows";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("workflow evaluation context revision client", () => {
  test("sends only the selected identity and bypasses browser caching", async () => {
    const calls: Array<{ input: string; method?: string; cache?: RequestCache }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ input: String(input), method: init?.method, cache: init?.cache });
      return new Response(
        JSON.stringify({
          hostId: "host-local",
          contextId: "context-1",
          eligible: true,
          contextRevisionId: "a".repeat(40),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const result = await workflowApi.evaluationContextRevision({
      hostId: "host-local",
      contextId: "context-1",
    });

    expect(calls).toEqual([
      {
        input:
          "/api/workflows/evaluation-context-revision?hostId=host-local&contextId=context-1",
        method: "GET",
        cache: "no-store",
      },
    ]);
    expect(result).toMatchObject({
      hostId: "host-local",
      contextId: "context-1",
      eligible: true,
      contextRevisionId: "a".repeat(40),
    });
  });
});
