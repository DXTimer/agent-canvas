import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { handleWorkflowEvaluationComparisonHttpRoute } from "./evaluation-comparison-http-routes";

const ROOT =
  "http://127.0.0.1/api/workflows/summary/improvement-proposals/proposal-1/evaluation-comparisons";

test("workflow evaluation comparison HTTP validates paired subjects and exposes list/get/reconcile", async () => {
  const calls: unknown[] = [];
  const actions = {
    start: (workflowId: string, proposalId: string, body: unknown, actor: unknown) => {
      calls.push({ action: "start", workflowId, proposalId, body, actor });
      return { comparison: { id: "comparison-1" }, baselineJob: {}, candidateJob: {} };
    },
    list: (workflowId: string, proposalId: string, actor: unknown) => {
      calls.push({ action: "list", workflowId, proposalId, actor });
      return { comparisons: [] };
    },
    get: (workflowId: string, proposalId: string, comparisonId: string, actor: unknown) => {
      calls.push({ action: "get", workflowId, proposalId, comparisonId, actor });
      return { comparison: { id: comparisonId }, baselineJob: {}, candidateJob: {} };
    },
    reconcile: (workflowId: string, proposalId: string, comparisonId: string, actor: unknown) => {
      calls.push({ action: "reconcile", workflowId, proposalId, comparisonId, actor });
      return { comparison: { id: comparisonId }, baselineJob: {}, candidateJob: {} };
    },
  } as unknown as Parameters<typeof handleWorkflowEvaluationComparisonHttpRoute>[0]["actions"];
  const startResponse = fakeResponse();
  expect(
    await handleWorkflowEvaluationComparisonHttpRoute({
      request: request(
        "POST",
        {
          mode: "recorded_replay",
          caseId: "case-1",
          caseRevision: 1,
          idempotencyKey: "comparison-1",
          baselineSourceRunId: "baseline-run",
          candidateSourceRunId: "candidate-run",
        },
        { "x-agent-canvas-actor-id": "operator-1" },
      ),
      response: startResponse.value,
      url: new URL(ROOT),
      actions,
    }),
  ).toBe(true);
  expect(startResponse.status).toBe(201);

  for (const [method, suffix] of [
    ["GET", ""],
    ["GET", "/comparison-1"],
    ["POST", "/comparison-1/reconcile"],
  ] as const) {
    expect(
      await handleWorkflowEvaluationComparisonHttpRoute({
        request: request(method, {}),
        response: fakeResponse().value,
        url: new URL(`${ROOT}${suffix}`),
        actions,
      }),
    ).toBe(true);
  }
  expect(calls.map((call) => (call as { action: string }).action)).toEqual([
    "start",
    "list",
    "get",
    "reconcile",
  ]);

  await expect(
    handleWorkflowEvaluationComparisonHttpRoute({
      request: request("POST", {
        mode: "recorded_replay",
        caseId: "case-1",
        caseRevision: 1,
        idempotencyKey: "comparison-invalid",
        baselineSourceRunId: "baseline-run",
        sourceRunId: "ambiguous-run",
      }),
      response: fakeResponse().value,
      url: new URL(ROOT),
      actions,
    }),
  ).rejects.toMatchObject({ status: 400 });
  expect(calls).toHaveLength(4);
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
