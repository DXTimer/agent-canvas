import { expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { deploymentActor } from "./actor";
import { signedRequestHeaders } from "../auth/signed-requests";
import { verifySignedRequestIfRequired } from "../auth/signed-mutations";

test("delegated member identity is bound to the signed request and cannot be added or changed", async () => {
  const keys = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const targetUrl = "http://127.0.0.1:43187/api/sessions";
  const sign = () =>
    signedRequestHeaders({
      targetUrl,
      hostId: "controller",
      privateKey: keys.privateKey,
      timestamp: new Date().toISOString(),
      nonce: randomUUID(),
    });
  const verify = (headers: Headers) =>
    verifySignedRequestIfRequired(
      Object.assign(Readable.from([]), {
        method: "GET",
        headers: Object.fromEntries(headers),
        socket: { remoteAddress: "100.64.0.1" },
      }) as IncomingMessage,
      new URL(targetUrl),
      () => ({ publicKey: keys.publicKey }),
    );
  await deploymentActor.run({ deviceId: "controller", memberId: "alice" }, async () => {
    await expect(verify(sign())).resolves.toBeUndefined();
    const tampered = sign();
    tampered.set("x-agent-canvas-member-id", "bob");
    await expect(verify(tampered)).rejects.toMatchObject({ status: 401 });
  });
  const injected = sign();
  injected.set("x-agent-canvas-member-id", "alice");
  await expect(verify(injected)).rejects.toMatchObject({ status: 401 });
});
