import { expect, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { SessionRecord } from "@agent-canvas/shared";
import { createClaudeDiscoveryHttpHandler } from "./http";

test("discovery HTTP reports local source health and serializes duplicate adoption requests", async () => {
  let refreshes = 0;
  let creates = 0;
  let writable = true;
  let finish!: () => void;
  const ready = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const session = { id: "canvas-native-attachment" } as SessionRecord;
  const snapshot = {
    hostId: "local",
    observedAt: "2026-09-30T00:00:00Z",
    sessions: [],
    sources: [],
  };
  const handler = createClaudeDiscoveryHttpHandler({
    snapshot: () => snapshot,
    refresh: async () => {
      refreshes++;
    },
    adopt: async () => {
      creates++;
      await ready;
      return session;
    },
    assertWritable: () => {
      if (!writable) throw Object.assign(new Error("Read-only host"), { status: 403 });
    },
  });
  const server = createServer((request, response) => {
    void handler(request, response, new URL(request.url!, "http://localhost"))
      .then((handled) => {
        if (!handled) {
          response.statusCode = 404;
          response.end();
        }
      })
      .catch((error) => {
        response.statusCode = error.status ?? 500;
        response.end(error.message);
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/session-discovery`;
  try {
    expect(await (await fetch(base)).json()).toEqual(snapshot);
    expect((await fetch(base, { method: "POST" })).status).toBe(405);
    expect(await (await fetch(`${base}/refresh`, { method: "POST" })).json()).toEqual(snapshot);
    expect(refreshes).toBe(1);
    const path = `${base}/${"a".repeat(64)}/adopt`;
    const first = fetch(path, { method: "POST" });
    const second = fetch(path, { method: "POST" });
    for (let index = 0; index < 50 && creates === 0; index++) await Bun.sleep(2);
    await Bun.sleep(10);
    finish();
    expect(await (await first).json()).toEqual({ session });
    expect(await (await second).json()).toEqual({ session });
    expect(creates).toBe(1);
    writable = false;
    expect((await fetch(path, { method: "POST" })).status).toBe(403);
    expect(creates).toBe(1);
  } finally {
    finish();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
