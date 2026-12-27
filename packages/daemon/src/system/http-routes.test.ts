import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { expect, test } from "bun:test";
import type { WorkspaceCleanupOperation } from "@agent-canvas/shared";
import { handleSystemHttpRoute } from "./http-routes";

const operation: WorkspaceCleanupOperation = {
  id: "cleanup/1",
  idempotencyKey: "click-1",
  contextId: "context-1",
  hostId: "host-1",
  repositoryKey: "host-1:repo-1",
  path: "/tmp/context-1",
  phase: "queued",
  message: "Queued for workspace cleanup.",
  attempt: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

test("workspace cleanup HTTP routes enqueue and control durable operations", async () => {
  const calls: unknown[] = [];
  const actions = {
    enqueueWorkspaceCleanup: async (body: unknown) => {
      calls.push({ action: "enqueue", body });
      return operation;
    },
    listWorkspaceCleanups: () => [operation],
    getWorkspaceCleanup: (id: string) => {
      calls.push({ action: "get", id });
      return operation;
    },
    cancelWorkspaceCleanup: (id: string) => {
      calls.push({ action: "cancel", id });
      return { ...operation, phase: "canceled" as const };
    },
    retryWorkspaceCleanup: (id: string) => {
      calls.push({ action: "retry", id });
      return operation;
    },
  } as unknown as Parameters<typeof handleSystemHttpRoute>[0]["actions"];

  const enqueued = fakeResponse();
  expect(
    await handleSystemHttpRoute({
      request: request("POST", { idempotencyKey: "click-1", contextId: "context-1" }),
      response: enqueued.value,
      url: new URL("http://127.0.0.1/api/context-cleanups"),
      actions,
    }),
  ).toBe(true);
  expect(enqueued.status).toBe(202);
  expect(JSON.parse(enqueued.body)).toEqual({ operation });

  const listed = fakeResponse();
  await handleSystemHttpRoute({
    request: request("GET"),
    response: listed.value,
    url: new URL("http://127.0.0.1/api/context-cleanups"),
    actions,
  });
  expect(JSON.parse(listed.body)).toEqual({ operations: [operation] });

  for (const [method, suffix] of [
    ["GET", ""],
    ["POST", "/cancel"],
    ["POST", "/retry"],
  ] as const) {
    const response = fakeResponse();
    await handleSystemHttpRoute({
      request: request(method),
      response: response.value,
      url: new URL(`http://127.0.0.1/api/context-cleanups/cleanup%2F1${suffix}`),
      actions,
    });
    expect(response.status).toBe(200);
  }

  expect(calls).toEqual([
    {
      action: "enqueue",
      body: { idempotencyKey: "click-1", contextId: "context-1" },
    },
    { action: "get", id: "cleanup/1" },
    { action: "cancel", id: "cleanup/1" },
    { action: "retry", id: "cleanup/1" },
  ]);
});

function request(method: string, body?: unknown) {
  const encoded = body === undefined ? "" : JSON.stringify(body);
  const stream = Readable.from(encoded ? [encoded] : []);
  return Object.assign(stream, {
    method,
    headers: encoded ? { "content-length": String(Buffer.byteLength(encoded)) } : {},
    socket: { remoteAddress: "127.0.0.1" },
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
