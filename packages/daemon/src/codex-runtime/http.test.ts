import { expect, test } from "bun:test";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { HostRecord } from "@agent-canvas/shared";
import { httpError } from "../http";
import { verifySignedRequestIfRequired } from "../auth/signed-mutations";
import { createCodexRuntimeHttp } from "./http";
import type { CodexRuntimeService } from "./service";

test("runtime HTTP validates local actions, forwards to owners and fences old/read-only hosts", async () => {
  const calls: string[] = [];
  let readOnly = false;
  const host: HostRecord = {
    id: "mini",
    name: "Mac Mini",
    address: "http://remote",
    daemonVersion: "test",
    status: "online",
    lastSeen: "",
    capabilities: [{ id: "provider.codex-runtime.v1", label: "Codex runtime", available: true }],
  };
  const state = { hostId: "local", jobs: [] };
  const service = {
    state: () => state,
    act: () => {
      calls.push("local");
      return { ...state, jobId: "queued-job" };
    },
  } as unknown as CodexRuntimeService;
  const handler = createCodexRuntimeHttp({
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
      expect(path).toBe("/api/codex-runtime");
      expect(init.method).toBe("POST");
      expect(JSON.parse(Buffer.from(init.body as Uint8Array).toString())).toEqual({
        action: "discover",
      });
      calls.push("remote");
      return Response.json({ ...state, hostId: "mini", jobId: "remote-job" }, { status: 202 });
    },
  });
  const server = createServer((request, response) => {
    void handler(request, response, new URL(request.url!, "http://localhost")).catch((error) => {
      response.statusCode = error.status ?? 500;
      response.end(JSON.stringify({ error: error.message }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/codex-runtime`;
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
      { action: "login", deviceCode: false, accessToken: "secret" },
      { action: "configure", selectedId: "../../codex" },
      { action: "configure", pinnedVersion: "latest" },
      { action: "cancel", jobId: "bad" },
      { action: "__proto__" },
    ])
      expect((await post(body)).status).toBe(400);
    expect((await post({ action: "discover" })).status).toBe(202);
    expect((await post({ action: "discover" }, "mini")).status).toBe(202);
    expect((await post({ action: "discover" }, "missing")).status).toBe(404);
    readOnly = true;
    expect((await post({ action: "setup" })).status).toBe(403);
    expect((await post({ action: "setup" }, "mini")).status).toBe(403);
    host.capabilities = [];
    expect((await post({ action: "discover" }, "mini")).status).toBe(409);
    expect(calls).toEqual(["local", "remote"]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
test("runtime inventory and mutations require fleet authentication off loopback", async () => {
  for (const method of ["GET", "POST"]) {
    const request = {
      method,
      headers: {},
      socket: { remoteAddress: "100.64.0.10" },
    } as IncomingMessage;
    await expect(
      verifySignedRequestIfRequired(
        request,
        new URL("http://host/api/codex-runtime"),
        () => undefined,
      ),
    ).rejects.toMatchObject({ status: 401 });
  }
});
