import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { handleWorkflowAttentionHttpRoute } from "./attention-http-routes";

function fakeResponse() {
  const state = { status: 0, body: "", value: undefined as unknown as ServerResponse };
  state.value = {
    writeHead(status: number) {
      state.status = status;
      return this;
    },
    end(body?: string) {
      state.body = body ?? "";
      return this;
    },
  } as unknown as ServerResponse;
  return state;
}

test("workflow attention HTTP port validates and forwards read filters", async () => {
  const queries: unknown[] = [];
  const response = fakeResponse();
  const handled = await handleWorkflowAttentionHttpRoute({
    request: { method: "GET" } as IncomingMessage,
    response: response.value,
    url: new URL(
      "http://127.0.0.1/api/workflow-attention?workflowId=workflow-1&reason=unknown_effect",
    ),
    actions: {
      list(query) {
        queries.push(query);
        return { items: [] };
      },
    },
  });

  expect(handled).toBe(true);
  expect(response.status).toBe(200);
  expect(JSON.parse(response.body)).toEqual({ items: [] });
  expect(queries).toEqual([{ workflowId: "workflow-1", reason: "unknown_effect" }]);
});

test("workflow attention HTTP port rejects unsupported reasons and mutations", async () => {
  await expect(
    handleWorkflowAttentionHttpRoute({
      request: { method: "GET" } as IncomingMessage,
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/workflow-attention?reason=child_workflow"),
      actions: { list: () => ({ items: [] }) },
    }),
  ).rejects.toMatchObject({ status: 400 });

  await expect(
    handleWorkflowAttentionHttpRoute({
      request: { method: "POST" } as IncomingMessage,
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/workflow-attention"),
      actions: { list: () => ({ items: [] }) },
    }),
  ).rejects.toMatchObject({ status: 404 });
});

test("workflow attention HTTP port rejects unknown and repeated singular query keys", async () => {
  for (const query of [
    "workfowId=typo",
    "workflowId=one&workflowId=two",
    "runId=one&runId=one",
    "reason=invalid_result&reason=unknown_effect",
  ]) {
    await expect(
      handleWorkflowAttentionHttpRoute({
        request: { method: "GET" } as IncomingMessage,
        response: fakeResponse().value,
        url: new URL(`http://127.0.0.1/api/workflow-attention?${query}`),
        actions: { list: () => ({ items: [] }) },
      }),
      query,
    ).rejects.toMatchObject({ status: 400 });
  }
});
