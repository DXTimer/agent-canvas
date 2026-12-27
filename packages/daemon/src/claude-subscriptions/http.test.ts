import { expect, test } from "bun:test";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { HostRecord } from "@agent-canvas/shared";
import { httpError } from "../http";
import { verifySignedRequestIfRequired } from "../auth/signed-mutations";
import { createClaudeSubscriptionsHttp } from "./http";
import type { ClaudeSubscriptionsService } from "./service";

test("subscription HTTP scopes accounts to the owner and rejects secrets, malformed actions and read-only writes", async () => {
  const calls: string[] = [];
  let readOnly = false;
  const host: HostRecord = {
    id: "mini",
    name: "Mac Mini",
    address: "http://remote",
    daemonVersion: "test",
    status: "online",
    lastSeen: "",
    capabilities: [
      { id: "provider.claude-subscriptions.v1", label: "Subscriptions", available: true },
    ],
  };
  const state = { protocolVersion: 1, hostId: "local", accounts: [] };
  const service = {
    state: async () => state,
    refresh: async () => {
      calls.push("local-refresh");
      return state;
    },
    capture: async () => {
      calls.push("capture");
      return state;
    },
  } as unknown as ClaudeSubscriptionsService;
  const handler = createClaudeSubscriptionsHttp({
    hostId: "local",
    service,
    findHost: (id) => (id === host.id ? host : undefined),
    assertWritable: () => {
      if (readOnly) throw httpError(403, "Read-only host.");
    },
    assertHostWritable: () => {
      if (readOnly) throw httpError(403, "Read-only peer.");
    },
    fetchRemote: async (owner, path, init) => {
      expect(owner.id).toBe("mini");
      expect(path).toBe("/api/claude-subscriptions");
      expect(init.method).toBe("POST");
      expect(JSON.parse(Buffer.from(init.body as Uint8Array).toString())).toEqual({
        action: "refresh",
      });
      calls.push("remote-refresh");
      return Response.json({ ...state, hostId: "mini" });
    },
  });
  const server = createServer((request, response) => {
    void handler(request, response, new URL(request.url!, "http://localhost")).catch((error) => {
      response.statusCode = error.status ?? 500;
      response.end(JSON.stringify({ error: error.message }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/claude-subscriptions`;
  const post = (body: unknown, hostId = "local") =>
    fetch(`${origin}?hostId=${hostId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const read = await fetch(origin);
    expect(read.headers.get("cache-control")).toBe("no-store");
    expect(await read.json()).toEqual(state);
    expect(calls).toEqual([]);
    for (const body of [
      null,
      [],
      { action: "capture", source: "native", accessToken: "should-never-enter" },
      { action: "capture", source: "arbitrary-keychain-service" },
      { action: "switch", accountId: "../escape" },
      { action: "configure", automatic: "yes", threshold: 100 },
      { action: "__proto__" },
    ]) {
      expect((await post(body)).status).toBe(400);
    }
    expect((await post({ action: "refresh" }, "missing")).status).toBe(404);
    expect((await post({ action: "refresh" }, "mini")).status).toBe(200);
    expect(calls).toEqual(["remote-refresh"]);
    readOnly = true;
    expect((await post({ action: "refresh" })).status).toBe(403);
    expect((await post({ action: "refresh" }, "mini")).status).toBe(403);
    host.capabilities = [];
    expect((await post({ action: "refresh" }, "mini")).status).toBe(409);
    expect(calls).toEqual(["remote-refresh"]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("subscription reads and writes require authentication outside loopback", async () => {
  for (const method of ["GET", "POST"]) {
    const request = {
      method,
      headers: {},
      socket: { remoteAddress: "100.64.0.10" },
    } as IncomingMessage;
    await expect(
      verifySignedRequestIfRequired(
        request,
        new URL("http://host/api/claude-subscriptions"),
        () => undefined,
      ),
    ).rejects.toMatchObject({ status: 401 });
  }
});
