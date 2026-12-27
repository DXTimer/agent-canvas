import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { expect, test } from "bun:test";
import type { GitHubWorkflowTriggerAdapter } from "./github-trigger-adapter";
import {
  GITHUB_WORKFLOW_TRIGGER_BODY_LIMIT_BYTES,
  handleGitHubWorkflowTriggerHttpRoute,
} from "./github-trigger-http-routes";

function request(body: Buffer, headers: Record<string, string> = {}): IncomingMessage {
  return Object.assign(Readable.from([body]), {
    method: "POST",
    headers: { "content-length": String(body.byteLength), ...headers },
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

test("GitHub trigger HTTP preserves exact bytes and provider authentication headers", async () => {
  const rawBody = Buffer.from([0xff, 0xfe, 0x7b, 0x7d]);
  const calls: unknown[] = [];
  const adapter = {
    receiveWebhook: async (input: unknown) => {
      calls.push(input);
      return { accepted: false as const };
    },
    reconcile: async () => ({ accepted: 0, ignoredCurrentState: 0, complete: true }),
  } as GitHubWorkflowTriggerAdapter;
  const response = fakeResponse();
  expect(
    await handleGitHubWorkflowTriggerHttpRoute({
      request: request(rawBody, {
        "x-github-event": "pull_request",
        "x-github-delivery": "delivery-1",
        "x-hub-signature-256": `sha256=${"a".repeat(64)}`,
      }),
      response: response.value,
      url: new URL("http://127.0.0.1/api/workflow-triggers/github/github-repo-1/webhook"),
      adapter,
    }),
  ).toBe(true);
  expect(response.status).toBe(202);
  expect(calls).toEqual([
    {
      integrationId: "github-repo-1",
      eventName: "pull_request",
      deliveryId: "delivery-1",
      signature: `sha256=${"a".repeat(64)}`,
      rawBody,
    },
  ]);
});

test("GitHub trigger HTTP applies its bound before handing bytes to the adapter", async () => {
  const adapter = {
    receiveWebhook: async () => ({ accepted: false as const }),
    reconcile: async () => ({ accepted: 0, ignoredCurrentState: 0, complete: true }),
  } as GitHubWorkflowTriggerAdapter;
  await expect(
    handleGitHubWorkflowTriggerHttpRoute({
      request: request(Buffer.alloc(0), {
        "content-length": String(GITHUB_WORKFLOW_TRIGGER_BODY_LIMIT_BYTES + 1),
        "x-github-event": "pull_request",
        "x-github-delivery": "delivery-2",
        "x-hub-signature-256": `sha256=${"b".repeat(64)}`,
      }),
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/workflow-triggers/github/github-repo-1/webhook"),
      adapter,
    }),
  ).rejects.toMatchObject({ status: 413 });
});

test("GitHub trigger HTTP owns and rejects malformed descendants of its namespace", async () => {
  const adapter = {
    receiveWebhook: async () => ({ accepted: false as const }),
    reconcile: async () => ({ accepted: 0, ignoredCurrentState: 0, complete: true }),
  } as GitHubWorkflowTriggerAdapter;
  await expect(
    handleGitHubWorkflowTriggerHttpRoute({
      request: request(Buffer.alloc(0)),
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/workflow-triggers/github/github-repo-1/unknown"),
      adapter,
    }),
  ).rejects.toMatchObject({ status: 404 });
});
