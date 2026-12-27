import { afterEach, describe, expect, test } from "bun:test";
import { workflowApi } from "./client-workflows";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("workflow attention client", () => {
  test("uses the shared projection route with bounded filters", async () => {
    const calls: Array<{ input: string; method?: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ input: String(input), method: init?.method });
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    await workflowApi.workflowAttention({
      workflowId: "workflow-1",
      runId: "run-1",
      reason: "human_decision",
    });

    expect(calls).toEqual([
      {
        input:
          "/api/workflow-attention?workflowId=workflow-1&runId=run-1&reason=human_decision",
        method: "GET",
      },
    ]);
  });
});
