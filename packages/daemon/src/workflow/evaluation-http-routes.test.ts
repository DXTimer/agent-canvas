import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { handleWorkflowEvaluationHttpRoute } from "./evaluation-http-routes";

test("workflow evaluation HTTP validates modes and derives the local actor", async () => {
  const calls: unknown[] = [];
  const actions = {
    start: (workflowId: string, proposalId: string, body: unknown, actor: unknown) => {
      calls.push({ workflowId, proposalId, body, actor });
      return { job: { id: "evaluation-1", state: "running" } };
    },
  } as unknown as Parameters<typeof handleWorkflowEvaluationHttpRoute>[0]["actions"];
  const response = fakeResponse();
  const url = new URL(
    "http://127.0.0.1/api/workflows/summary/improvement-proposals/proposal-1/evaluations",
  );
  expect(
    await handleWorkflowEvaluationHttpRoute({
      request: request(
        "POST",
        {
          mode: "recorded_replay",
          caseId: "case-1",
          caseRevision: 1,
          sourceRunId: "run-1",
          idempotencyKey: "evaluation-1",
        },
        { "x-agent-canvas-actor-id": "operator-1" },
      ),
      response: response.value,
      url,
      actions,
    }),
  ).toBe(true);
  expect(response.status).toBe(201);
  expect(calls).toEqual([
    {
      workflowId: "summary",
      proposalId: "proposal-1",
      body: {
        mode: "recorded_replay",
        caseId: "case-1",
        caseRevision: 1,
        sourceRunId: "run-1",
        idempotencyKey: "evaluation-1",
      },
      actor: { kind: "human", id: "operator-1" },
    },
  ]);

  await expect(
    handleWorkflowEvaluationHttpRoute({
      request: request("POST", {
        mode: "recorded_replay",
        caseId: "case-1",
        caseRevision: 1,
        sourceRunId: "run-1",
        idempotencyKey: "evaluation-2",
        accepted: true,
        evaluatorResultDigest: "forged",
      }),
      response: fakeResponse().value,
      url,
      actions,
    }),
  ).rejects.toMatchObject({ status: 400 });
  expect(calls).toHaveLength(1);
});

function request(method: string, body: unknown, headers: Record<string, string> = {}) {
  const encoded = JSON.stringify(body);
  return Object.assign(Readable.from([encoded]), {
    method,
    headers: { "content-length": String(Buffer.byteLength(encoded)), ...headers },
    socket: { remoteAddress: "127.0.0.1" },
  }) as IncomingMessage;
}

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
