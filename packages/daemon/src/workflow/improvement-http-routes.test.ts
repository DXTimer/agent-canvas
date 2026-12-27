import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { handleWorkflowImprovementHttpRoute } from "./improvement-http-routes";

test("workflow improvement HTTP derives actors and rejects caller-owned provenance", async () => {
  const calls: unknown[] = [];
  const actions = {
    resolveSources: (workflowId: string, body: unknown, actor: unknown) => {
      calls.push({ workflowId, body, actor });
      return { snapshot: { id: "snapshot-1" } };
    },
  } as unknown as Parameters<typeof handleWorkflowImprovementHttpRoute>[0]["actions"];
  const response = fakeResponse();
  expect(
    await handleWorkflowImprovementHttpRoute({
      request: request(
        "POST",
        { selections: [{ kind: "session", sessionId: "session-1" }] },
        { "x-agent-canvas-actor-id": "operator-1" },
      ),
      response: response.value,
      url: new URL("http://127.0.0.1/api/workflows/summary/improvement-sources"),
      actions,
    }),
  ).toBe(true);
  expect(response.status).toBe(201);
  expect(calls).toEqual([
    {
      workflowId: "summary",
      body: { selections: [{ kind: "session", sessionId: "session-1" }] },
      actor: { kind: "human", id: "operator-1" },
    },
  ]);

  await expect(
    handleWorkflowImprovementHttpRoute({
      request: request("POST", {
        baseDraftRevision: 0,
        baseLayoutRevision: 0,
        sourceSnapshotIds: ["snapshot-1"],
        mutations: [
          { type: "replace_policies", policies: { failureMode: "continue_independent" } },
        ],
        rationale: "Improve resilience.",
        evaluationCases: [
          {
            id: "summary-quality",
            revision: 1,
            title: "Produces an acceptable summary",
            inputs: {},
            expected: { accepted: true },
            sourceSnapshotIds: ["snapshot-1"],
          },
        ],
        actor: { kind: "system", id: "forged" },
        proposedExecutableDigest: "forged",
        structuralDiff: {},
      }),
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/workflows/summary/improvement-proposals"),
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
