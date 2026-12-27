import { expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { verifySignedRequestIfRequired } from "../auth/signed-mutations";
import { requestSignaturePayload, signPayload } from "../auth/signing";
import { browserPrincipal } from "../deployment/browser-principal";
import { createTailnetFleetListener } from "./tailnet-fleet-listener";

test("tailnet listener is opt-in and rejects wildcard, public and LAN bindings", () => {
  const daemon = createServer();
  expect(createTailnetFleetListener(daemon, "0.0.0.0", undefined)).toBeUndefined();
  expect(() => createTailnetFleetListener(daemon, "0.0.0.0", "100.64.0.11")).toThrow(
    "local daemon",
  );
  for (const host of [
    "0.0.0.0",
    "::",
    "127.0.0.1",
    "203.0.113.10",
    "192.168.1.2",
    "100.63.1.2",
    "100.128.1.2",
    "100.90.999.9",
    "hostname",
  ])
    expect(() => createTailnetFleetListener(daemon, "127.0.0.1", host)).toThrow("Tailscale IP");
  for (const host of ["100.64.0.11", "fd7a:115c:a1e0::0:1"])
    expect(createTailnetFleetListener(daemon, "127.0.0.1", host)).toBeDefined();
});

test("relay preserves non-local socket and cannot manufacture browser or loopback trust", async () => {
  const daemon = createServer();
  const listener = createTailnetFleetListener(daemon, "127.0.0.1", "100.64.0.11")!;
  const request = Object.assign(Readable.from([]), {
    method: "GET",
    url: "/api/bootstrap",
    headers: { "x-forwarded-for": "127.0.0.1", "x-agent-canvas-member-id": "admin" },
    socket: { remoteAddress: "100.64.0.12" },
  }) as unknown as IncomingMessage;
  const response = {} as ServerResponse & { req: IncomingMessage };
  const httpRequest = new Promise<void>((resolve, reject) => {
    daemon.once("request", async (forwarded, output) => {
      try {
        expect(forwarded).toBe(request);
        expect(output).toBe(response);
        expect(browserPrincipal(forwarded)).toBeUndefined();
        await expect(
          verifySignedRequestIfRequired(
            forwarded,
            new URL("http://private/api/bootstrap"),
            () => undefined,
          ),
        ).rejects.toMatchObject({ status: 401 });
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
  listener.emit("request", request, response);
  await httpRequest;
  const socket = request.socket;
  const head = Buffer.from("remaining upgrade bytes");
  const upgraded = new Promise<void>((resolve, reject) => {
    daemon.once("upgrade", async (forwarded, forwardedSocket, forwardedHead) => {
      try {
        expect(forwarded).toBe(request);
        expect(forwardedSocket).toBe(socket);
        expect(forwardedHead).toBe(head);
        expect(browserPrincipal(forwarded)).toBeUndefined();
        await expect(
          verifySignedRequestIfRequired(
            forwarded,
            new URL("http://private/ws/sessions/one/terminal"),
            () => undefined,
          ),
        ).rejects.toMatchObject({ status: 401 });
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
  listener.emit("upgrade", request, socket, head);
  await upgraded;
});

test("signed HTTP bytes and member binding survive the socket relay", async () => {
  const keys = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const daemon = createServer(async (request, response) => {
    try {
      await verifySignedRequestIfRequired(request, new URL(request.url!, "http://private"), (id) =>
        id === "worker" ? { publicKey: keys.publicKey } : undefined,
      );
      response.end(String(request.headers["x-agent-canvas-member-id"]));
    } catch {
      response.writeHead(401).end();
    }
  });
  const listener = createTailnetFleetListener(daemon, "127.0.0.1", "100.64.0.11")!;
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  try {
    const path = "/api/sessions?scope=local",
      body = JSON.stringify({ marker: "signed bytes" });
    const timestamp = new Date().toISOString(),
      nonce = randomUUID();
    const headers = {
      "x-agent-canvas-host-id": "worker",
      "x-agent-canvas-member-id": "member-one",
      "x-agent-canvas-timestamp": timestamp,
      "x-agent-canvas-nonce": nonce,
      "x-agent-canvas-signature": signPayload(
        keys.privateKey,
        requestSignaturePayload("POST", path, timestamp, nonce, body, "member-one"),
      ),
    };
    const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}${path}`;
    const accepted = await fetch(url, { method: "POST", headers, body });
    expect(accepted.status).toBe(200);
    expect(await accepted.text()).toBe("member-one");
    const altered = await fetch(url, {
      method: "POST",
      headers: { ...headers, "x-agent-canvas-member-id": "admin" },
      body,
    });
    expect(altered.status).toBe(401);
  } finally {
    listener.closeAllConnections();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
});
