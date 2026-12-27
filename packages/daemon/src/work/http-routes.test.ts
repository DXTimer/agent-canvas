import { Readable } from "node:stream";
import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { handleContextWorkHttpRoute } from "./http-routes";

test("work HTTP routes expose generalized runs and pass context-changing continuation policy", async () => {
  const calls: unknown[] = [];
  const actions = {
    listTemplates: () => [],
    listRuns: () => [{ id: "run-1", status: "running" }],
    listDependencyHealth: () => [{ runId: "run-1", state: "ready", issues: [] }],
    continueRun: async (runId: string, body: unknown) => {
      calls.push({ runId, body });
      return { continuation: { id: "continuation-1" } };
    },
  } as unknown as Parameters<typeof handleContextWorkHttpRoute>[0]["actions"];

  const listed = fakeResponse();
  expect(
    await handleContextWorkHttpRoute({
      request: request("GET"),
      response: listed.value,
      url: new URL("http://127.0.0.1/api/work/runs"),
      actions,
    }),
  ).toBe(true);
  expect(listed.status).toBe(200);
  expect(JSON.parse(listed.body)).toEqual([{ id: "run-1", status: "running" }]);

  const health = fakeResponse();
  await handleContextWorkHttpRoute({
    request: request("GET"),
    response: health.value,
    url: new URL("http://127.0.0.1/api/work/dependency-health"),
    actions,
  });
  expect(health.status).toBe(200);
  expect(JSON.parse(health.body)).toEqual([{ runId: "run-1", state: "ready", issues: [] }]);

  const continued = fakeResponse();
  await handleContextWorkHttpRoute({
    request: request("POST", {
      text: "Use the refreshed evidence.",
      contextMode: "pinned",
      contextPackageId: "package-next",
    }),
    response: continued.value,
    url: new URL("http://127.0.0.1/api/work/runs/run-1/continue"),
    actions,
  });
  expect(continued.status).toBe(201);
  expect(calls).toEqual([
    {
      runId: "run-1",
      body: {
        text: "Use the refreshed evidence.",
        contextMode: "pinned",
        contextPackageId: "package-next",
      },
    },
  ]);
});

test("work HTTP namespace fails closed for unknown operations", async () => {
  const response = fakeResponse();
  await handleContextWorkHttpRoute({
    request: request("POST"),
    response: response.value,
    url: new URL("http://127.0.0.1/api/work/runs/run-1/delete-everything"),
    actions: {} as Parameters<typeof handleContextWorkHttpRoute>[0]["actions"],
  });
  expect(response.status).toBe(404);
});

function request(method: string, body?: unknown, remoteAddress = "127.0.0.1") {
  const encoded = body === undefined ? "" : JSON.stringify(body);
  const stream = Readable.from(encoded ? [encoded] : []);
  return Object.assign(stream, {
    method,
    headers: encoded ? { "content-length": String(Buffer.byteLength(encoded)) } : {},
    socket: { remoteAddress },
  }) as IncomingMessage;
}

function fakeResponse() {
  const state = {
    status: 0,
    body: "",
    value: undefined as unknown as ServerResponse,
  };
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
