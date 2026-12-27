import { afterEach, describe, expect, test } from "bun:test";
import { workflowApi } from "./client-workflows";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("workflow extraction client", () => {
  test("uses the shared list, reserve, read, and authoring route contracts", async () => {
    const calls: Array<{ input: string; method?: string; body?: unknown }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        input: String(input),
        method: init?.method,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return new Response(JSON.stringify({ extraction: { id: "extraction-1" } }), {
        status: init?.method === "POST" ? 201 : 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const reservation = {
      idempotencyKey: "reserve-1",
      targetWorkflowId: "extracted-workflow",
      authoringContextId: "context-1",
      sourcePlan: {
        included: [{ kind: "session" as const, sessionId: "source-session" }],
        excluded: [],
      },
      directives: { retain: [], omit: [] },
    };
    const authoring = {
      expectedGeneration: 0,
      runtimeAdapter: "codex-cli" as const,
      providerInstanceId: "provider-1",
    };

    await workflowApi.listExtractions({ authoringContextId: "context/one two", limit: 20 });
    await workflowApi.reserveExtraction(reservation);
    await workflowApi.workflowExtraction("extraction/1");
    await workflowApi.startExtractionAuthoring("extraction/1", authoring);

    expect(calls).toEqual([
      {
        input: "/api/workflow-extractions?authoringContextId=context%2Fone+two&limit=20",
        method: "GET",
        body: undefined,
      },
      {
        input: "/api/workflow-extractions",
        method: "POST",
        body: reservation,
      },
      {
        input: "/api/workflow-extractions/extraction%2F1",
        method: "GET",
        body: undefined,
      },
      {
        input: "/api/workflow-extractions/extraction%2F1/authoring",
        method: "POST",
        body: authoring,
      },
    ]);
  });
});
