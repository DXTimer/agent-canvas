import { Readable } from "node:stream";
import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { handleWorkflowHeraldManagementHttpRoute } from "./herald-management-http-routes";

const requestBody = {
  integrationId: "github-codex-accept-e",
  queue: {
    serviceInstanceId: "service-1",
    customerId: "customer-1",
    endpointName: "issues",
    incarnation: "inc-1",
  },
  repositoryId: "123",
  dataUrl: "https://herald.example",
  credentialRefSelector: "keychain:herald",
  pinnedServiceInstanceId: "service-1",
  pinnedAudience: "issues",
  pinnedRingRevision: 1,
  pinnedAssertionKeys: [{ kid: `hak_${"a".repeat(64)}`, keyVersion: 1, publicKey: "A".repeat(43) }],
};

function request(remoteAddress: string): IncomingMessage {
  const encoded = Buffer.from(JSON.stringify(requestBody));
  return Object.assign(Readable.from([encoded]), {
    method: "POST",
    headers: {
      host: "127.0.0.1:4127",
      "content-length": String(encoded.byteLength),
    },
    socket: { remoteAddress },
  }) as unknown as IncomingMessage;
}

function response() {
  let body = "";
  const state = { statusCode: 0, body: () => body };
  const value = {
    writeHead(status: number) {
      state.statusCode = status;
    },
    end(chunk?: string) {
      body = chunk ?? "";
    },
  } as unknown as ServerResponse;
  return { value, state };
}

test("Herald source bootstrap is loopback-only", async () => {
  let calls = 0;
  const service = {
    bootstrap: () => {
      calls += 1;
      return { source: { status: "disabled" } };
    },
  } as never;
  await expect(
    handleWorkflowHeraldManagementHttpRoute({
      request: request("100.64.0.12"),
      response: response().value,
      url: new URL("http://127.0.0.1:4127/api/workflows/external-triggers/sources/bootstrap"),
      service,
    }),
  ).rejects.toThrow("loopback control");
  expect(calls).toBe(0);

  const output = response();
  await handleWorkflowHeraldManagementHttpRoute({
    request: request("127.0.0.1"),
    response: output.value,
    url: new URL("http://127.0.0.1:4127/api/workflows/external-triggers/sources/bootstrap"),
    service,
  });
  expect(calls).toBe(1);
  expect(output.state.statusCode).toBe(200);
  expect(output.state.body()).not.toContain("keychain:herald");
});
