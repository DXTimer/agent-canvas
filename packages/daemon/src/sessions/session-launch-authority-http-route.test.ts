import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { StartSessionRequest, StartSessionResponse } from "@agent-canvas/shared";
import { handleSessionHttpRoute } from "./http-routes";
import { assertDaemonOwnedSessionLaunchRequest } from "./session-launch-authority";

const extractionRequest: StartSessionRequest = {
  contextId: "context-1",
  runtimeAdapter: "codex-cli",
  prompt: "Author the extraction",
  reservedSessionId: "reserved-session-1",
  workflowExtraction: {
    extractionId: "extraction-1",
    targetWorkflowId: "workflow-1",
    reservationGeneration: 0,
  },
};

function request(headers: Record<string, string> = {}, body = extractionRequest) {
  const value = Readable.from([JSON.stringify(body)]) as IncomingMessage;
  value.method = "POST";
  value.headers = { "content-type": "application/json", ...headers };
  return value;
}

function response() {
  const state = { status: 0, body: "" };
  const value = {
    writeHead(status: number) {
      state.status = status;
      return value;
    },
    end(body: string) {
      state.body = body;
    },
  } as unknown as ServerResponse;
  return { state, value };
}

function actions() {
  return {
    createSession: async (
      body: StartSessionRequest,
      options: Parameters<typeof assertDaemonOwnedSessionLaunchRequest>[1] = {},
    ) => {
      assertDaemonOwnedSessionLaunchRequest(body, options);
      return {
        session: {
          id: body.reservedSessionId!,
          hostId: "host-1",
          contextId: body.contextId!,
          runtimeAdapter: body.runtimeAdapter,
          status: "starting",
          title: "Extraction",
          prompt: body.prompt,
          createdAt: "2026-09-09T00:00:00.000Z",
          updatedAt: "2026-09-09T00:00:00.000Z",
        },
        node: { id: "node-1" },
      } as StartSessionResponse;
    },
  } as unknown as Parameters<typeof handleSessionHttpRoute>[0]["actions"];
}

test("generic session HTTP cannot claim a durable extraction reservation", async () => {
  await expect(
    handleSessionHttpRoute({
      request: request(),
      response: response().value,
      url: new URL("http://127.0.0.1/api/sessions"),
      actions: actions(),
    }),
  ).rejects.toThrow("daemon-owned");
});

test("generic session HTTP cannot claim the workflow authoring workspace exemption", async () => {
  await expect(
    handleSessionHttpRoute({
      request: request(
        {},
        {
          ...extractionRequest,
          workflowExtraction: undefined,
          workflowAuthoring: { proposalId: "proposal-1", ownerHostId: "host-1" },
        },
      ),
      response: response().value,
      url: new URL("http://127.0.0.1/api/sessions"),
      actions: actions(),
    }),
  ).rejects.toThrow("daemon-owned");
});

test("a verified peer daemon can carry durable launch authority across the HTTP boundary", async () => {
  const output = response();
  expect(
    await handleSessionHttpRoute({
      request: request({ "x-agent-canvas-host-id": "paired-controller" }),
      response: output.value,
      url: new URL("http://127.0.0.1/api/sessions"),
      actions: actions(),
    }),
  ).toBe(true);
  expect(output.state.status).toBe(201);
  expect(JSON.parse(output.state.body).session.id).toBe("reserved-session-1");
});
