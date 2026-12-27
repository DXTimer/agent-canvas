import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { WorkflowEvaluationContextRevisionActions } from "./evaluation-context-revision-actions";
import { handleWorkflowEvaluationContextRevisionHttpRoute } from "./evaluation-context-revision-http-routes";

const ROOT =
  "http://127.0.0.1/api/workflows/evaluation-context-revision?hostId=host-local&contextId=context-1";

test("context revision HTTP read validates bounded identity and returns the action result", async () => {
  const calls: unknown[] = [];
  const actions: WorkflowEvaluationContextRevisionActions = {
    read: async (query) => {
      calls.push(query);
      return {
        ...query,
        eligible: true,
        contextRevisionId: "a".repeat(40),
      };
    },
  };
  const response = fakeResponse();
  expect(
    await handleWorkflowEvaluationContextRevisionHttpRoute({
      request: { method: "GET" } as IncomingMessage,
      response: response.value,
      url: new URL(ROOT),
      actions,
    }),
  ).toBe(true);
  expect(response.status).toBe(200);
  expect(JSON.parse(response.body)).toEqual({
    hostId: "host-local",
    contextId: "context-1",
    eligible: true,
    contextRevisionId: "a".repeat(40),
  });
  expect(calls).toEqual([{ hostId: "host-local", contextId: "context-1" }]);

  for (const url of [
    "http://127.0.0.1/api/workflows/evaluation-context-revision?hostId=host-local",
    `${ROOT}&contextId=context-2`,
    `${ROOT}&unexpected=true`,
    `http://127.0.0.1/api/workflows/evaluation-context-revision?hostId=${"x".repeat(201)}&contextId=context-1`,
  ]) {
    await expect(
      handleWorkflowEvaluationContextRevisionHttpRoute({
        request: { method: "GET" } as IncomingMessage,
        response: fakeResponse().value,
        url: new URL(url),
        actions,
      }),
    ).rejects.toMatchObject({ status: 400 });
  }
  expect(calls).toHaveLength(1);
});

test("context revision HTTP handler leaves unrelated paths alone", async () => {
  const actions = {
    read: async () => {
      throw new Error("must not read");
    },
  } as WorkflowEvaluationContextRevisionActions;
  await expect(
    handleWorkflowEvaluationContextRevisionHttpRoute({
      request: { method: "GET" } as IncomingMessage,
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/workflows"),
      actions,
    }),
  ).resolves.toBe(false);
});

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
