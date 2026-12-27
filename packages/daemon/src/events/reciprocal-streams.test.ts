import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer, get as httpGet, type ClientRequest, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { HostRecord } from "@agent-canvas/shared";
import { verifySignedRequestIfRequired } from "../auth/signed-mutations";
import { signedRequestHeaders } from "../auth/signed-requests";
import { bridgeRemoteEventStream } from "../hosts/remote-event-stream-bridge";
import { handleEventsHttpRoute } from "./http-routes";

test("actual reciprocal signed HTTP SSE stays one hop, delivers remote deltas and cleans up", async () => {
  const nodes = ["controller", "owner"].map((name) => ({
    id: `${name}-${randomUUID()}`,
    keys: generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    }),
    bus: new EventEmitter(),
    streams: 0,
    address: "",
  }));
  const sign = (node: (typeof nodes)[number], targetUrl: string, init?: RequestInit) =>
    signedRequestHeaders({
      targetUrl,
      init,
      hostId: node.id,
      privateKey: node.keys.privateKey,
      timestamp: new Date().toISOString(),
      nonce: randomUUID(),
    });
  const controllers: AbortController[] = [];
  const requests: ClientRequest[] = [];
  const servers = nodes.map((node) =>
    createServer(async (request, response) => {
      try {
        await verifySignedRequestIfRequired(request, new URL(request.url!, node.address), (id) => {
          const peer = nodes.find((n) => n.id === id);
          return peer ? { publicKey: peer.keys.publicKey } : undefined;
        });
        if (request.url?.startsWith("/api/events/stream")) node.streams++;
        const hosts = nodes
          .filter((peer) => peer !== node)
          .map(
            (peer) =>
              ({
                id: peer.id,
                address: peer.address,
                name: peer.id,
                status: "online",
                lastSeen: new Date().toISOString(),
                capabilities: [],
                daemonVersion: "test",
              }) as HostRecord,
          );
        await handleEventsHttpRoute({
          request,
          response,
          url: new URL(request.url!, node.address),
          actions: {
            listEvents: () => [],
            fleetEvents: async () => [],
            eventBus: node.bus,
            now: () => new Date().toISOString(),
            localHostId: node.id,
            listHosts: () => hosts,
            isFleetRemoteHost: (host) => host.id !== node.id,
            bridgeRemoteEventStream: (outgoing, host, filter, onClosed) =>
              bridgeRemoteEventStream(outgoing, host, {
                runtimeEventFilter: filter,
                getTrustRecord: () => undefined,
                persistHost: () => {},
                currentHost: (id) => hosts.find((host) => host.id === id),
                signedRequestHeaders: (url, init) => sign(node, url, init),
                onClosed,
              }),
          },
        });
      } catch (error) {
        response.writeHead(500);
        response.end(String(error));
      }
    }),
  );
  try {
    for (const [i, server] of servers.entries()) {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      nodes[i]!.address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }
    const abort = new AbortController();
    controllers.push(abort);
    const response = await fetch(`${nodes[0]!.address}/api/events/stream`, {
      signal: abort.signal,
    });
    const reader = response.body!.getReader();
    let frames = "";
    const consume = (async () => {
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          frames += new TextDecoder().decode(next.value);
        }
      } catch {
        /* Owned abort. */
      }
    })();
    await until(() => nodes[1]!.streams === 1);
    nodes[1]!.bus.emit("delta", { kind: "session_deleted", sessionId: "actual-remote-delta" });
    await until(() => frames.includes("actual-remote-delta"));
    await Bun.sleep(75);
    expect(nodes.map((node) => node.streams)).toEqual([1, 1]);
    expect(nodes.map((node) => node.bus.listenerCount("delta"))).toEqual([1, 1]);
    // An older peer omits scope; its real signed request must still remain local.
    const legacyUrl = `${nodes[1]!.address}/api/events/stream?scope=fleet`;
    const legacy = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = httpGet(
        legacyUrl,
        { headers: Object.fromEntries(sign(nodes[0]!, legacyUrl).entries()) },
        resolve,
      );
      requests.push(request);
      request.on("error", reject);
    });
    legacy.resume();
    expect(legacy.statusCode).toBe(200);
    await Bun.sleep(75);
    expect(nodes.map((node) => node.streams)).toEqual([1, 2]);
    legacy.destroy();
    requests.at(-1)!.destroy();
    abort.abort();
    await consume;
    await Bun.sleep(30);
    nodes[1]!.bus.emit("delta", {
      kind: "session_deleted",
      sessionId: "post-disconnect-heartbeat",
    });
    await until(() => nodes.every((node) => node.bus.listenerCount("delta") === 0)).catch(
      (error) => {
        throw new Error(
          `${String(error)} counts=${nodes.map((node) => node.bus.listenerCount("delta"))}`,
        );
      },
    );
    expect(nodes.map((node) => node.bus.listenerCount("delta"))).toEqual([0, 0]);
  } finally {
    for (const request of requests) request.destroy();
    for (const abort of controllers) abort.abort();
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}, 10000);

async function until(condition: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Real SSE boundary timed out");
    await Bun.sleep(10);
  }
}
