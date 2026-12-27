import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { signPayload, requestSignaturePayload } from "./signing";
import {
  clearSignedRequestNoncesForTest,
  verifySignedRequestIfRequired,
  verifySignedMutationIfPresent,
} from "./signed-mutations";

const keys = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function request({
  remoteAddress,
  method = "POST",
  path = "/api/sessions",
  body = "{}",
  signed = false,
  nonce = "nonce-1",
}: {
  remoteAddress: string;
  method?: string;
  path?: string;
  body?: string | Uint8Array;
  signed?: boolean;
  nonce?: string;
}) {
  const timestamp = new Date().toISOString();
  const headers: Record<string, string> = {};
  if (signed) {
    headers["x-agent-canvas-host-id"] = "controller-1";
    headers["x-agent-canvas-timestamp"] = timestamp;
    headers["x-agent-canvas-nonce"] = nonce;
    headers["x-agent-canvas-signature"] = signPayload(
      keys.privateKey,
      requestSignaturePayload(method, path, timestamp, nonce, body),
    );
  }
  const stream = Readable.from(body ? [Buffer.from(body)] : []);
  return Object.assign(stream, {
    method,
    headers,
    socket: { remoteAddress },
  }) as unknown as IncomingMessage;
}

const trust = (hostId: string) =>
  hostId === "controller-1" ? { publicKey: keys.publicKey } : undefined;

beforeEach(clearSignedRequestNoncesForTest);
afterEach(clearSignedRequestNoncesForTest);

describe("non-local mutation authentication", () => {
  test("authenticates arbitrary binary attachment bytes without UTF-8 replacement", async () => {
    const body = new Uint8Array([0, 255, 128, 192, 169, 10, 13, 0]);
    await expect(
      verifySignedMutationIfPresent(
        request({ remoteAddress: "100.64.0.12", signed: true, body }),
        new URL("http://remote/api/sessions"),
        trust,
      ),
    ).resolves.toBeUndefined();
  });
  test("allows unsigned loopback mutations", async () => {
    await expect(
      verifySignedMutationIfPresent(
        request({ remoteAddress: "127.0.0.1" }),
        new URL("http://local/api/sessions"),
        trust,
      ),
    ).resolves.toBeUndefined();
  });

  test("rejects unsigned non-local mutations", async () => {
    await expect(
      verifySignedMutationIfPresent(
        request({ remoteAddress: "100.64.0.12" }),
        new URL("http://remote/api/sessions"),
        trust,
      ),
    ).rejects.toMatchObject({ status: 401 });
  });

  test("accepts a trusted non-local signature once", async () => {
    const first = request({ remoteAddress: "100.64.0.12", signed: true });
    await expect(
      verifySignedMutationIfPresent(first, new URL("http://remote/api/sessions"), trust),
    ).resolves.toBeUndefined();

    const replay = request({ remoteAddress: "100.64.0.12", signed: true });
    await expect(
      verifySignedMutationIfPresent(replay, new URL("http://remote/api/sessions"), trust),
    ).rejects.toMatchObject({ status: 401 });
  });

  test("keeps pairing completion reachable before trust exists", async () => {
    await expect(
      verifySignedMutationIfPresent(
        request({ remoteAddress: "100.64.0.12", path: "/api/pairing/complete" }),
        new URL("http://remote/api/pairing/complete"),
        () => undefined,
      ),
    ).resolves.toBeUndefined();
  });

  test("keeps bounded health and public identity reads reachable before trust exists", async () => {
    for (const path of ["/health", "/api/identity"]) {
      await expect(
        verifySignedRequestIfRequired(
          request({ remoteAddress: "100.64.0.12", method: "GET", path, body: "" }),
          new URL(`http://remote${path}`),
          () => undefined,
        ),
      ).resolves.toBeUndefined();
    }
  });

  test("does not let an untrusted non-local peer mint a pairing token", async () => {
    await expect(
      verifySignedMutationIfPresent(
        request({ remoteAddress: "100.64.0.12", path: "/api/pairing/token" }),
        new URL("http://remote/api/pairing/token"),
        () => undefined,
      ),
    ).rejects.toMatchObject({ status: 401 });
  });

  test("authenticates non-local WebSocket upgrade GETs", async () => {
    const path = "/ws/sessions/session-1/terminal";
    await expect(
      verifySignedRequestIfRequired(
        request({
          remoteAddress: "100.64.0.12",
          method: "GET",
          path,
          body: "",
          signed: true,
          nonce: "ws-nonce",
        }),
        new URL(`http://remote${path}`),
        trust,
      ),
    ).resolves.toBeUndefined();
  });
});

test("bodyless signed GET and HEAD preserve the unread HTTP stream lifecycle", async () => {
  for (const method of ["GET", "HEAD"])
    for (const contentLength of [undefined, "0"]) {
      const incoming = request({
        remoteAddress: "100.64.0.12",
        method,
        body: "",
        signed: true,
        nonce: `${method}-${contentLength}`,
      });
      if (contentLength !== undefined) incoming.headers["content-length"] = contentLength;
      Object.defineProperty(incoming, Symbol.asyncIterator, {
        value() {
          throw new Error("Bodyless request must not consume stream");
        },
      });
      await expect(
        verifySignedRequestIfRequired(incoming, new URL("http://remote/api/sessions"), trust),
      ).resolves.toBeUndefined();
    }
});

test("framed GETs, transfer encoding and malformed length never bypass exact-byte authentication", async () => {
  const bytes = Buffer.from([0, 255, 192, 128]);
  const frames = [
    { "content-length": "4" },
    { "transfer-encoding": "chunked" },
    { "content-length": "0", "transfer-encoding": "chunked" },
    { "content-length": "invalid" },
    { "content-length": "-1" },
  ];
  for (const [index, framing] of frames.entries()) {
    const incoming = request({
      remoteAddress: "100.64.0.12",
      method: "GET",
      body: bytes,
      signed: true,
      nonce: `framed-${index}`,
    });
    Object.assign(incoming.headers, framing);
    await expect(
      verifySignedRequestIfRequired(incoming, new URL("http://remote/api/sessions"), trust),
    ).resolves.toBeUndefined();
    // A signature over empty bytes cannot authenticate these same framed bytes.
    const tampered = request({
      remoteAddress: "100.64.0.12",
      method: "GET",
      body: bytes,
      signed: true,
      nonce: `tampered-${index}`,
    });
    Object.assign(tampered.headers, framing);
    tampered.headers["x-agent-canvas-signature"] = signPayload(
      keys.privateKey,
      requestSignaturePayload(
        "GET",
        "/api/sessions",
        String(tampered.headers["x-agent-canvas-timestamp"]),
        `tampered-${index}`,
        "",
      ),
    );
    await expect(
      verifySignedRequestIfRequired(tampered, new URL("http://remote/api/sessions"), trust),
    ).rejects.toMatchObject({ status: 401 });
  }
  const post = request({
    remoteAddress: "100.64.0.12",
    method: "POST",
    body: bytes,
    signed: true,
    nonce: "post-binary-framed",
  });
  await expect(
    verifySignedRequestIfRequired(post, new URL("http://remote/api/sessions"), trust),
  ).resolves.toBeUndefined();
});
